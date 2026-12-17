'use strict';
// Plain JavaScript, no build step. All text is inserted with textContent: responses from apps are untrusted.
const main = document.getElementById('main');
const runbar = document.getElementById('runbar');
const topActions = document.getElementById('topActions');

const VERDICT = { working: 'Working', degraded: 'Partly working', not_working: 'Not working', inconclusive: 'Not checked', none: 'Not run yet', cancelled: 'Cancelled', interrupted: 'Interrupted' };
const OUTCOME = { pass: 'Passed', fail: 'Failed', skipped: 'Skipped' };
const state = { apps: [], filter: 'all', search: '', selected: new Set(), active: null, lastRunId: null, importReport: null, tab: 'results' };

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open') el[k] = !!v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}

async function api(method, url, body) {
  const opt = { method, headers: { 'X-Requested-With': 'api-checker' } };
  if (body !== undefined) {
    opt.headers['Content-Type'] = 'application/json';
    opt.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opt);
  } catch (e) {
    throw new Error('Cannot reach the checker. Is it still running?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
  return data;
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
const fail = (e) => toast(e.message || String(e));

// replaceChildren() would print null/false/arrays as text, so empty values are dropped first.
const mount = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));

const badge = (v, text) => h('span', { class: 'badge b-' + (v || 'none') }, text || VERDICT[v || 'none'] || v);
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

// ---------- top bar ----------
function renderTop() {
  const running = !!state.active;
  mount(topActions, 
    h('button', { onclick: () => pickFiles(false) }, 'Import files'),
    h('button', { onclick: () => pickFiles(true) }, 'Import folder'),
    h('button', { class: 'primary', disabled: running, onclick: () => startRun('ready') }, 'Run all ready'),
    h('button', { disabled: running || !state.selected.size, onclick: () => startRun([...state.selected]) }, 'Run selected (' + state.selected.size + ')'),
    running ? h('button', { class: 'danger', onclick: () => api('POST', '/api/runs/cancel', {}).then(() => toast('Cancelling…')).catch(fail) }, 'Cancel run') : null
  );
}

// ---------- import ----------
function pickFiles(folder) {
  const input = h('input', { type: 'file', multiple: true, accept: '.json,application/json', style: 'display:none' });
  if (folder) input.setAttribute('webkitdirectory', '');
  input.addEventListener('change', () => importFiles([...input.files]));
  document.body.append(input);
  input.click();
  setTimeout(() => input.remove(), 60000);
}

async function importFiles(files) {
  const picked = files.filter((f) => /\.json$/i.test(f.name) && !/(^|[\\/])(old|archive)/i.test(f.webkitRelativePath || ''));
  if (!picked.length) return toast('No .json collection files found in that selection.');
  const results = [];
  try {
    for (let i = 0; i < picked.length; i += 15) {
      const chunk = await Promise.all(picked.slice(i, i + 15).map(async (f) => ({ name: f.webkitRelativePath || f.name, content: await f.text() })));
      toast('Importing ' + Math.min(i + 15, picked.length) + ' of ' + picked.length + '…');
      results.push(...(await api('POST', '/api/import', { files: chunk })).results);
    }
  } catch (e) {
    return fail(e);
  }
  state.importReport = results;
  const ok = results.filter((r) => r.ok);
  toast('Imported ' + ok.length + ' of ' + results.length + ' file(s).');
  route();
}

// ---------- running ----------
async function startRun(ids) {
  try {
    await api('POST', '/api/runs', { appIds: ids });
    toast('Run started');
    poll(true);
  } catch (e) {
    fail(e);
  }
}

let pollTimer = null;
async function poll(force) {
  clearTimeout(pollTimer);
  let st;
  try {
    st = await api('GET', '/api/status');
  } catch (e) {
    runbar.hidden = false;
    runbar.textContent = e.message;
    pollTimer = setTimeout(poll, 4000);
    return;
  }
  const was = state.active;
  state.lastRunId = st.latestRunId;
  state.active = st.activeRunId;
  renderTop();
  if (st.activeRunId) {
    const run = await api('GET', '/api/runs/' + st.activeRunId).catch(() => null);
    if (run) {
      const done = run.apps.filter((a) => ['done', 'cancelled', 'interrupted'].includes(a.state)).length;
      const cur = run.apps.find((a) => a.state === 'running');
      runbar.hidden = false;
      runbar.replaceChildren(h('progress', { max: run.total, value: done, 'aria-label': 'Run progress' }), 'Checked ' + done + ' of ' + run.total + (cur ? ' — now: ' + cur.name : ''));
    }
    if (currentView() === 'dash') await loadDashboard(true);
    pollTimer = setTimeout(poll, 1500);
  } else {
    runbar.hidden = true;
    if (was || force) {
      if (was) toast('Run finished');
      route();
    }
    pollTimer = setTimeout(poll, 5000);
  }
}

