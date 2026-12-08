'use strict';
const { app, BrowserWindow, ipcMain, dialog, nativeTheme, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store } = require('./utils/store');
const { Runner } = require('./utils/runner');
const { normalizeDelay } = require('./utils/typing');
const { LicenseClient } = require('./utils/license');
const { getDeviceId } = require('./utils/deviceId');

const LICENSE_CHECK_MS = 5 * 60 * 1000; // re-check the license every 5 minutes

nativeTheme.themeSource = 'dark';

// Windows groups taskbar buttons by this id. Without it the app is grouped under
// Electron and shows the Electron logo in the taskbar instead of ours.
const APP_ID = 'com.wixorderconsole.app';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
const APP_ICON = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

// Portable build: keep the saved data (accounts, recipients, Chrome profiles) next to the .exe.
if (process.env.PORTABLE_EXECUTABLE_DIR) {
  app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'WixOrderConsoleData'));
}

let win;
let store;
let runner;
let quitting = false;
let license;
let licensed = false; // nothing except the license:* commands works until this is true
let licenseTimer = null;
let expiryTimer = null;

const page = (name, query) => win && !win.isDestroyed() && win.loadFile(path.join(__dirname, 'renderer', name), query ? { query } : undefined);

function grant() {
  licensed = true;
  clearInterval(licenseTimer);
  licenseTimer = setInterval(checkLicense, LICENSE_CHECK_MS);
  armExpiry();
  page('index.html');
}

/** Stops the work and goes back to the login page (license revoked, expired, moved, logged out). */
function revoke(message = '') {
  const wasLicensed = licensed;
  licensed = false;
  clearInterval(licenseTimer);
  clearTimeout(expiryTimer);
  if (runner && runner.running) runner.stop(); // orders in progress finish, nothing new starts
  if (wasLicensed || message) page('login.html', message ? { msg: message } : undefined);
}

/** Logs out exactly when the license runs out, even between the 5-minute checks. */
function armExpiry() {
  clearTimeout(expiryTimer);
  const at = Date.parse(license.info().expiresAt || '');
  if (!Number.isFinite(at)) return;
  const ms = Math.min(Math.max(at - Date.now(), 0) + 1000, 2 ** 31 - 1);
  expiryTimer = setTimeout(checkLicense, ms);
}

async function checkLicense() {
  const res = await license.validate();
  if (res.ok) { armExpiry(); if (win && !win.isDestroyed()) win.webContents.send('license:update', license.info()); return; }
  if (res.needsLogin || !licensed) revoke(res.message || 'Please log in again.');
  // network trouble past the grace period while licensed: also stop
  else revoke(res.message);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1340,
    height: 880,
    minWidth: 1120,
    minHeight: 700,
    backgroundColor: '#0b0e14',
    title: 'Wix Order Console',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  page('login.html'); // the console opens only after the license is confirmed

  // Closing the app: let running orders finish, then close every Chrome window we opened.
  win.on('close', async (e) => {
    if (quitting) return;
    e.preventDefault();
    if (runner.workers.size) {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['Keep running', 'Finish current orders and quit'],
        defaultId: 0,
        cancelId: 0,
        message: 'Orders are still being created.',
        detail: 'The app will finish the order in progress, close all Chrome windows and quit. Progress is saved, so Resume continues with the next recipient.',
      });
      if (choice === 0) return;
      runner.stop();
      await runner.whenIdle();
    }
    quitting = true;
    await runner.shutdown();
    app.quit();
  });
}

// Every command answers { ok, data } or { ok: false, error } so the UI can show the message.
const handle = (channel, fn) =>
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      if (!licensed && !channel.startsWith('license:')) throw new Error('Please log in with your license first.');
      return { ok: true, data: await fn(...args) };
    }
    catch (err) { return { ok: false, error: err.message }; }
  });

async function pickTextFile() {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Text files', extensions: ['txt', 'csv'] }],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return fs.readFileSync(res.filePaths[0], 'utf8');
}

function boot() {
  const dir = app.getPath('userData');
  const protect = safeStorage.isEncryptionAvailable()
    ? { encrypt: (t) => `enc:${safeStorage.encryptString(t).toString('base64')}`, decrypt: (t) => (String(t).startsWith('enc:') ? safeStorage.decryptString(Buffer.from(String(t).slice(4), 'base64')) : String(t).replace(/^plain:/, '')) }
    : undefined;
  license = new LicenseClient({ file: path.join(dir, 'license.json'), deviceId: getDeviceId(dir), protect });
  store = new Store(path.join(dir, 'state.json'));
  runner = new Runner({ store, profilesDir: path.join(dir, 'chrome-profiles') });

  const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };
  runner.on('update', (snap) => send('runner:update', snap));
  // Log lines are sent in batches (several windows log many lines per order); one IPC
  // message every 200 ms instead of one per line keeps the app window responsive.
  let logBatch = [];
  let logTimer = null;
  runner.on('log', (entry) => {
    logBatch.push(entry);
    if (logTimer) return;
    logTimer = setTimeout(() => { logTimer = null; const out = logBatch; logBatch = []; send('runner:log', out); }, 200);
  });

  // ---------- license ----------
  handle('license:info', () => ({ ...license.info(), licensed }));
  handle('license:check', async () => {
    const res = await license.validate();
    if (res.ok) grant();
    return res;
  });
  handle('license:activate', async (username, key) => {
    const info = await license.activate(username, key);
    grant();
    return info;
  });
  handle('license:logout', () => {
    if (runner.running) throw new Error('Stop the automation before logging out.');
    license.logout();
    revoke();
    return true;
  });

  handle('app:state', () => ({ item: store.data.item, settings: store.data.settings, snapshot: runner.snapshot() }));
  handle('item:save', (item) => { store.data.item = { ...store.data.item, ...item }; store.save(); });
  handle('settings:save', (settings) => {
    const next = { ...store.data.settings, ...settings };
    next.typingDelay = normalizeDelay(next.typingDelay);
    const parallel = String(next.parallel).trim() === '' ? 0 : Math.floor(Number(next.parallel));
    next.parallel = Number.isFinite(parallel) ? Math.min(20, Math.max(0, parallel)) : 0;
    next.blockImages = !!next.blockImages;
    store.data.settings = next;
    store.save();
  });

  handle('accounts:add', (text) => runner.addAccounts(text));
  handle('accounts:import', async () => {
    const text = await pickTextFile();
    return text === null ? { canceled: true } : runner.addAccounts(text);
  });
  handle('accounts:remove', (id) => runner.removeAccount(id));

  handle('chrome:openFill', (id) => runner.openAndFill(id));
  handle('chrome:openFillAll', () => runner.openAndFillAll());

  // one recipient list shared by every account / Chrome window
  handle('recipients:add', (text) => runner.addRecipients(text));
  handle('recipients:import', async () => {
    const text = await pickTextFile();
    return text === null ? { canceled: true } : runner.addRecipients(text);
  });
  handle('recipients:list', (opts) => runner.listRecipients(opts));
  handle('recipients:clear', (mode) => runner.clearRecipients(mode));
  handle('recipients:retryFailed', () => runner.retryFailed());
  handle('recipients:uncreate', (ids) => runner.uncreate(ids));

  handle('job:start', () => runner.start());
  handle('job:stop', () => runner.stop());
  handle('job:restart', () => runner.restart());

  createWindow();
  setInterval(() => runner.refreshWindows().catch(() => {}), 5000);
}

// Only one copy at a time: two copies would fight over the same Chrome windows and ports.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(boot);
}

app.on('window-all-closed', () => app.quit());
