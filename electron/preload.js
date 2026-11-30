'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// Native folder dialog: returns the real Unicode path (Arabic names included), unlike a console-based picker.
contextBridge.exposeInMainWorld('papergridNative', {
  pickFolder: () => ipcRenderer.invoke('pg:pick-folder')
});
contextBridge.exposeInMainWorld('papergridUpdate', {
  getState: () => ipcRenderer.invoke('pg:update-state'),
  check: () => ipcRenderer.invoke('pg:update-check'),
  install: () => ipcRenderer.invoke('pg:update-install'),
  openDownload: () => ipcRenderer.invoke('pg:update-download'),
  onState: (cb) => { ipcRenderer.on('pg:update-state', (e, s) => cb(s)); }
});