// ---------- dashboard ----------
const currentView = () => (location.hash.startsWith('#/app/') ? 'app' : 'dash');

async function loadDashboard(soft) {
  state.apps = await api('GET', '/api/apps');
  if (soft) renderAppsTable();
}

function appStatus(a) {
  return a.last ? a.last.verdict : null;
}

function matches(a) {
  const f = state.filter;
  const v = appStatus(a);
  if (f === 'notready' && a.ready) return false;
  if (f === 'notrun' && v) return false;
  if (['working', 'degraded', 'not_working', 'inconclusive'].includes(f) && v !== f) return false;
  return !state.search || a.name.toLowerCase().includes(state.search.toLowerCase());
}

async function renderDashboard() {
  await loadDashboard(false);
  let hosts = [];
  if (state.lastRunId) hosts = (await api('GET', '/api/runs/' + state.lastRunId).catch(() => ({ hostGroups: [] }))).hostGroups || [];
  const count = (fn) => state.apps.filter(fn).length;
  const tiles = [
    ['all', 'All apps', state.apps.length],
    ['working', 'Working', count((a) => appStatus(a) === 'working')],
    ['degraded', 'Partly working', count((a) => appStatus(a) === 'degraded')],
    ['not_working', 'Not working', count((a) => appStatus(a) === 'not_working')],
    ['inconclusive', 'Not checked', count((a) => appStatus(a) === 'inconclusive')],
    ['notrun', 'Never run', count((a) => !a.last)],
    ['notready', 'Not ready', count((a) => !a.ready)],
  ];
  mount(main,
    state.importReport ? importReportCard() : null,
    hosts.length ? h('div', { class: 'banner', role: 'alert' }, 'Shared server problem in the last run: ', hosts.map((g) => g.host + ' (' + g.apps + ' apps, ' + g.requests + ' requests failing)').join('; '), '. These apps may be failing for the same reason.') : null,
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter apps' }, tiles.map(([k, label, n]) => h('button', { class: 'chip', 'aria-pressed': String(state.filter === k), onclick: () => { state.filter = k; renderDashboard(); } }, label + ' ' + n))),
    h('div', { class: 'row', style: 'margin-bottom:12px' },
      h('div', { class: 'grow' }, h('input', { type: 'search', placeholder: 'Search apps', 'aria-label': 'Search apps', value: state.search, oninput: (e) => { state.search = e.target.value; renderAppsTable(); } })),
      h('button', { onclick: () => (state.selected.size ? markReady([...state.selected], true) : toast('Select one or more apps first.')) }, 'Mark selected ready'),
      h('button', { onclick: () => { for (const a of state.apps.filter(matches)) state.selected.add(a.id); renderAppsTable(); renderTop(); } }, 'Select shown'),
      h('button', { onclick: () => { state.selected.clear(); renderAppsTable(); renderTop(); } }, 'Clear selection')
    ),
    h('div', { id: 'tablehost' })
  );
  renderAppsTable();
  renderTop();
}

function importReportCard() {
  const r = state.importReport;
  const bad = r.filter((x) => !x.ok);
  return h('div', { class: 'card' },
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Import result'), h('button', { onclick: () => { state.importReport = null; renderDashboard(); } }, 'Dismiss')),
    h('p', {}, r.filter((x) => x.action === 'created').length + ' new, ' + r.filter((x) => x.action === 'updated').length + ' updated (settings kept), ' + bad.length + ' failed.'),
    h('p', { class: 'muted small' }, 'New apps are not ready yet. Open each one, set the base URL, then mark it ready (or select several and use "Mark selected ready").'),
    bad.length ? h('ul', {}, bad.slice(0, 30).map((x) => h('li', {}, x.file + ': ' + x.error))) : null
  );
}

