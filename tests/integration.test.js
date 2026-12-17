'use strict';
// Runs the real stack (Express app, SQLite, worker process, Newman) against a local mock server. Nothing leaves this machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb } = require('../server/db');
const { makeBox, loadKey } = require('../server/crypto');
const { createStore } = require('../server/store');
const { createRunner } = require('../server/runs');
const { createApp } = require('../server/app');

const SECRET = 'SUPER-SECRET-KEY-123';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function startMock() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/ok') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, access_token: 'tok-should-be-hidden' }));
    if (u.pathname === '/boom') return res.writeHead(500).end('server exploded');
    if (u.pathname === '/auth') return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"nope"}');
    if (u.pathname === '/hdr') return res.writeHead(200, { 'content-type': 'text/plain' }).end('digest=' + (req.headers['x-digest'] || 'MISSING') + ' hmac=' + (req.headers['x-hmac'] || 'MISSING'));
    if (u.pathname === '/echo') return res.writeHead(200, { 'content-type': 'text/plain' }).end('you sent ' + u.search);
    res.writeHead(404).end('nf');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

const req = (name, p, extra) => Object.assign({ name, request: { method: 'GET', url: '{{base_url}}' + p } }, extra || {});

function collection(baseUrl, withHang) {
  const items = [
    req('GET ok', '/ok'),
    req('GET boom', '/boom'),
    req('GET auth rejected', '/auth'),
    req('Negative test (401)', '/auth'),
    req('Echo key', '/echo?api_key={{api_key}}&phone=555'),
    Object.assign(req('With passing test', '/ok'), { event: [{ listen: 'test', script: { exec: ["pm.test('status is 200', function(){ pm.response.to.have.status(200); });"] } }] }),
    Object.assign(req('With failing test', '/ok'), { event: [{ listen: 'test', script: { exec: ["pm.test('wants 201', function(){ pm.response.to.have.status(201); });"] } }] }),
    Object.assign(req('Delete thing', '/ok'), { request: { method: 'DELETE', url: '{{base_url}}/ok' } }),
    Object.assign(req('Device only', '/ok'), { request: { method: 'GET', url: '{{base_url}}/ok', header: [{ key: 'x-firebase-token', value: 'abc' }] } }),
    req('Unresolved variable', '/{{nothing_here}}/x'),
  ];
  if (withHang) items.push(Object.assign(req('Hangs forever', '/ok'), { event: [{ listen: 'prerequest', script: { exec: ['while(true){}'] } }] }));
  return { info: { name: withHang ? 'Hang app' : 'Mock app', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key: 'base_url', value: baseUrl }, { key: 'api_key', value: SECRET }], item: items };
}

