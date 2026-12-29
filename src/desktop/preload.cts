const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');
ipcRenderer.on('preview-changed', () => window.dispatchEvent(new Event('ziportal-preview-changed')));

// A newly recreated manager can finish loading before React subscribes.
let pendingPage: string | undefined;
let onPage: ((page: string) => void) | undefined;
ipcRenderer.on('page', (_event, page: string) => {
  if (onPage) onPage(page);
  else pendingPage = page;
});

contextBridge.exposeInMainWorld('ziportal', {
  invoke: (action: unknown, projectId?: string) => ipcRenderer.invoke('ziportal', action, projectId),
  fitPanel: (height: number) => ipcRenderer.send('ziportal:fit', height),
  listen: (fn: (page: string) => void) => {
    onPage = fn;
    if (pendingPage) {
      fn(pendingPage);
      pendingPage = undefined;
    }
    return () => {
      if (onPage === fn) onPage = undefined;
    };
  },
});