async function markReady(ids, ready) {
  try {
    await Promise.all(ids.map((id) => api('PUT', '/api/apps/' + id + '/settings', { ready })));
    toast(ids.length + ' app(s) marked ' + (ready ? 'ready' : 'not ready'));
    await renderDashboard();
  } catch (e) {
    fail(e);
  }
}

function renderAppsTable() {
  const host = document.getElementById('tablehost');
  if (!host) return;
  const rows = state.apps.filter(matches);
  if (!state.apps.length) {
    host.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'No apps yet'), h('p', {}, 'Use "Import folder" to add all your Postman collection files at once, or "Import files" to add one new app.')));
    return;
  }
  const head = h('tr', {}, ['', 'App', 'Status', 'Last check (passed / failed / skipped)', 'Last run', 'Ready', 'Requests'].map((t) => h('th', { scope: 'col' }, t)));
  const body = rows.map((a) => {
    const s = a.last && a.last.summary;
    return h('tr', {},
      h('td', {}, h('input', { type: 'checkbox', 'aria-label': 'Select ' + a.name, checked: state.selected.has(a.id), onchange: (e) => { e.target.checked ? state.selected.add(a.id) : state.selected.delete(a.id); renderTop(); } })),
      h('td', {}, h('a', { href: '#/app/' + a.id + '/results' }, a.name)),
      h('td', {}, badge(appStatus(a))),
      h('td', { class: 'small' }, s ? s.passed + ' / ' + s.failed + ' / ' + s.skipped : '—'),
      h('td', { class: 'small' }, a.last ? when(a.last.finishedAt) : '—'),
      h('td', {}, h('input', { type: 'checkbox', 'aria-label': a.name + ' is ready to run', checked: a.ready, onchange: (e) => markReady([a.id], e.target.checked) })),
      h('td', { class: 'num' }, a.requests)
    );
  });
  host.replaceChildren(h('div', { class: 'tablewrap' }, h('table', {}, h('caption', { class: 'small muted', style: 'text-align:left;padding:8px' }, rows.length + ' of ' + state.apps.length + ' apps shown'), h('thead', {}, head), h('tbody', {}, body))));
}

// ---------- app detail ----------
async function renderApp(id, tab) {
  state.tab = tab || 'results';
  const a = await api('GET', '/api/apps/' + id);
  const latest = a.history[0] ? await api('GET', '/api/app-runs/' + a.history[0].appRunId) : null;
  const tabs = [['results', 'Results'], ['configure', 'Configure'], ['requests', 'Requests']];
  mount(main,
    h('p', {}, h('a', { href: '#/' }, '← All apps')),
    h('div', { class: 'row' },
      h('h2', { class: 'grow', style: 'margin:0' }, a.name, ' ', badge(latest ? latest.verdict : null)),
      h('button', { class: 'primary', disabled: !!state.active, onclick: () => startRun([id]) }, 'Run this app')
    ),
    latest && latest.summary && latest.summary.hint ? h('p', { class: 'muted' }, latest.summary.hint) : null,
    latest && latest.error ? h('div', { class: 'banner err' }, latest.error) : null,
    a.warnings.map((w) => h('div', { class: 'banner' }, w)),
    h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([k, label]) => h('button', { role: 'tab', 'aria-selected': String(state.tab === k), onclick: () => (location.hash = '#/app/' + id + '/' + k) }, label))),
    state.tab === 'results' ? resultsView(latest) : state.tab === 'configure' ? configureView(a) : requestsView(a)
  );
}

