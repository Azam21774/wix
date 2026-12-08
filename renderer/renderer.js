'use strict';
// If an element is missing (for example an old index.html next to a new script) this returns a
// harmless stand-in and warns, instead of crashing and leaving every button dead.
const $ = (id) => {
  const el = document.getElementById(id);
  if (el) return el;
  console.warn(`Wix Order Console: element #${id} is missing. renderer files are from different versions.`);
  return document.createElement('div');
};

const STATUS_LABEL = {
  idle: 'Not opened', queued: 'Queued', opening: 'Opening Chrome', login: 'Waiting for login', ready: 'Logged in',
  connecting: 'Connecting', running: 'Running', paused: 'Stopped', done: 'Done',
  attention: 'Needs attention', error: 'Error', closed: 'Chrome closed',
};
const RECIPIENT_LABEL = { pending: 'Pending', created: 'Created', failed: 'Failed', working: 'Creating' };
const ROW_LIMIT = 400;

let snap = null;
let filter = 'all';
let query = '';
let toastTimer = null;
let saveTimers = {};

// ---------- helpers ----------
function h(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  const { dataset, ...rest } = props; // dataset is read-only, so it is copied key by key
  Object.assign(n, rest);
  if (dataset) Object.assign(n.dataset, dataset);
  for (const k of kids) if (k != null) n.append(k);
  return n;
}

function toast(text, bad = false) {
  const t = $('toast');
  clearTimeout(toastTimer);
  if (!text) { t.hidden = true; return; }
  t.textContent = text;
  t.className = `toast${bad ? ' bad' : ''}`;
  t.hidden = false;
  toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 9000 : 4500);
}

