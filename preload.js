'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  getState: call('app:state'),
  saveItem: call('item:save'),
  saveSettings: call('settings:save'),
  addAccounts: call('accounts:add'),
  importAccounts: call('accounts:import'),
  removeAccount: call('accounts:remove'),
  openFill: call('chrome:openFill'),
  openFillAll: call('chrome:openFillAll'),
  addRecipients: call('recipients:add'),
  importRecipients: call('recipients:import'),
  listRecipients: call('recipients:list'),
  clearRecipients: call('recipients:clear'),
  retryFailed: call('recipients:retryFailed'),
  uncreate: call('recipients:uncreate'),
  start: call('job:start'),
  stop: call('job:stop'),
  restart: call('job:restart'),
  license: {
    info: call('license:info'),
    check: call('license:check'),
    activate: call('license:activate'),
    logout: call('license:logout'),
    onUpdate: (cb) => ipcRenderer.on('license:update', (_e, info) => cb(info)),
  },
  onUpdate: (cb) => ipcRenderer.on('runner:update', (_e, snap) => cb(snap)),
  onLog: (cb) => ipcRenderer.on('runner:log', (_e, entries) => cb(entries)),
});
