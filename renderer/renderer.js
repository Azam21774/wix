'use strict';
const $ = (id) => document.getElementById(id);

const STATUS_LABEL = {
  idle: 'Not opened', opening: 'Opening Chrome', login: 'Waiting for login', ready: 'Logged in',
  connecting: 'Connecting', running: 'Running', paused: 'Stopped', done: 'Done',
  attention: 'Needs attention', error: 'Error', closed: 'Chrome closed',
};
const RECIPIENT_LABEL = { pending: 'Pending', created: 'Created', failed: 'Failed', working: 'Creating' };
const ROW_LIMIT = 400;

let snap = null;
let selectedId = null;
let filter = 'all';
let query = '';
let recipients = [];
let loadedFor = { id: null, rev: -1 };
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

const selected = () => (snap ? snap.accounts.find((a) => a.id === selectedId) : null);

// ---------- render: header + stats ----------
function renderTop(s) {
  const st = s.stats;
  $('st-recipients').textContent = st.recipients;
  $('st-created').textContent = st.created;
  $('st-pending').textContent = st.pending;
  $('st-active').textContent = `${st.active}/${st.accounts}`;
  const done = st.created + st.failed;
  const pct = st.recipients ? Math.round((done / st.recipients) * 100) : 0;
  $('st-percent').textContent = `${pct}%`;
  $('st-bar').style.width = `${pct}%`;
  $('st-failed').hidden = !st.failed;
  $('st-failed').textContent = `${plural(st.failed, 'order')} failed`;

  const state = s.stopping ? 'stopping' : s.running ? 'running' : s.canResume ? 'stopped' : 'idle';
  $('state').dataset.state = state;
  $('state-text').textContent = { stopping: 'Stopping', running: 'Running', stopped: 'Stopped', idle: 'Idle' }[state];

  $('btn-start').disabled = !s.canStart || s.canResume || s.stopping;
  $('btn-resume').disabled = !s.canResume || s.stopping;
  $('btn-stop').disabled = !s.running || s.stopping;
  $('btn-stop').textContent = s.stopping ? 'Stopping' : 'Stop';
  $('btn-restart').disabled = s.running || !s.hasProgress;
  $('btn-open-all').disabled = !s.accounts.length;
}

// ---------- render: accounts ----------
function renderAccounts(s) {
  const list = $('account-list');
  list.replaceChildren();
  for (const a of s.accounts) {
    const busy = ['opening', 'connecting', 'running'].includes(a.status);
    const pct = a.total ? Math.round(((a.created + a.failed) / a.total) * 100) : 0;

    const open = h('button', { className: 'btn btn-sm', type: 'button', textContent: 'Open and fill', disabled: busy });
    open.addEventListener('click', async (e) => {
      e.stopPropagation();
      selectedId = a.id;
      toast(`Opening Chrome for ${a.email}...`);
      const ok = await run(window.api.openFill, a.id);
      if (ok) toast('Chrome is open. Finish logging in there, then start.');
    });
    const remove = h('button', { className: 'x', type: 'button', textContent: '\u00d7', title: 'Remove account', disabled: busy });
    remove.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (confirm(`Remove ${a.email} and its ${plural(a.total, 'recipient')}?`)) await run(window.api.removeAccount, a.id);
    });

    const count = h('span', { className: 'acct-count' }, `${a.created} of ${a.total} created`);
    if (a.failed) count.append(' \u00b7 ', h('span', { className: 'bad', textContent: `${a.failed} failed` }));

    const bar = h('div', { className: 'meter' }, h('i'));
    bar.firstChild.style.width = `${pct}%`;

    const card = h('div', { className: `acct${a.id === selectedId ? ' sel' : ''}` },
      h('div', { className: 'acct-top' }, h('span', { className: 'acct-mail', textContent: a.email, title: a.email }), open, remove),
      h('div', { className: 'acct-mid' }, h('span', { className: 'pill', textContent: STATUS_LABEL[a.status] || a.status }), count),
      bar,
    );
    if (a.message) card.append(h('p', { className: 'acct-msg', textContent: a.message }));
    card.addEventListener('click', () => selectAccount(a.id));
    list.append(card);
  }
  $('accounts-empty').hidden = s.accounts.length > 0;
}

// ---------- render: recipients ----------
async function loadRecipients(force = false) {
  const acc = selected();
  if (!acc) { recipients = []; loadedFor = { id: null, rev: -1 }; renderRecipients(); return; }
  if (!force && loadedFor.id === acc.id && loadedFor.rev === acc.rev) { markCurrent(); return; }
  const data = await run(window.api.listRecipients, acc.id);
  if (!data) return;
  recipients = data.recipients;
  loadedFor = { id: acc.id, rev: acc.rev };
  renderRecipients();
}

function markCurrent() {
  // The recipient being worked on right now is not part of rev changes, so refresh the highlight only.
  renderRecipients();
}

