const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('connectxHelper', {
  connect: (serverUrl, code) => ipcRenderer.invoke('connect', serverUrl, code),
  disconnect: () => ipcRenderer.invoke('disconnect'),
  stop: () => ipcRenderer.invoke('stop'),
  onStatus: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('helper-status', handler);
    return () => ipcRenderer.removeListener('helper-status', handler);
  },
});