async function harness(extraConfig) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-int-'));
  const port = await freePort();
  const config = Object.assign({ root: path.resolve(__dirname, '..'), host: '127.0.0.1', port, dataDir, appDeadlineMs: 60000, keepRuns: 30 }, extraConfig);
  const db = openDb(dataDir);
  const box = makeBox(loadKey(dataDir, ''));
  const store = createStore(db, box);
  const runner = createRunner({ db, store, config });
  const server = createApp({ db, store, runner, config }).listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const call = async (method, url, body, headers) => {
    const r = await fetch('http://localhost:' + port + url, { method, headers: Object.assign({ 'X-Requested-With': 'api-checker', 'Content-Type': 'application/json' }, headers), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const waitIdle = async (ms) => {
    const end = Date.now() + (ms || 60000);
    while (Date.now() < end) {
      const s = await call('GET', '/api/status');
      if (!s.body.activeRunId) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('run did not finish');
  };
  const close = async () => {
    server.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { call, waitIdle, close, port, dataDir };
}

test('full flow: import, defaults, run, verdicts, masking, encryption', async () => {
  const mock = await startMock();
  const h = await harness();
  try {
    const base = 'http://127.0.0.1:' + mock.port;
    const imp = await h.call('POST', '/api/import', { files: [{ name: 'mock.json', content: JSON.stringify(collection(base)) }, { name: 'bad.json', content: '{nope' }, { name: 'notcol.json', content: '{"a":1}' }] });
    assert.equal(imp.body.results[0].ok, true);
    assert.equal(imp.body.results[1].ok, false);
    assert.equal(imp.body.results[2].ok, false);
    const id = imp.body.results[0].id;

    // production-only (default) skips everything because the mock is on 127.0.0.1
    let detail = await h.call('GET', '/api/apps/' + id);
    assert.ok(detail.body.requests.every((r) => !r.enabled));
    assert.ok(detail.body.warnings.some((w) => /localhost/.test(w)));

    // secrets are not returned by the API and not stored in plain text
    const keyVar = detail.body.variables.find((v) => v.key === 'api_key');
    assert.equal(keyVar.secret, true);
    assert.equal(keyVar.value, '');
    assert.ok(!JSON.stringify(detail.body).includes(SECRET));
    const raw = fs.readFileSync(path.join(h.dataDir, 'api-checker.db'));
    assert.equal(raw.includes(Buffer.from(SECRET)), false, 'secret found in plain text in the database file');

    // turn production-only off: risky ones stay off by default
    assert.equal((await h.call('PUT', '/api/apps/' + id + '/settings', { prodOnly: false, ready: true })).status, 200);
    detail = await h.call('GET', '/api/apps/' + id);
    const byName = Object.fromEntries(detail.body.requests.map((r) => [r.name, r]));
    assert.equal(byName['Delete thing'].enabled, false);
    assert.equal(byName['Device only'].enabled, false);
    assert.equal(byName['GET ok'].enabled, true);

    const started = await h.call('POST', '/api/runs', { appIds: 'ready' });
    assert.equal(started.status, 202);
    assert.equal((await h.call('POST', '/api/runs', { appIds: 'ready' })).status, 409, 'second run must be refused while one is active');
    await h.waitIdle();

    const run = (await h.call('GET', '/api/runs/' + started.body.runId)).body;
    assert.equal(run.state, 'done');
    const ar = (await h.call('GET', '/api/app-runs/' + run.apps[0].appRunId)).body;
    const r = Object.fromEntries(ar.results.map((x) => [x.name, x]));
    assert.equal(r['GET ok'].outcome, 'pass');
    assert.equal(r['GET boom'].kind, 'server_error');
    assert.equal(r['GET auth rejected'].kind, 'auth');
    assert.equal(r['Negative test (401)'].outcome, 'pass');
    assert.equal(r['With passing test'].outcome, 'pass');
    assert.equal(r['With failing test'].kind, 'assertion');
    assert.equal(r['Unresolved variable'].kind, 'config');
    assert.equal(r['Delete thing'].outcome, 'skipped');
    assert.equal(r['Device only'].outcome, 'skipped');
    assert.equal(ar.verdict, 'degraded');
    // results come back in collection order
    assert.deepEqual(ar.results.map((x) => x.seq), [...ar.results.map((x) => x.seq)].sort((a, b) => a - b));

    // secrets are masked in stored URL and body, and secret-looking JSON fields too
    assert.ok(!JSON.stringify(ar).includes(SECRET), 'secret leaked into results');
    assert.match(r['Echo key'].url, /api_key=\*\*\*/);
    assert.match(r['Echo key'].url, /phone=555/);
    assert.ok(!r['GET ok'].body.includes('tok-should-be-hidden'));
    assert.match(r['GET boom'].body, /server exploded/);

    // the dashboard list shows the latest verdict
    const apps = (await h.call('GET', '/api/apps')).body;
    assert.equal(apps[0].last.verdict, 'degraded');
    assert.equal(apps[0].last.summary.failed, 4); // boom, auth rejected, failing test, unresolved variable
  } finally {
    await h.close();
    mock.server.close();
  }
});

test('re-import keeps settings; request toggles and expected status are honoured', async () => {
  const mock = await startMock();
  const h = await harness();
  try {
    const base = 'http://127.0.0.1:' + mock.port;
    const id = (await h.call('POST', '/api/import', { files: [{ name: 'a.json', content: JSON.stringify(collection(base)) }] })).body.results[0].id;
    await h.call('PUT', '/api/apps/' + id + '/settings', { prodOnly: false, baseUrl: base, ready: true });
    const d = (await h.call('GET', '/api/apps/' + id)).body;
    const k = Object.fromEntries(d.requests.map((x) => [x.name, x.key]));
    await h.call('PUT', '/api/apps/' + id + '/requests', {
      [k['GET boom']]: { enabled: false },
      [k['GET auth rejected']]: { expected: '401' },
      [k['Delete thing']]: { enabled: true },
    });
    const again = await h.call('POST', '/api/import', { files: [{ name: 'a.json', content: JSON.stringify(collection(base)) }] });
    assert.equal(again.body.results[0].action, 'updated');
    assert.equal(again.body.results[0].id, id);
    const d2 = (await h.call('GET', '/api/apps/' + id)).body;
    assert.equal(d2.settings.prodOnly, false);
    assert.equal(d2.requests.find((x) => x.name === 'GET boom').enabled, false);
    assert.equal(d2.requests.find((x) => x.name === 'Delete thing').enabled, true);
    const runId = (await h.call('POST', '/api/runs', { appIds: [id] })).body.runId;
    await h.waitIdle();
    const run = (await h.call('GET', '/api/runs/' + runId)).body;
    const ar = (await h.call('GET', '/api/app-runs/' + run.apps[0].appRunId)).body;
    const r = Object.fromEntries(ar.results.map((x) => [x.name, x]));
    assert.equal(r['GET boom'].outcome, 'skipped');
    assert.equal(r['GET auth rejected'].outcome, 'pass'); // expected 401 override
    assert.equal(r['Delete thing'].outcome, 'pass');
  } finally {
    await h.close();
    mock.server.close();
  }
});

test('a stuck script is killed at the hard limit and the rest are reported, not hidden', async () => {
  const mock = await startMock();
  const h = await harness({ appDeadlineMs: 5000 });
  try {
    const base = 'http://127.0.0.1:' + mock.port;
    const id = (await h.call('POST', '/api/import', { files: [{ name: 'h.json', content: JSON.stringify(collection(base, true)) }] })).body.results[0].id;
    await h.call('PUT', '/api/apps/' + id + '/settings', { prodOnly: false, ready: true });
    const t0 = Date.now();
    const runId = (await h.call('POST', '/api/runs', { appIds: [id] })).body.runId;
    await h.waitIdle(30000);
    assert.ok(Date.now() - t0 < 20000);
    const run = (await h.call('GET', '/api/runs/' + runId)).body;
    assert.match(run.apps[0].error, /limit/);
    const ar = (await h.call('GET', '/api/app-runs/' + run.apps[0].appRunId)).body;
    assert.ok(ar.results.some((x) => x.name === 'Hangs forever' && x.outcome === 'fail' && x.kind === 'timeout'));
    assert.notEqual(ar.verdict, 'working');
  } finally {
    await h.close();
    mock.server.close();
  }
});

test('cancel stops a run and does not report success', async () => {
  const mock = await startMock();
  const h = await harness({ appDeadlineMs: 30000 });
  try {
    const base = 'http://127.0.0.1:' + mock.port;
    const ids = [];
    for (const n of ['One', 'Two', 'Three']) {
      const c = collection(base, true);
      c.info.name = n;
      const id = (await h.call('POST', '/api/import', { files: [{ name: n + '.json', content: JSON.stringify(c) }] })).body.results[0].id;
      await h.call('PUT', '/api/apps/' + id + '/settings', { prodOnly: false, ready: true });
      ids.push(id);
    }
    const runId = (await h.call('POST', '/api/runs', { appIds: ids })).body.runId;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await h.call('POST', '/api/runs/cancel', {})).body.cancelled, true);
    await h.waitIdle(15000);
    const run = (await h.call('GET', '/api/runs/' + runId)).body;
    assert.equal(run.state, 'cancelled');
    assert.ok(run.apps.every((a) => a.state === 'cancelled' || a.state === 'done'));
    assert.ok(run.apps.some((a) => a.state === 'cancelled'));
  } finally {
    await h.close();
    mock.server.close();
  }
});

test('script engine runs real signing code: Web Crypto with top-level await, and CryptoJS HMAC', async () => {
  const crypto = require('crypto');
  const mock = await startMock();
  const h = await harness();
  try {
    const base = 'http://127.0.0.1:' + mock.port;
    const script = [
      "const bytes = new TextEncoder().encode('hello');",
      "const d = await crypto.subtle.digest('SHA-256', bytes);",
      "pm.request.headers.upsert({ key: 'x-digest', value: Array.from(new Uint8Array(d)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('') });",
      "pm.request.headers.upsert({ key: 'x-hmac', value: CryptoJS.HmacSHA256('msg', 'key').toString(CryptoJS.enc.Hex) });",
    ];
    const c = { info: { name: 'Signing app', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key: 'base_url', value: base }], item: [{ name: 'Signed GET', event: [{ listen: 'prerequest', script: { exec: script } }], request: { method: 'GET', url: '{{base_url}}/hdr' } }] };
    const id = (await h.call('POST', '/api/import', { files: [{ name: 's.json', content: JSON.stringify(c) }] })).body.results[0].id;
    await h.call('PUT', '/api/apps/' + id + '/settings', { prodOnly: false, ready: true });
    const runId = (await h.call('POST', '/api/runs', { appIds: [id] })).body.runId;
    await h.waitIdle();
    const run = (await h.call('GET', '/api/runs/' + runId)).body;
    const ar = (await h.call('GET', '/api/app-runs/' + run.apps[0].appRunId)).body;
    const wantDigest = crypto.createHash('sha256').update('hello').digest('hex');
    const wantHmac = crypto.createHmac('sha256', 'key').update('msg').digest('hex');
    assert.equal(ar.results[0].outcome, 'pass', JSON.stringify(ar.results[0]));
    assert.equal(ar.results[0].body, 'digest=' + wantDigest + ' hmac=' + wantHmac);
  } finally {
    await h.close();
    mock.server.close();
  }
});

test('request guards: wrong Host, missing header, cross-site Origin', async () => {
  const h = await harness();
  try {
    const base = 'http://127.0.0.1:' + h.port;
    // fetch cannot set Host, so use a raw HTTP request
    const hostStatus = await new Promise((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: h.port, path: '/api/apps', headers: { Host: 'evil.example:' + h.port } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.end();
    });
    assert.equal(hostStatus, 403);
    const noHeader = await fetch('http://localhost:' + h.port + '/api/runs/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noHeader.status, 403);
    const origin = await fetch(base.replace('127.0.0.1', 'localhost') + '/api/apps', { headers: { Origin: 'http://evil.example' } });
    assert.equal(origin.status, 403);
    assert.equal((await h.call('GET', '/api/apps')).status, 200);
    assert.equal((await h.call('GET', '/api/apps/abc')).status, 400);
    assert.equal((await h.call('GET', '/api/apps/999')).status, 404);
  } finally {
    await h.close();
  }
});
