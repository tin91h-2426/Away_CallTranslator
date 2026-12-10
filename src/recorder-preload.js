// Cửa sổ "Ghi màn hình": chỉ cho trang gọi đúng các việc cần để ghi
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rec', {
  screens: () => ipcRenderer.invoke('rec:screens'), // [{ id, name, width, height, primary, thumb }]
  choose: (id) => ipcRenderer.invoke('rec:choose', id), // màn hình cho lần getDisplayMedia kế tiếp
  begin: (ext) => ipcRenderer.invoke('rec:begin', ext), // mở file mới -> đường dẫn
  chunk: (buf) => ipcRenderer.send('rec:chunk', buf),
  end: () => ipcRenderer.invoke('rec:end'), // đóng file -> { file, size }
  getDir: () => ipcRenderer.invoke('rec:getDir'),
  pickDir: () => ipcRenderer.invoke('rec:pickDir'),
  openDir: () => ipcRenderer.invoke('rec:openDir'),
  pin: (on) => ipcRenderer.invoke('rec:pin', on),
  state: (s) => ipcRenderer.send('rec:state', s), // báo cửa sổ chính: đang ghi / đã dừng
});
