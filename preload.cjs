const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  load: () => ipcRenderer.invoke('config:load'),
  save: config => ipcRenderer.invoke('config:save', config),
  openWhatsApp: () => ipcRenderer.invoke('whatsapp:open'),
  reloadWhatsApp: () => ipcRenderer.invoke('whatsapp:reload'),
  scanGroups: () => ipcRenderer.invoke('whatsapp:scan'),
  detectIdentity: () => ipcRenderer.invoke('whatsapp:identity'),
  testApi: config => ipcRenderer.invoke('ai:test', config),
  monitor: enabled => ipcRenderer.invoke('monitor:set', enabled),
  monitorStatus: () => ipcRenderer.invoke('monitor:status'),
  onMonitor: callback => ipcRenderer.on('monitor:status', (_event, message) => callback(message)),
  logPath: () => ipcRenderer.invoke('logs:path'),
  openLogs: () => ipcRenderer.invoke('logs:open')
});
