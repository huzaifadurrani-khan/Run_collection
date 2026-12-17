'use strict';
// Runs ONE collection in its own process (so a stuck script can be killed) and prints one JSON event per line.
// Input arrives on stdin, never on the command line, so secrets do not show up in process lists.
const newman = require('newman');
const { makeMasker, maskUrl } = require('./mask');

const MAX_BODY = 16 * 1024;
const TEXTUAL = /text|json|xml|html|javascript|x-www-form-urlencoded|csv/i;

function emit(o) {
  process.stdout.write(JSON.stringify(o) + '\n');
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  let cfg;
  try {
    cfg = JSON.parse(input);
  } catch (e) {
    emit({ t: 'error', message: 'Worker received invalid input' });
    process.exit(2);
  }
  run(cfg);
});

function run(cfg) {
  const mask = makeMasker(cfg.secretValues);
  const pending = {};
  let current = null;
  const slot = (id) => (pending[id] = pending[id] || { assertions: [], scriptError: null, error: null, response: null, url: '' });

  newman.run(
    {
      collection: cfg.collection,
      envVar: Object.keys(cfg.envVars || {}).map((k) => ({ key: k, value: cfg.envVars[k], type: 'any' })),
      timeoutRequest: cfg.requestTimeoutMs,
      timeoutScript: cfg.scriptTimeoutMs,
      timeout: cfg.deadlineMs,
      insecure: false,
      reporters: [],
    },
    (err, summary) => {
      if (err) {
        emit({ t: 'error', message: mask(String(err.message || err)).slice(0, 300) });
        process.exit(1);
      }
      emit({ t: 'done', stats: summary && summary.run ? { requests: summary.run.stats.requests.total } : {} });
      process.exit(0);
    }
  )
    .on('beforeItem', (e, args) => {
      current = args.item.id;
    })
    .on('request', (err, args) => {
      const s = slot(args.item.id);
      s.url = args.request && args.request.url ? args.request.url.toString() : '';
      if (err) s.error = { code: err.code || '', message: mask(err.message || '').slice(0, 200) };
      if (args.response) s.response = args.response;
    })
    .on('assertion', (err, args) => {
      slot(args.item.id).assertions.push({ name: mask(args.assertion), failed: !!err, message: err ? mask(err.message || '').slice(0, 200) : '' });
    })
    .on('script', (err, args) => {
      if (err) slot((args.item && args.item.id) || current).scriptError = mask(err.message || 'script error').slice(0, 200);
    })
    .on('exception', (err, args) => {
      if (args && args.item) slot(args.item.id).scriptError = mask(err.message || 'script exception').slice(0, 200);
    })
    .on('item', (err, args) => {
      const id = args.item.id;
      const s = slot(id);
      const r = s.response;
      let body = '';
      let contentType = '';
      if (r) {
        contentType = String(r.headers && r.headers.get ? r.headers.get('content-type') || '' : '');
        const len = r.stream ? r.stream.length : 0;
        if (!contentType || TEXTUAL.test(contentType)) body = mask(r.stream ? r.stream.toString('utf8', 0, Math.min(len, MAX_BODY)) : '') + (len > MAX_BODY ? '\n… (truncated, ' + len + ' bytes in total)' : '');
        else body = '(' + contentType + ', ' + len + ' bytes, not shown)';
      }
      // Newman percent-encodes an unresolved {{name}} in the path, so look at the decoded URL too.
      let decoded = s.url;
      try {
        decoded = decodeURIComponent(s.url);
      } catch (e) {
        /* keep the raw URL */
      }
      const unresolved = /\{\{([^}]+)\}\}/.exec(decoded);
      emit({
        t: 'item',
        key: id,
        status: r ? r.code : null,
        ms: r ? r.responseTime : null,
        bytes: r && r.stream ? r.stream.length : null,
        contentType,
        url: maskUrl(s.url, mask),
        body,
        error: s.error,
        unresolved: unresolved ? '{{' + unresolved[1] + '}}' : null,
        scriptError: s.scriptError,
        assertions: s.assertions,
      });
      delete pending[id];
    });
}
