'use strict';
const path = require('path');
const express = require('express');
const col = require('./collections');

function createApp({ db, store, runner, config }) {
  const app = express();
  app.disable('x-powered-by');

  // This tool runs on the user's own machine. These checks stop other websites (and DNS rebinding) from driving it.
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]'].map((h) => h + ':' + config.port));
  app.use((req, res, next) => {
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return res.status(403).json({ error: 'Open this tool at http://localhost:' + config.port });
    const origin = req.headers.origin;
    if (origin && origin !== 'http://' + req.headers.host) return res.status(403).json({ error: 'Cross-site requests are not allowed' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-requested-with'] !== 'api-checker') return res.status(403).json({ error: 'Missing X-Requested-With header' });
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    next();
  });
  app.use(express.json({ limit: '100mb' }));
  app.use(express.static(path.join(config.root, 'public')));

  const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const idOf = (req) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n < 1) {
      const e = new Error('Bad id');
      e.status = 400;
      throw e;
    }
    return n;
  };
  const notFound = (what) => Object.assign(new Error(what + ' not found'), { status: 404 });
  const parseJson = (s) => {
    try {
      return s ? JSON.parse(s) : null;
    } catch (e) {
      return null;
    }
  };

  const latestPerApp = db.prepare(`
    SELECT ar.* FROM app_runs ar
    JOIN (SELECT app_id, MAX(id) AS mid FROM app_runs WHERE verdict IS NOT NULL GROUP BY app_id) m ON ar.id = m.mid`);

  app.get('/api/status', (req, res) => {
    const last = db.prepare('SELECT id FROM runs ORDER BY id DESC LIMIT 1').get();
    res.json({ activeRunId: runner.activeRunId(), latestRunId: last ? Number(last.id) : null });
  });

  app.get('/api/apps', (req, res) => {
    const last = new Map(latestPerApp.all().map((r) => [Number(r.app_id), r]));
    res.json(store.list().map((a) => {
      const l = last.get(Number(a.id));
      return {
        id: Number(a.id),
        name: a.name,
        requests: Number(a.request_count),
        ready: !!a.ready,
        last: l ? { appRunId: Number(l.id), runId: Number(l.run_id), verdict: l.verdict, summary: parseJson(l.summary_json), finishedAt: l.finished_at, error: l.error } : null,
      };
    }));
  });

  app.post('/api/import', wrap((req, res) => {
    const files = Array.isArray(req.body && req.body.files) ? req.body.files : [];
    if (!files.length) throw Object.assign(new Error('No files received'), { status: 400 });
    if (files.length > 500) throw Object.assign(new Error('At most 500 files per import'), { status: 400 });
    const out = files.map((f) => {
      const file = String((f && f.name) || '');
      try {
        const parsed = JSON.parse(String(f.content || ''));
        const r = store.importCollection(parsed);
        return { file, ok: true, id: r.id, name: r.name, action: r.action, requests: r.requests };
      } catch (e) {
        return { file, ok: false, error: e instanceof SyntaxError ? 'Not valid JSON' : e.message };
      }
    });
    res.json({ results: out });
  }));

  app.get('/api/apps/:id', wrap((req, res) => {
    const id = idOf(req);
    const a = store.load(id);
    if (!a) throw notFound('App');
    const inv = store.describe(a);
    const warnings = [];
    const baseVal = inv.baseUrlVar ? inv.effectiveVars[inv.baseUrlVar] : null;
    if (inv.baseUrlVar && (!baseVal || (a.settings.prodOnly && col.isLocalHost(col.resolveHost(String(baseVal), {}))))) {
      warnings.push('Base URL (' + inv.baseUrlVar + ') is empty or points at localhost. Set the production URL.');
    }
    for (const r of inv.requests) {
      if (!r.enabled && r.setsVariables) warnings.push('"' + r.name + '" is skipped but its scripts set variables; requests after it may fail.');
    }
    const history = db.prepare("SELECT id, run_id, verdict, finished_at FROM app_runs WHERE app_id=? AND verdict IS NOT NULL ORDER BY id DESC LIMIT 20").all(id)
      .map((h) => ({ appRunId: Number(h.id), runId: Number(h.run_id), verdict: h.verdict, finishedAt: h.finished_at }));
    res.json({
      id,
      name: inv.name,
      ready: !!a.row.ready,
      settings: { baseUrl: a.settings.baseUrl, baseUrlVar: inv.baseUrlVar, prodOnly: a.settings.prodOnly, userAgent: a.settings.userAgent, requestTimeoutMs: a.settings.requestTimeoutMs },
      variables: store.maskedVariables(a, inv),
      hosts: inv.hosts,
      warnings,
      requests: inv.requests.map((r) => ({
        key: r.key, folder: r.folder.join(' / '), name: r.name, method: r.method, url: r.urlRaw.split('?')[0], host: r.host, local: r.local,
        enabled: r.enabled, reason: r.reason, risk: r.risk ? r.risk.kind : null, expected: r.expected, hasTests: r.hasTests, hasPrerequest: r.hasPrerequest,
      })),
      history,
    });
  }));

  app.put('/api/apps/:id/settings', wrap((req, res) => {
    const id = idOf(req);
    if (!store.saveSettings(id, req.body || {})) throw notFound('App');
    res.json({ ok: true });
  }));

  app.put('/api/apps/:id/requests', wrap((req, res) => {
    const id = idOf(req);
    if (!store.saveRequestSettings(id, req.body || {})) throw notFound('App');
    res.json({ ok: true });
  }));

  app.post('/api/apps/:id/replace', wrap((req, res) => {
    const id = idOf(req);
    if (!store.load(id)) throw notFound('App');
    let parsed;
    try {
      parsed = JSON.parse(String((req.body && req.body.content) || ''));
    } catch (e) {
      throw Object.assign(new Error('Not valid JSON'), { status: 400 });
    }
    res.json(store.importCollection(parsed, { replaceId: id }));
  }));

  app.get('/api/apps/:id/collection', wrap((req, res) => {
    const id = idOf(req);
    const a = store.load(id);
    if (!a) throw notFound('App');
    const fname = a.row.name.replace(/[^\w.-]+/g, '_') + '.postman_collection.json';
    res.setHeader('Content-Disposition', 'attachment; filename="' + fname + '"');
    res.type('application/json').send(JSON.stringify(a.collection, null, 2));
  }));

  app.delete('/api/apps/:id', wrap((req, res) => {
    const id = idOf(req);
    if (!store.remove(id)) throw notFound('App');
    res.json({ ok: true });
  }));

  app.post('/api/runs', wrap((req, res) => {
    const ids = req.body && req.body.appIds;
    const runId = runner.start(ids === 'ready' ? 'ready' : Array.isArray(ids) ? ids : []);
    res.status(202).json({ runId });
  }));

  app.post('/api/runs/cancel', wrap((req, res) => res.json({ cancelled: runner.cancel() })));

  app.get('/api/runs/:id', wrap((req, res) => {
    const id = idOf(req);
    const run = db.prepare('SELECT * FROM runs WHERE id=?').get(id);
    if (!run) throw notFound('Run');
    const rows = db.prepare('SELECT * FROM app_runs WHERE run_id=? ORDER BY id').all(id).map((r) => ({
      appRunId: Number(r.id), appId: r.app_id == null ? null : Number(r.app_id), name: r.app_name, state: r.state, verdict: r.verdict, summary: parseJson(r.summary_json), error: r.error,
    }));
    const hostGroups = db.prepare(`
      SELECT r.host AS host, COUNT(DISTINCT r.app_run_id) AS apps, COUNT(*) AS requests
      FROM results r JOIN app_runs ar ON ar.id = r.app_run_id
      WHERE ar.run_id = ? AND r.outcome = 'fail' AND r.kind IN ('network','dns','tls','timeout','server_error') AND r.host <> ''
      GROUP BY r.host HAVING COUNT(DISTINCT r.app_run_id) >= 2 ORDER BY apps DESC`).all(id)
      .map((g) => ({ host: g.host, apps: Number(g.apps), requests: Number(g.requests) }));
    res.json({ id, state: run.state, startedAt: run.started_at, finishedAt: run.finished_at, total: Number(run.total), note: run.note, apps: rows, hostGroups });
  }));

  app.get('/api/app-runs/:id', wrap((req, res) => {
    const id = idOf(req);
    const ar = db.prepare('SELECT * FROM app_runs WHERE id=?').get(id);
    if (!ar) throw notFound('Result');
    const results = db.prepare('SELECT * FROM results WHERE app_run_id=? ORDER BY seq').all(id).map((r) => ({
      seq: Number(r.seq), key: r.req_key, folder: r.folder, name: r.name, method: r.method, url: r.url, host: r.host, status: r.status, ms: r.ms, bytes: r.bytes,
      outcome: r.outcome, kind: r.kind, hint: r.hint, reason: r.reason, expected: r.expected, assertions: parseJson(r.assertions_json) || [], body: r.body,
    }));
    res.json({ appRunId: id, runId: Number(ar.run_id), appId: ar.app_id == null ? null : Number(ar.app_id), name: ar.app_name, state: ar.state, verdict: ar.verdict, summary: parseJson(ar.summary_json), error: ar.error, startedAt: ar.started_at, finishedAt: ar.finished_at, results });
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || (err.type === 'entity.too.large' ? 413 : err.type === 'entity.parse.failed' ? 400 : 500);
    if (status === 500) console.error('Unhandled error:', err.message);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
  });
  return app;
}

module.exports = { createApp };