function renderRecipients() {
  const acc = selected();
  const list = $('recipient-list');
  list.replaceChildren();
  $('recipients-owner').textContent = acc ? acc.email : '';
  for (const b of $('filters').children) b.classList.toggle('on', b.dataset.filter === filter);

  const noAcc = !acc;
  for (const id of ['btn-import-recipients', 'btn-add-recipients']) $(id).disabled = noAcc;
  $('btn-retry').disabled = noAcc || !acc.failed;
  $('btn-clear-created').disabled = noAcc || !acc.created;
  $('btn-clear-all').disabled = noAcc || !acc.total;

  const empty = $('recipients-empty');
  if (noAcc) {
    empty.replaceChildren('Select an account to see its recipients.');
    empty.hidden = false;
    return;
  }

  const q = query.trim().toLowerCase();
  const shown = recipients.filter((r) => (filter === 'all' || r.status === filter)
    && (!q || `${r.firstName} ${r.lastName} ${r.email}`.toLowerCase().includes(q)));

  for (const r of shown.slice(0, ROW_LIMIT)) {
    const status = r.id === acc.current ? 'working' : r.status;
    list.append(h('div', { className: 'row', title: r.error || '' },
      h('span', { className: 'nm', textContent: `${r.firstName} ${r.lastName}` }),
      h('span', { className: 'em', textContent: r.email }),
      h('span', { className: 'pill', textContent: RECIPIENT_LABEL[status], dataset: { s: status } }),
    ));
  }
  if (shown.length > ROW_LIMIT) list.append(h('div', { className: 'more', textContent: `Showing the first ${ROW_LIMIT} of ${shown.length}. Use search to narrow down.` }));

  empty.hidden = shown.length > 0;
  if (!shown.length) {
    empty.replaceChildren();
    empty.append(recipients.length
      ? 'No recipients match this filter.'
      : 'No recipients for this account yet.', h('br'), recipients.length ? '' : 'Use "+ Add" or Import.');
  }
}

function selectAccount(id) {
  selectedId = id;
  renderAccounts(snap);
  loadRecipients(true);
}

function render(s) {
  snap = s;
  if (!selectedId || !s.accounts.some((a) => a.id === selectedId)) selectedId = s.accounts[0] ? s.accounts[0].id : null;
  renderTop(s);
  renderAccounts(s);
  loadRecipients();
}

// ---------- log ----------
function addLog({ time, email, msg }) {
  const log = $('log');
  const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
  const stamp = new Date(time).toLocaleTimeString([], { hour12: false });
  const bad = /fail|error|could not/i.test(msg);
  log.append(
    h('span', { className: 't', textContent: `${stamp}  ` }),
    h('span', { className: 'a', textContent: `${email}  ` }),
    h('span', { className: bad ? 'bad' : '', textContent: `${msg}\n` }),
  );
  while (log.childNodes.length > 1500) log.firstChild.remove();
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

// ---------- init ----------
async function init() {
  const state = await run(window.api.getState);
  if (!state) return;
  $('item-name').value = state.item.name || '';
  $('item-price').value = state.item.price || '';
  $('item-info').value = state.item.info || '';
  $('chrome-path').value = state.settings.chromePath || '';
  $('close-done').checked = state.settings.closeWhenDone !== false;
  render(state.snapshot);

  window.api.onUpdate(render);
  window.api.onLog(addLog);

  const saveItem = () => debounce('item', () => window.api.saveItem({
    name: $('item-name').value, price: $('item-price').value, info: $('item-info').value,
  }));
  ['item-name', 'item-price', 'item-info'].forEach((id) => $(id).addEventListener('input', saveItem));
  $('chrome-path').addEventListener('input', () => debounce('chrome', () => window.api.saveSettings({ chromePath: $('chrome-path').value.trim() })));
  $('close-done').addEventListener('change', () => window.api.saveSettings({ closeWhenDone: $('close-done').checked }));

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
    renderRecipients();
  });
  $('search').addEventListener('input', (e) => { query = e.target.value; renderRecipients(); });

  // accounts
  $('btn-add-accounts').addEventListener('click', () => askText('dlg-accounts', 'accounts-text', 'accounts-confirm',
    async (text) => summary(await run(window.api.addAccounts, text), 'account')));
  $('btn-import-accounts').addEventListener('click', async () => summary(await run(window.api.importAccounts), 'account'));
  $('btn-open-all').addEventListener('click', async () => {
    toast('Opening Chrome windows and filling the logins...');
    const ok = await run(window.api.openFillAll);
    if (ok) toast('Chrome windows are open. Finish logging in to each one, then start.');
  });

  // recipients (always for the selected account)
  $('btn-add-recipients').addEventListener('click', () => {
    const acc = selected();
    if (!acc) return;
    $('recipients-dlg-note').textContent = `For ${acc.email}. One recipient per line as firstname,lastname,email.`;
    askText('dlg-recipients', 'recipients-text', 'recipients-confirm',
      async (text) => summary(await run(window.api.addRecipients, acc.id, text), 'recipient'));
  });
  $('btn-import-recipients').addEventListener('click', async () => {
    const acc = selected();
    if (acc) summary(await run(window.api.importRecipients, acc.id), 'recipient');
  });
  $('btn-retry').addEventListener('click', () => { const a = selected(); if (a) run(window.api.retryFailed, a.id); });
  $('btn-clear-created').addEventListener('click', () => { const a = selected(); if (a) run(window.api.clearRecipients, a.id, 'created'); });
  $('btn-clear-all').addEventListener('click', () => {
    const a = selected();
    if (a && confirm(`Remove all ${plural(a.total, 'recipient')} from ${a.email}?`)) run(window.api.clearRecipients, a.id, 'all');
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

init();
