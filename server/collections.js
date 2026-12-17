'use strict';
// Reads a Postman collection (v2.x JSON): stable request keys, inventory, default safety flags, run-time patching.
const crypto = require('crypto');

const SECRET_NAME = /secret|token|key|password|passwd|jwk|hmac|bearer|auth|credential|signature/i;
const DEVICE_HEADER = /^(x-firebase-token|x-turnstile-token|.*integrity.*|.*attestation.*)$/i;
const RISKY_NAME = /(generat|redeem|purchase|payment|checkout|billing|delete|remove|cancel|unsubscribe|withdraw|\d+\s*credits?\b)/i;

function isSecretName(name) {
  return SECRET_NAME.test(String(name || ''));
}

function validateCollection(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('Not a JSON object');
  if (!Array.isArray(c.item)) throw new Error('No "item" list: this does not look like a Postman collection (v2.x JSON)');
  if (!c.info || typeof c.info.name !== 'string' || !c.info.name.trim()) throw new Error('Collection has no name');
  return c;
}

function urlRaw(request) {
  const u = request && request.url;
  if (!u) return '';
  if (typeof u === 'string') return u;
  if (typeof u.raw === 'string') return u.raw;
  const host = Array.isArray(u.host) ? u.host.join('.') : u.host || '';
  const p = Array.isArray(u.path) ? u.path.join('/') : u.path || '';
  return (u.protocol ? u.protocol + '://' : '') + host + (p ? '/' + p : '');
}

// Gives every request a unique, stable key. Uses the item id when present and unique.
// Mutates the item (item.id = key) so run results can be matched back to requests.
function annotate(collection) {
  const seen = new Set();
  const requests = [];
  (function walk(items, pathNames) {
    for (const it of items || []) {
      if (Array.isArray(it.item)) {
        walk(it.item, pathNames.concat(String(it.name || '')));
        continue;
      }
      if (!it.request) continue;
      const req = typeof it.request === 'string' ? { method: 'GET', url: it.request } : it.request;
      const method = String(req.method || 'GET').toUpperCase();
      let key = typeof it.id === 'string' && it.id ? it.id : '';
      if (!key || seen.has(key)) {
        const base = crypto.createHash('sha1').update(pathNames.join('/') + '|' + method + '|' + it.name).digest('hex').slice(0, 12);
        key = 'k' + base;
        let n = 1;
        while (seen.has(key)) key = 'k' + base + '_' + n++;
      }
      seen.add(key);
      it.id = key;
      requests.push({ key, item: it, request: req, method, folder: pathNames });
    }
  })(collection.item, []);
  return requests;
}

function resolveHost(raw, vars) {
  let s = String(raw || '').replace(/\{\{([^}]+)\}\}/g, (m, name) => (vars && vars[name.trim()] != null ? String(vars[name.trim()]) : m));
  s = s.replace(/^[a-z]+:\/\//i, '');
  const host = s.split(/[/?#]/)[0];
  if (/\{\{/.test(host) || !host) return '';
  return host.replace(/^.*@/, '').replace(/:\d+$/, '').toLowerCase();
}

function isLocalHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h.endsWith('.localhost');
}

function listEvents(item, kind) {
  return (item.event || []).filter((e) => e.listen === kind && e.script && [].concat(e.script.exec || []).join('').trim());
}

function collectionVars(collection) {
  const out = {};
  for (const v of collection.variable || []) if (v && v.key && !v.disabled) out[v.key] = v.value == null ? '' : String(v.value);
  return out;
}

function inventory(collection, overrides) {
  const reqs = annotate(collection);
  const vars = Object.assign(collectionVars(collection), overrides || {});
  const rows = reqs.map((r) => {
    const raw = urlRaw(r.request);
    const headers = (r.request.header || []).filter((h) => !h.disabled).map((h) => String(h.key || '').toLowerCase());
    const host = resolveHost(raw, vars);
    const pre = listEvents(r.item, 'prerequest');
    const test = listEvents(r.item, 'test');
    const scriptText = pre.concat(test).map((e) => [].concat(e.script.exec).join('\n')).join('\n');
    const risk = riskOf(r.method, r.item.name, raw, headers);
    return {
      key: r.key,
      folder: r.folder,
      name: String(r.item.name || '(unnamed)'),
      method: r.method,
      urlRaw: raw,
      host,
      local: host ? isLocalHost(host) : /localhost|127\.0\.0\.1/.test(raw),
      headers,
      hasTests: test.length > 0,
      hasPrerequest: pre.length > 0,
      setsVariables: /\.(set|unset)\s*\(/.test(scriptText),
      risk,
    };
  });
  const variables = (collection.variable || []).filter((v) => v && v.key).map((v) => ({
    key: v.key,
    secret: isSecretName(v.key),
    hasValue: v.value != null && String(v.value) !== '',
  }));
  const baseUrlVar = guessBaseUrlVar(rows);
  return {
    name: collection.info.name.trim(),
    requests: rows,
    variables,
    baseUrlVar,
    hosts: Array.from(new Set(rows.map((r) => r.host).filter(Boolean))).sort(),
  };
}

function riskOf(method, name, raw, headers) {
  if (headers.some((h) => DEVICE_HEADER.test(h))) return { kind: 'device_token', reason: 'Needs a device token (Firebase, Turnstile or Play Integrity) that a server cannot create' };
  if (['DELETE', 'PUT', 'PATCH'].includes(method)) return { kind: 'write', reason: method + ' changes or deletes data' };
  const path = raw.split('?')[0];
  if (RISKY_NAME.test(String(name)) || RISKY_NAME.test(path)) return { kind: 'paid_or_write', reason: 'Name or path suggests it costs money, uses a single-use code, or changes data' };
  return null;
}

function guessBaseUrlVar(rows) {
  const counts = {};
  for (const r of rows) {
    const m = /^\{\{([^}]+)\}\}/.exec(r.urlRaw);
    if (m) counts[m[1].trim()] = (counts[m[1].trim()] || 0) + 1;
  }
  const names = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  const preferred = names.find((n) => /^(base_?url|baseurl|host|api_?url|url)$/i.test(n));
  return preferred || names[0] || null;
}

function defaultEnabled(row) {
  return !row.risk;
}

// Builds the collection that is actually run: only enabled requests, a default User-Agent where a request has none.
function buildRunCollection(collection, enabledKeys, userAgent) {
  const copy = JSON.parse(JSON.stringify(collection));
  annotate(copy);
  const enabled = new Set(enabledKeys);
  (function prune(items) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (Array.isArray(it.item)) {
        prune(it.item);
        if (it.item.length === 0) items.splice(i, 1);
      } else if (it.request) {
        if (!enabled.has(it.id)) {
          items.splice(i, 1);
        } else if (userAgent && typeof it.request === 'object') {
          const hdrs = it.request.header || [];
          if (!hdrs.some((h) => String(h.key || '').toLowerCase() === 'user-agent' && !h.disabled)) {
            hdrs.push({ key: 'User-Agent', value: userAgent });
          }
          it.request.header = hdrs;
        }
      }
    }
  })(copy.item);
  return copy;
}

module.exports = {
  isSecretName,
  validateCollection,
  annotate,
  inventory,
  defaultEnabled,
  buildRunCollection,
  collectionVars,
  resolveHost,
  isLocalHost,
  urlRaw,
};
