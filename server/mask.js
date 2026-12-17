'use strict';
// Removes secret values from anything that is stored or shown (URLs, response bodies, error text).
const SECRET_PARAM = /key|token|secret|sig|auth|password|passwd|credential/i;
const JSON_SECRET = /("(?:[^"\\]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential)[^"\\]*)"\s*:\s*")([^"\\]{4,})(")/gi;

function makeMasker(secretValues) {
  const values = Array.from(new Set((secretValues || []).map(String).filter((v) => v.length >= 4))).sort((a, b) => b.length - a.length);
  return function mask(text) {
    let t = text == null ? '' : String(text);
    for (const v of values) t = t.split(v).join('***');
    return t.replace(JSON_SECRET, '$1***$3');
  };
}

function maskUrl(url, mask) {
  let out = String(url || '');
  const q = out.indexOf('?');
  if (q >= 0) {
    const base = out.slice(0, q);
    const query = out.slice(q + 1).split('&').map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const k = pair.slice(0, eq);
      return SECRET_PARAM.test(k) ? k + '=***' : pair;
    }).join('&');
    out = base + '?' + query;
  }
  return mask(out);
}

module.exports = { makeMasker, maskUrl };
