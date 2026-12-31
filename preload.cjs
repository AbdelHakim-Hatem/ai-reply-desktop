const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  load: () => ipcRenderer.invoke('config:load'),
  save: config => ipcRenderer.invoke('config:save', config),
  openWhatsApp: () => ipcRenderer.invoke('whatsapp:open'),
  scanGroups: () => ipcRenderer.invoke('whatsapp:scan'),
  makeDraft: payload => ipcRenderer.invoke('ai:draft', payload),
  writeReply: payload => ipcRenderer.invoke('whatsapp:write', payload),
  monitor: enabled => ipcRenderer.invoke('monitor:set', enabled),
  onMonitor: callback => ipcRenderer.on('monitor:status', (_event, message) => callback(message))
});
