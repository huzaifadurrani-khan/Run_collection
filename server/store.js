'use strict';
// App storage: collections and settings are encrypted at rest. Pure data access, no HTTP here.
const col = require('./collections');

const DEFAULT_SETTINGS = () => ({
  baseUrl: '',
  baseUrlVar: null,
  prodOnly: true,
  userAgent: 'Mozilla/5.0 (compatible; ApiChecker/1.0)',
  requestTimeoutMs: 15000,
  vars: {},
  requests: {},
});

function now() {
  return new Date().toISOString();
}

function createStore(db, box) {
  const q = {
    insert: db.prepare('INSERT INTO apps (name, collection_enc, settings_enc, request_count, ready, created_at, updated_at) VALUES (?,?,?,?,?,?,?)'),
    byId: db.prepare('SELECT * FROM apps WHERE id = ?'),
    byName: db.prepare('SELECT * FROM apps WHERE name = ?'),
    all: db.prepare('SELECT id, name, request_count, ready, updated_at FROM apps ORDER BY name COLLATE NOCASE'),
    updateCollection: db.prepare('UPDATE apps SET name = ?, collection_enc = ?, request_count = ?, updated_at = ? WHERE id = ?'),
    updateSettings: db.prepare('UPDATE apps SET settings_enc = ?, ready = ?, updated_at = ? WHERE id = ?'),
    remove: db.prepare('DELETE FROM apps WHERE id = ?'),
  };

  function load(row) {
    if (!row) return null;
    return {
      row,
      collection: JSON.parse(box.decrypt(row.collection_enc)),
      settings: Object.assign(DEFAULT_SETTINGS(), JSON.parse(box.decrypt(row.settings_enc))),
    };
  }

  // Imports a parsed collection. Same name = re-import: settings are kept, the collection is replaced.
  function importCollection(parsed, opts) {
    col.validateCollection(parsed);
    const name = parsed.info.name.trim();
    const count = col.annotate(JSON.parse(JSON.stringify(parsed))).length;
    const existing = opts && opts.replaceId ? q.byId.get(opts.replaceId) : q.byName.get(name);
    const ts = now();
    if (existing) {
      const clash = q.byName.get(name);
      if (clash && clash.id !== existing.id) throw new Error('Another app is already called "' + name + '"');
      q.updateCollection.run(name, box.encrypt(JSON.stringify(parsed)), count, ts, existing.id);
      return { id: Number(existing.id), name, action: 'updated', requests: count };
    }
    const res = q.insert.run(name, box.encrypt(JSON.stringify(parsed)), box.encrypt(JSON.stringify(DEFAULT_SETTINGS())), count, 0, ts, ts);
    return { id: Number(res.lastInsertRowid), name, action: 'created', requests: count };
  }

  function effectiveVars(app) {
    const vars = col.collectionVars(app.collection);
    Object.assign(vars, app.settings.vars || {});
    const inv = col.inventory(JSON.parse(JSON.stringify(app.collection)), null);
    const bv = app.settings.baseUrlVar || inv.baseUrlVar;
    if (app.settings.baseUrl && bv) vars[bv] = app.settings.baseUrl;
    return { vars, baseUrlVar: bv };
  }

  // Inventory rows plus what will really run and why.
  function describe(app) {
    const { vars, baseUrlVar } = effectiveVars(app);
    const inv = col.inventory(JSON.parse(JSON.stringify(app.collection)), vars);
    const s = app.settings;
    inv.requests = inv.requests.map((r) => {
      const ov = s.requests[r.key] || {};
      let enabled = typeof ov.enabled === 'boolean' ? ov.enabled : col.defaultEnabled(r);
      let reason = '';
      if (!enabled) reason = typeof ov.enabled === 'boolean' ? 'Turned off by you' : r.risk ? r.risk.reason : '';
      else if (r.risk) reason = 'Turned on by you (' + r.risk.reason + ')';
      if (s.prodOnly && r.local) {
        enabled = false;
        reason = 'Points at localhost and "Production only" is on';
      }
      return Object.assign({}, r, { enabled, reason, expected: ov.expected || '' });
    });
    inv.baseUrlVar = baseUrlVar;
    inv.effectiveVars = vars;
    return inv;
  }

  function maskedVariables(app, inv) {
    const own = col.collectionVars(app.collection);
    return (app.collection.variable || []).filter((v) => v && v.key).map((v) => {
      const secret = col.isSecretName(v.key);
      const override = Object.prototype.hasOwnProperty.call(app.settings.vars || {}, v.key);
      const value = override ? app.settings.vars[v.key] : own[v.key];
      return { key: v.key, secret, overridden: override, hasValue: value != null && String(value) !== '', value: secret ? '' : value == null ? '' : String(value) };
    });
  }

  function saveSettings(id, patch) {
    const app = load(q.byId.get(id));
    if (!app) return null;
    const s = app.settings;
    if (patch.baseUrl !== undefined) {
      const v = String(patch.baseUrl || '').trim();
      if (v && !/^https?:\/\/[^\s]+$/i.test(v)) throw new Error('Base URL must start with http:// or https://');
      s.baseUrl = v.replace(/\/+$/, '');
    }
    if (patch.baseUrlVar !== undefined) s.baseUrlVar = patch.baseUrlVar || null;
    if (patch.prodOnly !== undefined) s.prodOnly = !!patch.prodOnly;
    if (patch.userAgent !== undefined) s.userAgent = String(patch.userAgent || '').slice(0, 300);
    if (patch.requestTimeoutMs !== undefined) {
      const n = Number(patch.requestTimeoutMs);
      if (!Number.isFinite(n) || n < 1000 || n > 120000) throw new Error('Request timeout must be between 1000 and 120000 ms');
      s.requestTimeoutMs = Math.round(n);
    }
    if (patch.vars && typeof patch.vars === 'object') {
      for (const [k, v] of Object.entries(patch.vars)) {
        if (v === null) delete s.vars[k];
        else if (typeof v === 'string') s.vars[k] = v;
      }
    }
    const ready = patch.ready !== undefined ? (patch.ready ? 1 : 0) : Number(app.row.ready);
    q.updateSettings.run(box.encrypt(JSON.stringify(s)), ready, now(), id);
    return true;
  }

  function saveRequestSettings(id, patch) {
    const app = load(q.byId.get(id));
    if (!app) return null;
    const known = new Set(col.annotate(JSON.parse(JSON.stringify(app.collection))).map((r) => r.key));
    for (const [key, v] of Object.entries(patch || {})) {
      if (!known.has(key)) continue;
      const cur = app.settings.requests[key] || {};
      if (typeof v.enabled === 'boolean') cur.enabled = v.enabled;
      if (v.enabled === null) delete cur.enabled;
      if (typeof v.expected === 'string') cur.expected = v.expected.slice(0, 40);
      app.settings.requests[key] = cur;
    }
    q.updateSettings.run(box.encrypt(JSON.stringify(app.settings)), app.row.ready, now(), id);
    return true;
  }

  return {
    load: (id) => load(q.byId.get(id)),
    list: () => q.all.all(),
    importCollection,
    describe,
    effectiveVars,
    maskedVariables,
    saveSettings,
    saveRequestSettings,
    remove: (id) => q.remove.run(id).changes > 0,
    DEFAULT_SETTINGS,
  };
}

module.exports = { createStore };
