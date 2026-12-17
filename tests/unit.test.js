'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expectedFor, evaluate, appSummary } = require('../server/classify');
const { makeMasker, maskUrl } = require('../server/mask');
const { loadKey, makeBox } = require('../server/crypto');
const col = require('../server/collections');

const exp = (name, o) => expectedFor(name, o);

test('expectedFor: name hints and overrides', () => {
  assert.equal(exp('Get things').test(200), true);
  assert.equal(exp('Get things').test(404), false);
  assert.equal(exp('Verify - missing API key (401)').test(401), true);
  assert.equal(exp('Verify - missing API key (401)').test(400), false);
  assert.equal(exp('Invalid number').test(422), true);
  assert.equal(exp('Invalid number').test(401), false); // bad input answered with 401 = broken credentials
  assert.equal(exp('Missing API key').test(401), true); // the name is about auth, so 401 is a legitimate answer
  assert.equal(exp('Anything', '201,204').test(204), true);
  assert.equal(exp('Anything', '4xx').test(404), true);
  assert.equal(exp('Anything', '4xx').test(200), false);
});

test('evaluate: transport, config, auth, 5xx, assertions', () => {
  const base = { status: 200, error: null, unresolved: null, scriptError: null, assertions: [], expected: exp('x') };
  assert.equal(evaluate(base).outcome, 'pass');
  assert.equal(evaluate({ ...base, status: 500 }).kind, 'server_error');
  assert.equal(evaluate({ ...base, status: 401 }).kind, 'auth');
  assert.equal(evaluate({ ...base, status: 404 }).kind, 'status_mismatch');
  assert.equal(evaluate({ ...base, status: null, error: { code: 'ECONNRESET', message: 'x' } }).kind, 'network');
  assert.equal(evaluate({ ...base, status: null, error: { code: 'ETIMEDOUT', message: 'x' } }).kind, 'timeout');
  assert.equal(evaluate({ ...base, unresolved: '{{a}}' }).kind, 'config');
  assert.equal(evaluate({ ...base, scriptError: 'boom' }).kind, 'script_error');
  const failedAssert = evaluate({ ...base, assertions: [{ name: 'a', failed: true }, { name: 'b', failed: false }] });
  assert.equal(failedAssert.kind, 'assertion');
  // the collection's own passing checks win over the default status rule
  assert.equal(evaluate({ ...base, status: 404, assertions: [{ name: 'a', failed: false }] }).outcome, 'pass');
});

test('appSummary: zero checks is never green; verdicts', () => {
  assert.equal(appSummary([]).verdict, 'inconclusive');
  assert.equal(appSummary([{ outcome: 'skipped', kind: 'skipped' }]).verdict, 'inconclusive');
  assert.equal(appSummary([{ outcome: 'pass' }, { outcome: 'skipped' }]).verdict, 'working');
  assert.equal(appSummary([{ outcome: 'pass' }, { outcome: 'fail', kind: 'auth' }]).verdict, 'degraded');
  const all = appSummary([{ outcome: 'fail', kind: 'auth' }, { outcome: 'fail', kind: 'auth' }]);
  assert.equal(all.verdict, 'not_working');
  assert.match(all.hint, /credentials/);
});

test('mask: secret values, query params, JSON fields', () => {
  const mask = makeMasker(['S3CRET-VALUE', 'ab']);
  assert.equal(mask('x S3CRET-VALUE y'), 'x *** y');
  assert.equal(mask('keep ab'), 'keep ab'); // too short to be treated as a secret
  assert.equal(maskUrl('https://h/p?api_key=abc&phone=123', mask), 'https://h/p?api_key=***&phone=123');
  assert.match(mask('{"access_token":"abcdefgh","name":"bob"}'), /"access_token":"\*\*\*"/);
  assert.match(mask('{"name":"bob"}'), /bob/);
});

test('crypto: round trip, tamper detection, key file reuse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-'));
  const key = loadKey(dir, '');
  const box = makeBox(key);
  const enc = box.encrypt('hello secret');
  assert.ok(!enc.includes('hello'));
  assert.equal(box.decrypt(enc), 'hello secret');
  assert.deepEqual(loadKey(dir, ''), key); // second start reuses data/secret.key
  const parts = enc.split('.');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => box.decrypt(parts.join('.')));
  assert.throws(() => loadKey(dir, 'nothex'));
  fs.rmSync(dir, { recursive: true, force: true });
});

