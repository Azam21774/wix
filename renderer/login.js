'use strict';
const $ = (id) => document.getElementById(id);
const lic = window.api.license;

function showMessage(text, kind = 'bad') {
  const m = $('msg');
  m.hidden = !text;
  m.textContent = text || '';
  m.className = `login-msg ${kind}`;
}

function showForm(message = '', { retry = false } = {}) {
  $('checking').hidden = true;
  $('form').hidden = false;
  $('retry').hidden = !retry;
  showMessage(message);
  ($('username').value ? $('key') : $('username')).focus();
}

function busy(on) {
  $('submit').disabled = on;
  $('retry').disabled = on;
  $('username').disabled = on;
  $('key').disabled = on;
  $('submit').textContent = on ? 'Checking...' : 'Log in';
}

// Keys are typed or pasted in any case and with or without dashes: XXXXX-XXXXX-XXXXX-XXXXX
$('key').addEventListener('input', (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  e.target.value = raw.match(/.{1,5}/g)?.join('-') ?? '';
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('username').value.trim();
  const key = $('key').value.trim();
  if (!username || !key) return showMessage('Enter your username and license key.');
  busy(true);
  showMessage('');
  const res = await lic.activate(username, key);
  // on success the main process opens the console; this page goes away
  if (!res.ok) { busy(false); showMessage(res.error); $('key').focus(); }
});

async function check() {
  $('form').hidden = true;
  $('checking').hidden = false;
  const res = await lic.check();
  if (!res.ok) return showForm(res.error || 'Something went wrong. Try again.', { retry: true });
  const r = res.data;
  if (!r.ok) showForm(r.message, { retry: !!r.network });
}
$('retry').addEventListener('click', check);

(async () => {
  const given = new URLSearchParams(location.search).get('msg') || '';
  const res = await lic.info();
  const info = res.ok ? res.data : {};
  $('username').value = info.username || '';
  if (info.deviceId) $('device').textContent = `This PC: ${info.deviceId.slice(4, 12)}`;
  if (info.loggedIn && !given) check(); // saved login: check it and go straight in
  else showForm(given, { retry: !!info.loggedIn });
})();
