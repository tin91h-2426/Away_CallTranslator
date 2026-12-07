const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (data) => ipcRenderer.invoke('settings:save', data),
  platform: () => ipcRenderer.invoke('app:platform'),
  pin: (on) => ipcRenderer.invoke('window:pin', on),
  micPermission: () => ipcRenderer.invoke('mic:permission'),
  start: () => ipcRenderer.invoke('session:start'),
  stop: () => ipcRenderer.invoke('session:stop'),
  sendAudio: (buf) => ipcRenderer.send('audio:chunk', buf),
  mePrepare: () => ipcRenderer.invoke('me:prepare'),
  meVoice: (buf) => ipcRenderer.invoke('me:voice', buf),
  meText: (text) => ipcRenderer.invoke('me:text', text),
  hotkey: () => ipcRenderer.invoke('app:hotkey'),
  pickFolders: () => ipcRenderer.invoke('profile:pickFolders'),
  reloadProject: () => ipcRenderer.invoke('profile:reload'),
  projectStatus: () => ipcRenderer.invoke('profile:status'),
  updateGet: () => ipcRenderer.invoke('update:get'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  manual: (text) => ipcRenderer.invoke('conversation:manual', text),
  on: (channel, fn) => {
    const allowed = [
      'status',
      'error',
      'transcript:interim',
      'transcript:final',
      'translation:delta',
      'translation:done',
      'suggestions',
      'me:toggle',
      'me:recognizing',
      'me:recognized',
      'me:delta',
      'me:done',
      'me:empty',
      'knowledge:progress',
      'knowledge:status',
      'update:state',
    ];
    if (allowed.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
});
