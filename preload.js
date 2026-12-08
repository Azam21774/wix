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
  start: call('job:start'),
  stop: call('job:stop'),
  restart: call('job:restart'),
  onUpdate: (cb) => ipcRenderer.on('runner:update', (_e, snap) => cb(snap)),
  onLog: (cb) => ipcRenderer.on('runner:log', (_e, entry) => cb(entry)),
});
