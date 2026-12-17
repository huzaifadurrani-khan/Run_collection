'use strict';
// Pure rules that turn raw request outcomes into pass/fail, a failure kind and an app status.
// Separate "what we saw" (kind) from "who is probably at fault" (hint); the hint is only a guess.

const NETWORK_CODES = {
  ECONNRESET: 'Connection was reset by the server (some servers block unknown User-Agents)',
  ECONNREFUSED: 'Connection refused (nothing is listening on that address)',
  ENOTFOUND: 'DNS name not found',
  EAI_AGAIN: 'DNS lookup failed',
  ETIMEDOUT: 'Timed out',
  ESOCKETTIMEDOUT: 'Timed out waiting for the response',
  ECONNABORTED: 'Connection aborted',
  EPIPE: 'Connection closed unexpectedly',
};

function expectedFor(name, override) {
  const o = String(override || '').trim();
  if (o) {
    const set = o.split(',').map((s) => s.trim()).filter(Boolean);
    return { text: set.join(','), test: (s) => set.some((p) => (/^\dxx$/i.test(p) ? String(s)[0] === p[0] : String(s) === p)) };
  }
  const n = String(name || '');
  const code = /\((\d{3})\)/.exec(n) || /\b([45]\d\d)\b/.exec(n);
  if (code) return { text: code[1], test: (s) => String(s) === code[1] };
  if (/error|invalid|missing|unauthori[sz]ed|forbidden|not found|too_short|bad request|negative/i.test(n)) {
    // A test about bad input should be answered with 400/404/422 etc. A 401/403 there usually means the credentials are broken, not the input.
    if (/unauthori[sz]ed|forbidden|auth|token|key|credential/i.test(n)) return { text: '4xx', test: (s) => s >= 400 && s < 500 };
    return { text: '4xx except 401/403', test: (s) => s >= 400 && s < 500 && s !== 401 && s !== 403 };
  }
  return { text: '2xx or 3xx', test: (s) => s >= 200 && s < 400 };
}

function networkKind(code, message) {
  const c = String(code || '');
  if (/TIMEDOUT|TIMEOUT/i.test(c) || /timed? ?out|timeout/i.test(message || '')) return 'timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'dns';
  if (/CERT|SSL|TLS|SELF_SIGNED/i.test(c)) return 'tls';
  return 'network';
}

// r: { status, error:{code,message}|null, unresolved:string|null, scriptError:string|null,
//      assertions:[{name,failed,message}], expected:{text,test} }
function evaluate(r) {
  if (r.unresolved) {
    return { outcome: 'fail', kind: 'config', hint: 'collection', reason: 'Variable ' + r.unresolved + ' has no value. Set it in Configure.' };
  }
  if (r.error) {
    const kind = networkKind(r.error.code, r.error.message);
    const base = NETWORK_CODES[r.error.code] || r.error.message || 'Request failed';
    return { outcome: 'fail', kind, hint: 'app-or-network', reason: base };
  }
  if (r.scriptError) {
    return { outcome: 'fail', kind: 'script_error', hint: 'collection', reason: 'A script in the collection failed: ' + r.scriptError };
  }
  const failedAsserts = (r.assertions || []).filter((a) => a.failed);
  if (failedAsserts.length) {
    return { outcome: 'fail', kind: 'assertion', hint: 'collection-or-app', reason: failedAsserts.length + ' check(s) failed: ' + failedAsserts.map((a) => a.name).slice(0, 3).join('; ') };
  }
  if ((r.assertions || []).length) {
    return { outcome: 'pass', kind: 'ok', hint: '', reason: 'All ' + r.assertions.length + ' check(s) in the collection passed' };
  }
  if (r.expected.test(r.status)) {
    return { outcome: 'pass', kind: 'ok', hint: '', reason: 'Status ' + r.status + ' (expected ' + r.expected.text + ')' };
  }
  if (r.status >= 500) return { outcome: 'fail', kind: 'server_error', hint: 'app', reason: 'Server error ' + r.status };
  if (r.status === 401 || r.status === 403) {
    return { outcome: 'fail', kind: 'auth', hint: 'credentials', reason: 'Rejected with ' + r.status + ': credentials in this collection are probably missing, expired or wrong' };
  }
  return { outcome: 'fail', kind: 'status_mismatch', hint: 'collection-or-app', reason: 'Status ' + r.status + ' but expected ' + r.expected.text };
}

// results: array of {outcome:'pass'|'fail'|'skipped', kind}
function appSummary(results) {
  const ran = results.filter((r) => r.outcome === 'pass' || r.outcome === 'fail');
  const failed = ran.filter((r) => r.outcome === 'fail');
  const skipped = results.filter((r) => r.outcome === 'skipped');
  const kinds = {};
  for (const f of failed) kinds[f.kind] = (kinds[f.kind] || 0) + 1;
  let verdict;
  if (ran.length === 0) verdict = 'inconclusive';
  else if (failed.length === 0) verdict = 'working';
  else if (failed.length === ran.length) verdict = 'not_working';
  else verdict = 'degraded';
  return { verdict, ran: ran.length, passed: ran.length - failed.length, failed: failed.length, skipped: skipped.length, kinds, hint: hintFor(verdict, ran.length, kinds) };
}

function hintFor(verdict, ran, kinds) {
  if (verdict === 'working') return '';
  if (verdict === 'inconclusive') return 'No request was checked (all skipped or none enabled), so nothing can be said about this app.';
  const top = Object.keys(kinds).sort((a, b) => kinds[b] - kinds[a])[0];
  switch (top) {
    case 'auth': return 'Most failures are 401/403: check the credentials stored in this collection.';
    case 'config': return 'A variable has no value: open Configure and fill it in.';
    case 'script_error': return 'A collection script failed: the collection probably needs fixing or re-importing.';
    case 'network': case 'dns': case 'tls': return 'The server could not be reached: the app may be down, the URL may be wrong, or the server blocks this client.';
    case 'timeout': return 'Requests time out: the app may be down or very slow.';
    case 'server_error': return 'The app answers with 5xx errors: likely an app problem.';
    case 'status_mismatch': case 'assertion': return 'Responses differ from what the collection expects: the endpoint may be outdated or the app may be broken.';
    default: return '';
  }
}

module.exports = { expectedFor, evaluate, appSummary, networkKind };