const sample = () => ({
  info: { name: 'Demo', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  variable: [{ key: 'base_url', value: 'http://localhost:8000' }, { key: 'api_key', value: 'abcdefgh' }],
  item: [
    { name: 'Folder', item: [
      { name: 'Same', request: { method: 'GET', url: { raw: '{{base_url}}/a' } } },
      { name: 'Same', request: { method: 'GET', url: { raw: '{{base_url}}/a' } } },
    ] },
    { name: 'Remove thing', request: { method: 'DELETE', url: { raw: '{{base_url}}/x' } } },
    { name: 'Needs device', request: { method: 'GET', url: { raw: '{{base_url}}/d' }, header: [{ key: 'X-Firebase-Token', value: 'x' }] } },
    { name: 'Lookup (live, 10 credits)', request: { method: 'GET', url: { raw: '{{base_url}}/c' } } },
    { name: 'Credits (account balance)', request: { method: 'GET', url: { raw: '{{base_url}}/b' } } },
    { name: 'Has UA', request: { method: 'GET', url: { raw: '{{base_url}}/u' }, header: [{ key: 'User-Agent', value: 'mine' }] } },
  ],
});

test('collections: unique keys, risk flags, base url guess, localhost detection', () => {
  const inv = col.inventory(sample(), null);
  const keys = inv.requests.map((r) => r.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(inv.baseUrlVar, 'base_url');
  assert.equal(inv.requests.find((r) => r.name === 'Remove thing').risk.kind, 'write');
  assert.equal(inv.requests.find((r) => r.name === 'Needs device').risk.kind, 'device_token');
  assert.equal(inv.requests.find((r) => r.name === 'Lookup (live, 10 credits)').risk.kind, 'paid_or_write');
  assert.equal(inv.requests.find((r) => r.name === 'Credits (account balance)').risk, null); // free balance check stays on
  assert.ok(inv.requests.every((r) => r.local)); // base_url is localhost
  assert.ok(inv.variables.find((v) => v.key === 'api_key').secret);
  // keys are stable across calls
  assert.deepEqual(col.inventory(sample(), null).requests.map((r) => r.key), keys);
});

test('collections: buildRunCollection keeps only enabled requests and adds User-Agent only where missing', () => {
  const inv = col.inventory(sample(), null);
  const same = inv.requests.filter((r) => r.name === 'Same').map((r) => r.key);
  const ua = inv.requests.find((r) => r.name === 'Has UA').key;
  const built = col.buildRunCollection(sample(), [same[0], ua], 'TestUA/1');
  const flat = [];
  (function walk(items) { for (const i of items) (i.item ? walk(i.item) : flat.push(i)); })(built.item);
  assert.equal(flat.length, 2); // 2 enabled; the DELETE, device, credit and second "Same" requests were removed
  const uas = flat.map((i) => i.request.header.filter((h) => h.key.toLowerCase() === 'user-agent').map((h) => h.value));
  assert.deepEqual(uas.map((u) => u.length), [1, 1]);
  assert.ok(uas.some((u) => u[0] === 'TestUA/1'));
  assert.ok(uas.some((u) => u[0] === 'mine'));
});

test('collections: rejects things that are not collections', () => {
  assert.throws(() => col.validateCollection({}), /item/);
  assert.throws(() => col.validateCollection({ item: [], info: {} }), /name/);
  assert.throws(() => col.validateCollection([]), /object/);
});

test('real sample folder: every top-level collection parses (skipped when the folder is absent)', (t) => {
  const dir = process.env.SAMPLE_COLLECTIONS_DIR;
  if (!dir || !fs.existsSync(dir)) return t.skip('SAMPLE_COLLECTIONS_DIR not set or missing');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.postman_collection.json'));
  for (const f of files) {
    const inv = col.inventory(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), null);
    assert.ok(inv.requests.length >= 1, f);
  }
});
