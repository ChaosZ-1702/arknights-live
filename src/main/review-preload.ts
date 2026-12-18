import { contextBridge, ipcRenderer } from 'electron';

const assetsBase: string = (() => {
  try {
    const v = ipcRenderer.sendSync('app:assets-base');
    return typeof v === 'string' && v ? v : '../assets';
  } catch {
    return '../assets';
  }
})();

contextBridge.exposeInMainWorld('reviewApi', {
  assetsBase,
  ready: () => ipcRenderer.invoke('review:ready'),
  listRecords: () => ipcRenderer.invoke('records:list'),
  analyze: (file: string) => ipcRenderer.invoke('review:analyze', file),
  terrainMap: (levelId: string, stage: string) => ipcRenderer.invoke('maps:get', levelId, stage),
  routeData: () => ipcRenderer.invoke('maps:routes'),
  loadDraft: (recordName: string) => ipcRenderer.invoke('review:draft:load', recordName),
  saveDraft: (recordName: string, draft: unknown) => ipcRenderer.invoke('review:draft:save', recordName, draft),
  exportGuide: (payload: unknown) => ipcRenderer.invoke('review:export', payload),
  pickExportDir: () => ipcRenderer.invoke('review:pick-dir'),
  openFolder: (dir: string) => ipcRenderer.invoke('review:open-folder', dir),
  videoMeta: (videoFile: string | null) => ipcRenderer.invoke('review:video-meta', videoFile),
  videoFrame: (videoFile: string, absMs: number, fallbackT0?: number) =>
    ipcRenderer.invoke('review:video-frame', videoFile, absMs, fallbackT0),
  pickImage: () => ipcRenderer.invoke('review:pick-image'),
  imageFileUrl: (filePath: string) => ipcRenderer.invoke('review:image-url', filePath),
  savePastedImage: (payload: { recordName?: string; slotId?: string; dataUrl?: string }) =>
    ipcRenderer.invoke('review:save-pasted-image', payload),
  historyStats: (file?: string) => ipcRenderer.invoke('review:history-stats', file),
  sklandStatus: () => ipcRenderer.invoke('review:skland:status'),
  sklandSaveAuth: (cred: string, uid?: string) => ipcRenderer.invoke('review:skland:save-auth', cred, uid),
  sklandClearAuth: () => ipcRenderer.invoke('review:skland:clear-auth'),
  sklandFetch: (seasonId?: string) => ipcRenderer.invoke('review:skland:fetch', seasonId),
  onOpenFile: (cb: (file: string) => void) => {
    ipcRenderer.on('review:open-file', (_e, file: string) => cb(file));
  },
});
