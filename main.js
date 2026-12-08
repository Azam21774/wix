'use strict';
const { app, BrowserWindow, ipcMain, dialog, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store } = require('./utils/store');
const { Runner } = require('./utils/runner');

nativeTheme.themeSource = 'dark';

let win;
let store;
let runner;
let quitting = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1340,
    height: 880,
    minWidth: 1120,
    minHeight: 700,
    backgroundColor: '#0b0e14',
    title: 'Wix Order Console',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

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
    try { return { ok: true, data: await fn(...args) }; }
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

app.whenReady().then(() => {
  const dir = app.getPath('userData');
  store = new Store(path.join(dir, 'state.json'));
  runner = new Runner({ store, profilesDir: path.join(dir, 'chrome-profiles') });

  const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };
  runner.on('update', (snap) => send('runner:update', snap));
  runner.on('log', (entry) => send('runner:log', entry));

  handle('app:state', () => ({ item: store.data.item, settings: store.data.settings, snapshot: runner.snapshot() }));
  handle('item:save', (item) => { store.data.item = { ...store.data.item, ...item }; store.save(); });
  handle('settings:save', (settings) => { store.data.settings = { ...store.data.settings, ...settings }; store.save(); });

  handle('accounts:add', (text) => runner.addAccounts(text));
  handle('accounts:import', async () => {
    const text = await pickTextFile();
    return text === null ? { canceled: true } : runner.addAccounts(text);
  });
  handle('accounts:remove', (id) => runner.removeAccount(id));

  handle('chrome:openFill', (id) => runner.openAndFill(id));
  handle('chrome:openFillAll', () => runner.openAndFillAll());

  handle('recipients:add', (id, text) => runner.addRecipients(id, text));
  handle('recipients:import', async (id) => {
    const text = await pickTextFile();
    return text === null ? { canceled: true } : runner.addRecipients(id, text);
  });
  handle('recipients:list', (id) => runner.listRecipients(id));
  handle('recipients:clear', (id, mode) => runner.clearRecipients(id, mode));
  handle('recipients:retryFailed', (id) => runner.retryFailed(id));

  handle('job:start', () => runner.start());
  handle('job:stop', () => runner.stop());
  handle('job:restart', () => runner.restart());

  createWindow();
  setInterval(() => runner.refreshWindows().catch(() => {}), 4000);
});

app.on('window-all-closed', () => app.quit());