function resultsView(latest) {
  if (!latest) return h('p', { class: 'muted' }, 'This app has not been run yet. Configure it, then press "Run this app".');
  const s = latest.summary || {};
  return h('div', {},
    h('p', { class: 'muted small' }, 'Run finished ' + when(latest.finishedAt) + ' — ' + (s.passed || 0) + ' passed, ' + (s.failed || 0) + ' failed, ' + (s.skipped || 0) + ' skipped. Requests are in collection order.'),
    latest.results.map((r) => h('details', { class: 'req', open: r.outcome === 'fail' },
      h('summary', {},
        badge(r.outcome, OUTCOME[r.outcome]),
        h('span', { class: 'method' }, r.method),
        h('strong', { class: 'grow' }, r.name),
        h('span', { class: 'small muted' }, r.status != null ? 'HTTP ' + r.status : '', r.ms != null ? ' · ' + r.ms + ' ms' : '')
      ),
      h('div', { class: 'detail' },
        h('p', {}, h('strong', {}, r.outcome === 'fail' ? 'Why it failed: ' : 'Result: '), r.reason || '—', r.hint ? h('span', { class: 'muted' }, ' (probably: ' + hintText(r.hint) + ')') : null),
        r.folder ? h('p', { class: 'small muted' }, 'Folder: ' + r.folder) : null,
        r.url ? h('p', { class: 'small' }, 'URL: ', h('code', {}, r.url)) : null,
        r.expected ? h('p', { class: 'small muted' }, 'Expected status: ' + r.expected) : null,
        r.assertions.length ? h('ul', { class: 'small' }, r.assertions.map((x) => h('li', {}, (x.failed ? 'Failed: ' : 'Passed: ') + x.name + (x.message ? ' — ' + x.message : '')))) : null,
        r.body ? h('pre', { tabindex: '0', 'aria-label': 'Response body of ' + r.name }, prettyBody(r.body)) : null
      )))
  );
}

function hintText(x) {
  return { app: 'an app problem', 'app-or-network': 'the app or the network', credentials: 'missing or wrong credentials', collection: 'a problem in the collection', 'collection-or-app': 'the collection or the app' }[x] || x;
}

function prettyBody(t) {
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch (e) {
    return t;
  }
}

function configureView(a) {
  const baseVar = a.settings.baseUrlVar;
  const f = {};
  const varInputs = {};
  const field = (label, hint, input) => h('label', { class: 'field' }, label, hint ? h('span', { class: 'hint' }, hint) : null, input);
  f.baseUrl = h('input', { type: 'url', value: a.settings.baseUrl || (baseVar ? (a.variables.find((v) => v.key === baseVar) || {}).value || '' : ''), placeholder: 'https://api.example.com', disabled: !baseVar });
  f.prod = h('input', { type: 'checkbox', checked: a.settings.prodOnly });
  f.ua = h('input', { type: 'text', value: a.settings.userAgent });
  f.timeout = h('input', { type: 'number', min: 1000, max: 120000, step: 500, value: a.settings.requestTimeoutMs });

  const save = async (ready) => {
    const vars = {};
    for (const [k, inp] of Object.entries(varInputs)) {
      const v = a.variables.find((x) => x.key === k);
      if (v.secret && inp.value === '') continue; // empty secret field = keep what is stored
      if (!v.secret && inp.value === v.value) continue;
      vars[k] = inp.value;
    }
    try {
      await api('PUT', '/api/apps/' + a.id + '/settings', Object.assign({ baseUrl: baseVar ? f.baseUrl.value : undefined, prodOnly: f.prod.checked, userAgent: f.ua.value, requestTimeoutMs: Number(f.timeout.value), vars }, ready ? { ready: true } : {}));
      toast(ready ? 'Saved and marked ready' : 'Saved');
      renderApp(a.id, 'configure');
    } catch (e) {
      fail(e);
    }
  };

  const varRows = a.variables.map((v) => {
    const inp = h('input', { type: v.secret ? 'password' : 'text', value: v.value, autocomplete: 'off', placeholder: v.secret ? (v.hasValue ? '•••••• stored (leave empty to keep)' : 'empty') : '', 'aria-label': 'Value of ' + v.key });
    varInputs[v.key] = inp;
    return h('tr', {}, h('td', {}, h('code', {}, v.key), v.secret ? h('span', { class: 'small muted' }, ' (secret)') : null), h('td', {}, inp));
  });

  return h('div', {},
    h('div', { class: 'card' },
      h('h2', {}, 'Where to test'),
      baseVar ? field('Base URL', 'Replaces the collection variable "' + baseVar + '". Use the production address.', f.baseUrl) : h('p', { class: 'muted' }, 'This collection has full addresses in its requests, so there is no base URL to set. Hosts used: ' + (a.hosts.join(', ') || 'none')),
      h('label', { class: 'row', style: 'min-height:44px' }, f.prod, 'Production only: skip requests that point at localhost'),
      field('User-Agent for requests that have none', 'Some servers reset connections from Postman/Newman. Change this if you see "Connection was reset".', f.ua),
      field('Request timeout (milliseconds)', '', f.timeout)
    ),
    h('div', { class: 'card' },
      h('h2', {}, 'Variables'),
      a.variables.length ? h('div', { class: 'tablewrap' }, h('table', { class: 'vars' }, h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Name'), h('th', { scope: 'col' }, 'Value'))), h('tbody', {}, varRows))) : h('p', { class: 'muted' }, 'This collection has no variables.'),
      h('p', { class: 'small muted' }, 'Your changes are stored as overrides. The original collection is kept unchanged, and secret values are never shown again.')
    ),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => save(true) }, 'Save and mark ready'),
      h('button', { onclick: () => save(false) }, 'Save only'),
      h('a', { class: 'btn', href: '/api/apps/' + a.id + '/collection' }, 'Download collection file'),
      h('label', { class: 'btn' }, 'Replace with a fixed file', h('input', { type: 'file', accept: '.json', style: 'display:none', onchange: (e) => replaceFile(a.id, e.target.files[0]) })),
      h('button', { class: 'danger', onclick: () => deleteApp(a) }, 'Delete app')
    )
  );
}