async function run(fn, ...args) {
  const res = await fn(...args);
  if (!res.ok) { toast(res.error, true); return null; }
  return res.data === undefined ? true : res.data;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function summary(r, noun) {
  if (!r || r.canceled) return;
  const parts = [`Added ${plural(r.added, noun)}`];
  if (r.updated) parts.push(`${r.updated} updated`);
  if (r.duplicates) parts.push(`${plural(r.duplicates, 'duplicate')} skipped`);
  if (r.invalid) parts.push(`${plural(r.invalid, 'invalid line')} skipped`);
  toast(`${parts.join('. ')}.`, !r.added && !r.updated && (r.invalid > 0));
}

// ---------- render: header + stats ----------
function renderTop(s) {
  const st = s.stats;
  $('st-recipients').textContent = st.recipients;
  $('st-created').textContent = st.created;
  $('st-pending').textContent = st.pending + st.working;
  $('st-active').textContent = `${st.loggedIn}/${st.accounts}`;
  $('st-running').textContent = s.running ? `${st.active} creating orders now` : '';
  const done = st.created + st.failed;
  const pct = st.recipients ? Math.round((done / st.recipients) * 100) : 0;
  $('st-percent').textContent = `${pct}%`;
  $('st-bar').style.width = `${pct}%`;
  $('st-failed').hidden = !st.failed;
  $('st-failed').textContent = `${plural(st.failed, 'order')} failed`;

  const state = s.stopping ? 'stopping' : s.running ? 'running' : s.canResume ? 'stopped' : 'idle';
  $('state').dataset.state = state;
  $('state-text').textContent = { stopping: 'Stopping', running: 'Running', stopped: 'Stopped', idle: 'Idle' }[state];

  // Say plainly why nothing can start, instead of only greying the buttons out.
  let hint = '';
  if (!s.running) {
    if (!st.accounts) hint = 'Add an account to begin.';
    else if (!st.recipients) hint = 'Add recipients (+ Add in Recipients) to enable Start.';
    else if (!st.pending) hint = st.failed ? 'All done. Use "Retry failed" or add recipients.' : 'All recipients are done. Add more to start again.';
    else if (!st.loggedIn) hint = 'Log in to at least one Chrome window (Open and fill).';
  }
  $('hint').textContent = hint;
  $('btn-start').disabled = !s.canStart || s.canResume || s.stopping;
  $('btn-start').title = hint;
  $('btn-resume').disabled = !s.canResume || s.stopping;
  $('btn-stop').disabled = !s.running || s.stopping;
  $('btn-stop').textContent = s.stopping ? 'Stopping' : 'Stop';
  $('btn-restart').disabled = s.running || !s.hasProgress;
  $('btn-open-all').disabled = !s.accounts.length;
  $('btn-retry').disabled = !st.failed;
  $('btn-clear-created').disabled = !st.created;
  $('btn-clear-all').disabled = !st.recipients || s.running;
}

// ---------- render: accounts ----------
let lastAccountsJson = '';
function renderAccounts(s) {
  const json = JSON.stringify(s.accounts);
  if (json === lastAccountsJson) return; // nothing changed: skip the redraw
  lastAccountsJson = json;
  const list = $('account-list');
  const frag = document.createDocumentFragment();
  s.accounts.forEach((a, i) => {
    const busy = ['queued', 'opening', 'connecting', 'running'].includes(a.status);

    const open = h('button', { className: 'btn btn-sm', type: 'button', textContent: 'Open and fill', disabled: busy });
    open.addEventListener('click', async () => {
      toast(`Opening Chrome for ${a.email}...`);
      const ok = await run(window.api.openFill, a.id);
      if (ok) toast('Chrome is open. Finish logging in there, then start.');
    });
    const remove = h('button', { className: 'x', type: 'button', textContent: '\u00d7', title: 'Remove account', disabled: busy });
    remove.addEventListener('click', async () => {
      if (confirm(`Remove ${a.email}? Recipients stay in the shared list.`)) await run(window.api.removeAccount, a.id);
    });

    const count = h('span', { className: 'acct-count' }, `${a.created} created`);
    if (a.failed) count.append(' \u00b7 ', h('span', { className: 'bad', textContent: `${a.failed} failed` }));

    const card = h('div', { className: 'acct' },
      h('div', { className: 'acct-top' }, h('span', { className: 'acct-mail', textContent: `Chrome ${i + 1} \u00b7 ${a.email}`, title: a.email }), open, remove),
      h('div', { className: 'acct-mid' }, h('span', { className: 'pill', textContent: STATUS_LABEL[a.status] || a.status, dataset: { s: a.status } }), count),
    );
    if (a.message) card.append(h('p', { className: 'acct-msg', textContent: a.message }));
    frag.append(card);
  });
  list.replaceChildren(frag);
  $('accounts-empty').hidden = s.accounts.length > 0;
}

// ---------- render: recipients (one shared list) ----------
let loadedKey = '';
let loading = false;
let reloadAgain = false;
async function loadRecipients(force = false) {
  const key = `${snap ? snap.rev : -1}|${filter}|${query}`;
  if (!force && key === loadedKey) return;
  if (loading) { reloadAgain = true; return; } // one request at a time
  loading = true;
  try {
    const data = await run(window.api.listRecipients, { filter, query, limit: ROW_LIMIT });
    if (data) { loadedKey = key; renderRecipients(data); }
  } finally {
    loading = false;
    if (reloadAgain) { reloadAgain = false; loadRecipients(); }
  }
}

function renderRecipients(data) {
  const list = $('recipient-list');
  for (const b of $('filters').children) b.classList.toggle('on', b.dataset.filter === filter);
  $('recipients-owner').textContent = `Shared by all accounts \u00b7 ${plural(data.total, 'recipient')}`;

  const frag = document.createDocumentFragment();
  for (const r of data.rows) {
    const past = r.orders ? `${plural(r.orders, 'order')} created so far, last by ${r.lastOrderBy || '?'}${r.lastOrderAt ? ` on ${new Date(r.lastOrderAt).toLocaleString()}` : ''}` : '';
    const act = h('span', { className: 'act' });
    if (r.status === 'created') {
      act.append(h('button', { className: 'btn btn-sm', type: 'button', textContent: 'Remove from Created', dataset: { uncreate: r.id }, title: 'Back to Pending so a new order can be created. The recipient and the existing Wix order are kept.' }));
    } else if (r.orders) {
      act.append(h('span', { className: 'hist', textContent: `${plural(r.orders, 'earlier order')}` }));
    }
    frag.append(h('div', { className: 'row', title: [r.error, past].filter(Boolean).join('\n') },
      h('span', { className: 'nm', textContent: `${r.firstName} ${r.lastName}` }),
      h('span', { className: 'em', textContent: r.email }),
      h('span', { className: 'by', textContent: r.by || '' }),
      h('span', { className: 'pill', textContent: RECIPIENT_LABEL[r.status] || r.status, dataset: { s: r.status } }),
      act,
    ));
  }
  if (data.matched > data.rows.length) frag.append(h('div', { className: 'more', textContent: `Showing the first ${data.rows.length} of ${data.matched}. Use search to narrow down.` }));
  list.replaceChildren(frag);

  const empty = $('recipients-empty');
  empty.hidden = data.rows.length > 0;
  if (!data.rows.length) {
    empty.replaceChildren();
    empty.append(data.total ? 'No recipients match this filter.' : 'No recipients yet.', h('br'), data.total ? '' : 'Use "+ Add" or Import. Every account takes from this one list.');
  }
}

function render(s) {
  snap = s;
  renderTop(s);
  renderAccounts(s);
  loadRecipients();
}

// ---------- log ----------
function addLog(entries) {
  const log = $('log');
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  const frag = document.createDocumentFragment();
  for (const { time, email, msg } of [].concat(entries)) {
    const stamp = new Date(time).toLocaleTimeString([], { hour12: false });
    const bad = /fail|error|could not/i.test(msg);
    frag.append(
      h('span', { className: 't', textContent: `${stamp}  ` }),
      h('span', { className: 'a', textContent: `${email}  ` }),
      h('span', { className: bad ? 'bad' : '', textContent: `${msg}\n` }),
    );
  }
  log.append(frag);
  let extra = log.childNodes.length - 1500;
  while (extra-- > 0) log.firstChild.remove();
  if (stick) log.scrollTop = log.scrollHeight;
}

// ---------- dialogs ----------
function askText(dialogId, textId, confirmId, onSubmit) {
  const dlg = $(dialogId);
  const area = $(textId);
  area.value = '';
  dlg.returnValue = '';
  dlg.showModal();
  area.focus();
  dlg.addEventListener('close', async function once() {
    dlg.removeEventListener('close', once);
    if (dlg.returnValue === 'ok' && area.value.trim()) await onSubmit(area.value);
  });
}

// ---------- settings ----------
function debounce(key, fn, ms = 350) {
  clearTimeout(saveTimers[key]);
  saveTimers[key] = setTimeout(fn, ms);
}

// ---------- license ----------
let lic = null;
function renderLicense() {
  const el = $('lic-text');
  if (!lic) { el.textContent = ''; return; }
  el.replaceChildren();
  el.append('Licensed to ', h('b', { textContent: lic.username || '?' }));
  const at = Date.parse(lic.expiresAt || '');
  if (Number.isFinite(at)) {
    const left = at - Date.now();
    const hrs = left / 3600000;
    const text = left <= 0 ? 'expired'
      : hrs < 1 ? `${Math.max(1, Math.round(left / 60000))} min left`
      : hrs < 48 ? `${Math.floor(hrs)} h left`
      : `until ${new Date(at).toLocaleDateString()}`;
    el.append(' \u00b7 ', h('span', { className: hrs < 24 ? 'soon' : '', textContent: text, title: `Expires ${new Date(at).toLocaleString()}` }));
  }
}

// ---------- init ----------
async function init() {
  const state = await run(window.api.getState);
  if (!state) return;
  $('item-name').value = state.item.name || '';
  $('item-price').value = state.item.price || '';
  $('item-info').value = state.item.info || '';
  $('chrome-path').value = state.settings.chromePath || '';
  $('typing-delay').value = state.settings.typingDelay ?? 30;
  $('parallel').value = state.settings.parallel ?? 0;
  $('close-done').checked = state.settings.closeWhenDone !== false;
  $('block-images').checked = !!state.settings.blockImages;
  render(state.snapshot);

  const li = await run(window.api.license.info);
  if (li) { lic = li; renderLicense(); }
  window.api.license.onUpdate((info) => { lic = info; renderLicense(); });
  setInterval(renderLicense, 60000);
  $('btn-logout').addEventListener('click', async () => {
    if (snap && snap.running) return toast('Stop the automation before logging out.', true);
    if (confirm('Log out? You will need your username and license key to log in again.')) await run(window.api.license.logout);
  });

  window.api.onUpdate(render);
  window.api.onLog(addLog);

  const saveItem = () => debounce('item', () => window.api.saveItem({
    name: $('item-name').value, price: $('item-price').value, info: $('item-info').value,
  }));
  ['item-name', 'item-price', 'item-info'].forEach((id) => $(id).addEventListener('input', saveItem));
  $('chrome-path').addEventListener('input', () => debounce('chrome', () => window.api.saveSettings({ chromePath: $('chrome-path').value.trim() })));
  const saveNumbers = () => debounce('numbers', () => window.api.saveSettings({
    typingDelay: $('typing-delay').value.trim(), parallel: $('parallel').value.trim(),
  }));
  $('typing-delay').addEventListener('input', saveNumbers);
  $('parallel').addEventListener('input', saveNumbers);
  $('close-done').addEventListener('change', () => window.api.saveSettings({ closeWhenDone: $('close-done').checked }));
  $('block-images').addEventListener('change', () => window.api.saveSettings({ blockImages: $('block-images').checked }));

  $('tabs').addEventListener('click', (e) => {
    const tab = e.target.dataset && e.target.dataset.tab;
    if (!tab) return;
    for (const b of $('tabs').children) b.classList.toggle('on', b === e.target);
    $('tab-item').hidden = tab !== 'item';
    $('tab-settings').hidden = tab !== 'settings';
  });

  $('filters').addEventListener('click', (e) => {
    if (!e.target.dataset || !e.target.dataset.filter) return;
    filter = e.target.dataset.filter;
    loadRecipients();
  });
  $('search').addEventListener('input', (e) => debounce('search', () => { query = e.target.value; loadRecipients(); }, 200));

  // accounts
  $('btn-add-accounts').addEventListener('click', () => askText('dlg-accounts', 'accounts-text', 'accounts-confirm',
    async (text) => summary(await run(window.api.addAccounts, text), 'account')));
  $('btn-import-accounts').addEventListener('click', async () => summary(await run(window.api.importAccounts), 'account'));
  $('btn-open-all').addEventListener('click', async () => {
    toast('Opening Chrome windows and filling the logins...');
    const ok = await run(window.api.openFillAll);
    if (ok) toast('Chrome windows are open. Finish logging in to each one, then start.');
  });

  // recipients: one list shared by every account
  $('btn-add-recipients').addEventListener('click', () => {
    askText('dlg-recipients', 'recipients-text', 'recipients-confirm',
      async (text) => summary(await run(window.api.addRecipients, text), 'recipient'));
  });
  $('btn-import-recipients').addEventListener('click', async () => summary(await run(window.api.importRecipients), 'recipient'));
  $('btn-retry').addEventListener('click', () => run(window.api.retryFailed));
  // "Remove from Created": back to Pending, nothing deleted. The list redraws straight away.
  const uncreate = async (ids) => {
    const res = await run(window.api.uncreate, ids);
    if (!res) return;
    toast(res.changed ? `${plural(res.changed, 'recipient')} moved back to Pending. Start or Resume creates new orders for them.` : 'Nothing to move.');
    loadRecipients(true);
  };
  $('btn-clear-created').addEventListener('click', () => {
    if (confirm(`Move all ${plural(snap.stats.created, 'created recipient')} back to Pending? They stay in the list and their existing Wix orders are not cancelled. Start or Resume will create a new order for each.`)) uncreate('all');
  });
  $('recipient-list').addEventListener('click', (e) => {
    const id = e.target.dataset && e.target.dataset.uncreate;
    if (id) { e.target.disabled = true; uncreate([id]); }
  });
  $('btn-clear-all').addEventListener('click', () => {
    if (confirm(`Remove all ${plural(snap.stats.recipients, 'recipient')} from the shared list?`)) run(window.api.clearRecipients, 'all');
  });

  // run controls
  const begin = async () => { const r = await run(window.api.start); if (r) toast(`Started ${plural(r.started, 'account')}.`); };
  $('btn-start').addEventListener('click', begin);
  $('btn-resume').addEventListener('click', begin);
  $('btn-stop').addEventListener('click', async () => {
    if (await run(window.api.stop)) toast('Finishing the current orders, then stopping.');
  });
  $('btn-restart').addEventListener('click', () => {
    if (confirm('Restart? Every recipient, including the ones already created, is marked pending again and will get a new order on the next start.')) run(window.api.restart);
  });
  $('btn-clear-log').addEventListener('click', () => $('log').replaceChildren());
}

init().catch((err) => {
  console.error(err);
  const t = document.getElementById('toast');
  if (t) { t.textContent = `The app could not start: ${err.message}. Reinstall all files from the latest version.`; t.className = 'toast bad'; t.hidden = false; }
});
