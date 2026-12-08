const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', { pinPhrases: (on) => ipcRenderer.invoke('phrases:pin', on) });
