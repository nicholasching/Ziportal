const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
contextBridge.exposeInMainWorld('ziportal', {
  invoke: (action: unknown, projectId?: string) => ipcRenderer.invoke('ziportal', action, projectId),
  fitPanel: (height: number) => ipcRenderer.send('ziportal:fit', height),
  listen: (fn: (page: string) => void) => {
    const listener = (_: unknown, page: string) => fn(page);
    ipcRenderer.on('page', listener);
    return () => ipcRenderer.removeListener('page', listener);
  },
});
