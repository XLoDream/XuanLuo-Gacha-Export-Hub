const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('versions', {
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
});

contextBridge.exposeInMainWorld('winCtl', {
  min: () => ipcRenderer.send('win:min'),
  max: () => ipcRenderer.send('win:max'),
  close: () => ipcRenderer.send('win:close'),
  theme: (light) => ipcRenderer.send('win:theme', !!light),
});

contextBridge.exposeInMainWorld('api', {
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (data) => ipcRenderer.invoke('store:save', data),
  removeAccount: (game, uid) => ipcRenderer.invoke('store:removeAccount', game, uid),
  loadSettingsSync: () => ipcRenderer.sendSync('settings:getSync'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  onConfigUpdated: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('config:updated', listener);
    return () => ipcRenderer.removeListener('config:updated', listener);
  },
  dataDir: () => ipcRenderer.invoke('app:dataDir'),
  appVersion: () => ipcRenderer.invoke('app:version'),
  checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  startUpdate: (idx) => ipcRenderer.invoke('update:start', idx),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  onUpdate: (cb) => {
    const listener = (e, p) => cb(p);
    ipcRenderer.on('update:event', listener);
    return () => ipcRenderer.removeListener('update:event', listener);
  },
  openDataDir: () => ipcRenderer.invoke('shell:openDataDir'),
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  getGameLogDir: (game) => ipcRenderer.invoke('gamelog:get', game),
  setGameLogDir: (game, dir) => ipcRenderer.invoke('gamelog:set', game, dir),
  resetGameLogDir: (game) => ipcRenderer.invoke('gamelog:reset', game),
  pickGameLogDir: (game) => ipcRenderer.invoke('gamelog:pick', game),
  openGameLogDir: (game) => ipcRenderer.invoke('gamelog:open', game),
  importUIGF: (game) => ipcRenderer.invoke('uigf:import', game),
  exportUIGF: (payload) => ipcRenderer.invoke('uigf:export', payload),
  exportExcel: (payload) => ipcRenderer.invoke('excel:export', payload),
  batchExport: (accounts) => ipcRenderer.invoke('data:batchExport', accounts),
  batchImport: () => ipcRenderer.invoke('data:batchImport'),
  batchLinkImport: () => ipcRenderer.invoke('data:batchLinkImport'),
  copyGenshinUrl: () => ipcRenderer.invoke('genshin:copyUrl'),
  openGenshinCacheDir: () => ipcRenderer.invoke('genshin:openCacheDir'),
  fetchGenshin: (knownLatest, link, uid, prefer) => ipcRenderer.invoke('genshin:fetch', knownLatest, link, uid, prefer),
  fetchHsr: (knownLatest, link, uid, prefer) => ipcRenderer.invoke('hsr:fetch', knownLatest, link, uid, prefer),
  copyHsrUrl: () => ipcRenderer.invoke('hsr:copyUrl'),
  openHsrCacheDir: () => ipcRenderer.invoke('hsr:openCacheDir'),
  fetchZzz: (knownLatest, link, uid, prefer) => ipcRenderer.invoke('zzz:fetch', knownLatest, link, uid, prefer),
  copyZzzUrl: () => ipcRenderer.invoke('zzz:copyUrl'),
  openZzzCacheDir: () => ipcRenderer.invoke('zzz:openCacheDir'),
  fetchWuwa: (knownKeys, link, allowScan = true, uid, prefer) => ipcRenderer.invoke('wuwa:fetch', knownKeys, link, allowScan, uid, prefer),
  savedLink: (game, uid) => ipcRenderer.invoke('link:get', game, uid),
  linksList: () => ipcRenderer.invoke('links:list'),
  linksForget: (game, uid) => ipcRenderer.invoke('links:forget', game, uid),
  importWuwaExcel: () => ipcRenderer.invoke('wuwa:importExcel'),
  copyWuwaUrl: () => ipcRenderer.invoke('wuwa:copyUrl'),
  openWuwaCacheDir: () => ipcRenderer.invoke('wuwa:openCacheDir'),
  onWuwaProgress: (cb) => {
    const listener = (e, p) => cb(p);
    ipcRenderer.on('wuwa:progress', listener);
    return () => ipcRenderer.removeListener('wuwa:progress', listener);
  },
  onZzzProgress: (cb) => {
    const listener = (e, p) => cb(p);
    ipcRenderer.on('zzz:progress', listener);
    return () => ipcRenderer.removeListener('zzz:progress', listener);
  },
  onHsrProgress: (cb) => {
    const listener = (e, p) => cb(p);
    ipcRenderer.on('hsr:progress', listener);
    return () => ipcRenderer.removeListener('hsr:progress', listener);
  },
  onFetchProgress: (cb) => {
    const listener = (e, p) => cb(p);
    ipcRenderer.on('genshin:progress', listener);
    return () => ipcRenderer.removeListener('genshin:progress', listener);
  },
});
