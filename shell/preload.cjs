const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('tyDesktop', {
  isDesktop: true,
  openMarkdownEditor: (file) => ipcRenderer.invoke('open-markdown-editor', file || ''),
  restartServer: () => ipcRenderer.invoke('restart-server'),
})