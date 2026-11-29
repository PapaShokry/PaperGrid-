'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('papergridUpdate', {
  getState: () => ipcRenderer.invoke('pg:update-state'),
  check: () => ipcRenderer.invoke('pg:update-check'),
  install: () => ipcRenderer.invoke('pg:update-install'),
  openDownload: () => ipcRenderer.invoke('pg:update-download'),
  onState: (cb) => { ipcRenderer.on('pg:update-state', (e, s) => cb(s)); }
});
