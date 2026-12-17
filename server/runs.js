'use strict';
// Runs apps one after another. Each app runs in its own worker process with a hard time limit.
const path = require('path');
const { spawn } = require('child_process');
const col = require('./collections');
const { expectedFor, evaluate, appSummary } = require('./classify');

const WORKER = path.join(__dirname, 'worker.js');
const MAX_OUT = 50 * 1024 * 1024;

function now() {
  return new Date().toISOString();
}

function createRunner({ db, store, config }) {
  const q = {
    insRun: db.prepare('INSERT INTO runs (state, started_at, total) VALUES (?,?,?)'),
    insAppRun: db.prepare('INSERT INTO app_runs (run_id, app_id, app_name, state) VALUES (?,?,?,?)'),
    setAppRun: db.prepare('UPDATE app_runs SET state=?, started_at=COALESCE(started_at, ?) WHERE id=?'),
    finAppRun: db.prepare('UPDATE app_runs SET state=?, verdict=?, summary_json=?, error=?, finished_at=? WHERE id=?'),
    finRun: db.prepare('UPDATE runs SET state=?, finished_at=?, note=? WHERE id=?'),
    insResult: db.prepare('INSERT INTO results (app_run_id, seq, req_key, folder, name, method, url, host, status, ms, bytes, outcome, kind, hint, reason, expected, assertions_json, body) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
    appRunsOfRun: db.prepare("SELECT id, app_id FROM app_runs WHERE run_id=? AND state='queued' ORDER BY id"),
    oldRuns: db.prepare('SELECT id FROM runs ORDER BY id DESC LIMIT -1 OFFSET ?'),
    delRun: db.prepare('DELETE FROM runs WHERE id=?'),
    stale: db.prepare("UPDATE runs SET state='interrupted', finished_at=? WHERE state='running'"),
    staleApp: db.prepare("UPDATE app_runs SET state='interrupted', finished_at=? WHERE state IN ('running','queued')"),
  };

  q.stale.run(now());
  q.staleApp.run(now());

  let active = null; // { runId, cancelled, child }

  function insertResult(appRunId, seq, row, ev) {
    q.insResult.run(
      appRunId, seq, row.key, row.folder.join(' / '), row.name, row.method,
      ev.url || row.urlRaw, ev.host || row.host || '', ev.status == null ? null : ev.status, ev.ms == null ? null : ev.ms, ev.bytes == null ? null : ev.bytes,
      ev.outcome, ev.kind || '', ev.hint || '', ev.reason || '', ev.expected || '',
      JSON.stringify(ev.assertions || []), ev.body || ''
    );
  }

  function runWorker(input, onItem, onSpawn) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--no-warnings', WORKER], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      onSpawn(child);
      let buf = '';
      let total = 0;
      let errText = '';
      let finished = false;
      let timedOut = false;
      let workerError = null;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, config.appDeadlineMs);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        total += d.length;
        if (total > MAX_OUT) {
          child.kill('SIGKILL');
          return;
        }
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch (e) {
            continue;
          }
          if (ev.t === 'item') onItem(ev);
          else if (ev.t === 'error') workerError = ev.message;
          else if (ev.t === 'done') finished = true;
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d) => {
        if (errText.length < 1000) errText += d;
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ finished, timedOut, workerError, code, stderr: errText });
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ finished: false, timedOut: false, workerError: 'Could not start worker: ' + e.message, code: -1, stderr: '' });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
    });
  }

  async function runApp(appRunId, appId) {
    q.setAppRun.run('running', now(), appRunId);
    const app = store.load(appId);
    if (!app) {
      q.finAppRun.run('done', 'inconclusive', JSON.stringify({ verdict: 'inconclusive', ran: 0, passed: 0, failed: 0, skipped: 0, kinds: {}, hint: 'This app was deleted.' }), 'App no longer exists', now(), appRunId);
      return;
    }
    const inv = store.describe(app);
    const byKey = new Map(inv.requests.map((r, i) => [r.key, { row: r, seq: i }]));
    const stored = [];
    inv.requests.forEach((r, i) => {
      if (!r.enabled) {
        insertResult(appRunId, i, r, { outcome: 'skipped', kind: 'skipped', reason: r.reason || 'Turned off' });
        stored.push({ outcome: 'skipped', kind: 'skipped' });
      }
    });
    const enabledKeys = inv.requests.filter((r) => r.enabled).map((r) => r.key);
    if (!enabledKeys.length) {
      const sum = appSummary(stored);
      q.finAppRun.run('done', sum.verdict, JSON.stringify(sum), null, now(), appRunId);
      return;
    }

    const { vars } = store.effectiveVars(app);
    const envVars = Object.assign({}, app.settings.vars || {});
    if (app.settings.baseUrl && inv.baseUrlVar) envVars[inv.baseUrlVar] = app.settings.baseUrl;
    const secretValues = Object.keys(vars).filter((k) => col.isSecretName(k)).map((k) => vars[k]);
    const runCollection = col.buildRunCollection(app.collection, enabledKeys, app.settings.userAgent);
    const seen = new Set();
    const mkFailure = (r, kind, reason) => ({ outcome: 'fail', kind, hint: 'app-or-network', reason });

    const res = await runWorker(
      {
        collection: runCollection,
        envVars,
        secretValues,
        requestTimeoutMs: app.settings.requestTimeoutMs,
        scriptTimeoutMs: 10000,
        deadlineMs: Math.max(5000, config.appDeadlineMs - 5000),
      },
      (ev) => {
        const m = byKey.get(ev.key);
        if (!m) return;
        seen.add(ev.key);
        const expected = expectedFor(m.row.name, m.row.expected);
        const verdict = evaluate({ status: ev.status, error: ev.error, unresolved: ev.unresolved, scriptError: ev.scriptError, assertions: ev.assertions, expected });
        let host = m.row.host;
        try {
          host = new URL(ev.url).hostname || host;
        } catch (e) {
          /* keep inventory host */
        }
        const full = Object.assign({}, verdict, { url: ev.url, host, status: ev.status, ms: ev.ms, bytes: ev.bytes, assertions: ev.assertions, body: ev.body, expected: expected.text });
        insertResult(appRunId, m.seq, m.row, full);
        stored.push({ outcome: verdict.outcome, kind: verdict.kind });
      },
      (child) => {
        if (active) active.child = child;
      }
    );

    let error = null;
    const stopped = res.timedOut || (active && active.cancelled);
    for (const key of enabledKeys) {
      if (seen.has(key)) continue;
      const m = byKey.get(key);
      const reason = active && active.cancelled
        ? 'Run was cancelled before this request'
        : res.timedOut
          ? 'Not reached: the whole app run exceeded its ' + Math.round(config.appDeadlineMs / 1000) + ' s limit'
          : 'Not reached: the worker stopped early' + (res.workerError ? ' (' + res.workerError + ')' : '');
      if (active && active.cancelled) {
        insertResult(appRunId, m.seq, m.row, { outcome: 'skipped', kind: 'cancelled', reason });
        stored.push({ outcome: 'skipped', kind: 'cancelled' });
      } else {
        insertResult(appRunId, m.seq, m.row, mkFailure(m.row, res.timedOut ? 'timeout' : 'worker', reason));
        stored.push({ outcome: 'fail', kind: res.timedOut ? 'timeout' : 'worker' });
      }
    }
    if (res.timedOut) error = 'Stopped: exceeded the ' + Math.round(config.appDeadlineMs / 1000) + ' s limit for one app';
    else if (res.workerError) error = res.workerError;
    else if (!res.finished && !stopped) error = 'Worker exited unexpectedly (code ' + res.code + ')';
    const sum = appSummary(stored);
    q.finAppRun.run(active && active.cancelled ? 'cancelled' : 'done', sum.verdict, JSON.stringify(sum), error, now(), appRunId);
  }

  function prune() {
    for (const r of q.oldRuns.all(config.keepRuns)) q.delRun.run(r.id);
  }

  function start(appIds) {
    if (active) {
      const e = new Error('A run is already in progress');
      e.status = 409;
      throw e;
    }
    let ids = appIds;
    let note = '';
    if (appIds === 'ready') {
      const all = store.list();
      ids = all.filter((a) => a.ready).map((a) => Number(a.id));
      const notReady = all.length - ids.length;
      if (notReady) note = notReady + ' app(s) not marked ready were left out';
    }
    ids = (ids || []).map(Number).filter((n) => Number.isInteger(n));
    const apps = ids.map((id) => store.list().find((a) => Number(a.id) === id)).filter(Boolean);
    if (!apps.length) {
      const e = new Error('No apps to run. Mark apps as ready, or select some.');
      e.status = 400;
      throw e;
    }
    const run = q.insRun.run('running', now(), apps.length);
    const runId = Number(run.lastInsertRowid);
    for (const a of apps) q.insAppRun.run(runId, Number(a.id), a.name, 'queued');
    active = { runId, cancelled: false, child: null };
    q.finRun.run('running', null, note, runId);

    (async () => {
      try {
        for (const ar of q.appRunsOfRun.all(runId)) {
          if (active.cancelled) break;
          try {
            await runApp(Number(ar.id), ar.app_id);
          } catch (e) {
            q.finAppRun.run('done', 'inconclusive', JSON.stringify({ verdict: 'inconclusive', ran: 0, passed: 0, failed: 0, skipped: 0, kinds: {}, hint: 'The checker itself failed on this app.' }), String(e.message || e).slice(0, 300), now(), Number(ar.id));
          }
        }
        for (const ar of q.appRunsOfRun.all(runId)) q.finAppRun.run('cancelled', null, null, null, now(), Number(ar.id));
        q.finRun.run(active.cancelled ? 'cancelled' : 'done', now(), note, runId);
      } finally {
        active = null;
        prune();
      }
    })();
    return runId;
  }

  function cancel() {
    if (!active) return false;
    active.cancelled = true;
    if (active.child) active.child.kill('SIGKILL');
    return true;
  }

  return { start, cancel, activeRunId: () => (active ? active.runId : null) };
}

module.exports = { createRunner };
