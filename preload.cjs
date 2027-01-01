const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  load: () => ipcRenderer.invoke('config:load'),
  save: config => ipcRenderer.invoke('config:save', config),
  openWhatsApp: () => ipcRenderer.invoke('whatsapp:open'),
  reloadWhatsApp: () => ipcRenderer.invoke('whatsapp:reload'),
  restartWhatsApp: () => ipcRenderer.invoke('whatsapp:restart'),
  resetWhatsAppSession: () => ipcRenderer.invoke('whatsapp:reset'),
  waStatus: () => ipcRenderer.invoke('whatsapp:status'),
  onWaStatus: callback => ipcRenderer.on('wa:status', (_event, status) => callback(status)),
  scanGroups: () => ipcRenderer.invoke('whatsapp:scan'),
  detectIdentity: () => ipcRenderer.invoke('whatsapp:identity'),
  testApi: config => ipcRenderer.invoke('ai:test', config),
  monitor: enabled => ipcRenderer.invoke('monitor:set', enabled),
  monitorStatus: () => ipcRenderer.invoke('monitor:status'),
  queueStatus: () => ipcRenderer.invoke('queue:status'),
  onMonitor: callback => ipcRenderer.on('monitor:status', (_event, message) => callback(message)),
  loadInstructions: () => ipcRenderer.invoke('instructions:load'),
  saveInstructions: value => ipcRenderer.invoke('instructions:save', value),
  resetInstructions: () => ipcRenderer.invoke('instructions:reset'),
  listDrafts: () => ipcRenderer.invoke('drafts:list'),
  exportDrafts: () => ipcRenderer.invoke('drafts:export'),
  openDraftExports: () => ipcRenderer.invoke('drafts:open'),
  logPath: () => ipcRenderer.invoke('logs:path'),
  openLogs: () => ipcRenderer.invoke('logs:open')
});