async function replaceFile(id, file) {
  if (!file) return;
  try {
    const r = await api('POST', '/api/apps/' + id + '/replace', { content: await file.text() });
    toast('Collection replaced (' + r.requests + ' requests). Settings were kept.');
    renderApp(id, 'requests');
  } catch (e) {
    fail(e);
  }
}

async function deleteApp(a) {
  if (!confirm('Delete "' + a.name + '" and its run history? Re-import it later if you need it back.')) return;
  try {
    await api('DELETE', '/api/apps/' + a.id);
    toast('Deleted ' + a.name);
    location.hash = '#/';
  } catch (e) {
    fail(e);
  }
}

function requestsView(a) {
  const changes = {};
  const set = (key, patch) => (changes[key] = Object.assign(changes[key] || {}, patch));
  const checks = [];
  const rows = a.requests.map((r) => {
    const cb = h('input', { type: 'checkbox', checked: r.enabled, disabled: a.settings.prodOnly && r.local, 'aria-label': 'Run ' + r.name, onchange: (e) => set(r.key, { enabled: e.target.checked }) });
    checks.push([r, cb]);
    return h('tr', {},
      h('td', {}, cb),
      h('td', {}, h('span', { class: 'method' }, r.method), ' ', r.name, r.folder ? h('div', { class: 'small muted' }, r.folder) : null, r.reason ? h('div', { class: 'small muted' }, r.reason) : null),
      h('td', { class: 'small' }, r.host || '—'),
      h('td', {}, h('input', { type: 'text', value: r.expected, placeholder: 'auto', 'aria-label': 'Expected status for ' + r.name, style: 'width:90px', onchange: (e) => set(r.key, { expected: e.target.value }) }))
    );
  });
  const bulk = (fn) => () => checks.forEach(([r, cb]) => { if (!cb.disabled) { const v = fn(r); if (cb.checked !== v) { cb.checked = v; set(r.key, { enabled: v }); } } });
  return h('div', {},
    h('p', { class: 'muted small' }, 'Turn off requests that are outdated or that you do not want to run. Requests that look paid, single-use or destructive, or that need a device token, are off by default. "Expected status" can be 200, 201, 4xx and so on; leave it as auto to use the collection\'s own checks or a 2xx/3xx default.'),
    h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('button', { onclick: bulk(() => true) }, 'Select all'),
      h('button', { onclick: bulk((r) => !r.risk) }, 'Only safe ones'),
      h('button', { onclick: bulk(() => false) }, 'Select none'),
      h('button', { class: 'primary', onclick: async () => { try { await api('PUT', '/api/apps/' + a.id + '/requests', changes); toast('Saved'); renderApp(a.id, 'requests'); } catch (e) { fail(e); } } }, 'Save changes')
    ),
    h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Run', 'Request', 'Host', 'Expected status'].map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, rows)))
  );
}

// ---------- routing ----------
async function route() {
  const m = /^#\/app\/(\d+)(?:\/(\w+))?/.exec(location.hash);
  renderTop();
  try {
    if (m) await renderApp(Number(m[1]), m[2]);
    else await renderDashboard();
  } catch (e) {
    main.replaceChildren(h('div', { class: 'banner err' }, e.message));
  }
}
window.addEventListener('hashchange', route);
route();
poll(false);
