const { contextBridge, ipcRenderer, webUtils } = require('electron');

const MOD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// fs calls report a missing file as { __fsError } (see main.js) so the main process doesn't log a stack trace;
// turn it back into a normal rejected promise here.
async function fsInvoke(channel, payload) {
  const result = await ipcRenderer.invoke(channel, payload);
  if (result && typeof result === 'object' && result.__fsError) {
    throw Object.assign(new Error(result.__fsError.message), { code: result.__fsError.code });
  }
  return result;
}

// There is no "current mod" here. Every permissioned call is made through an API object that is bound to ONE
// mod id (electronAPI.forMod(id)), and the id is sent explicitly with each message. Nothing is shared or
// defaulted, so a call can never silently run as some other mod (or as core).
let nextListenerId = 0;
const ptyListeners = new Map();

function createBoundApi(modId) {
  // modId goes last so a payload can never override it.
  const call = (channel, payload) => ipcRenderer.invoke(channel, { ...payload, modId });
  const fsCall = (channel, payload) => fsInvoke(channel, { ...payload, modId });

  return Object.freeze({
    toggleMod: (id) => call('mods:toggle', { id }),
    mods: {
      install: (kind) => call('mods:install', { kind }), // 'zip' (default) or 'folder'
      installPath: (filePath) => call('mods:installPath', { path: filePath }),
      installUrl: (url) => call('mods:installUrl', { url }),
      index: (force = false) => call('mods:index', { force }), // the mod index, with what's installed
      installFromIndex: (id) => call('mods:installFromIndex', { id }),
      openSite: () => call('mods:openSite'),
      pathForFile: (file) => webUtils.getPathForFile(file), // dropped File -> real path
      remove: (id) => call('mods:remove', { id }),
      reorder: (order) => call('mods:reorder', { order }),
    },
    readSettings: () => call('settings:read'),
    writeSettings: (changes) => call('settings:write', { changes }),

    fs: {
      ensureDir: (path) => fsCall('fs:ensureDir', { path }),
      readFile: (path) => fsCall('fs:readFile', { path }),
      readBytes: (path) => fsCall('fs:readBytes', { path }),
      writeFile: (path, content) => fsCall('fs:writeFile', { path, content }),
      writeBytes: (path, content) => fsCall('fs:writeBytes', { path, content: Array.from(content) }),
      readDir: (path) => fsCall('fs:readDir', { path }),
      exists: (path) => fsCall('fs:exists', { path }),
      resolvePath: (path) => fsCall('fs:resolvePath', { path }),
      toFileUrl: (path) => fsCall('fs:toFileUrl', { path }),
      removeFile: (path) => fsCall('fs:removeFile', { path }),
      removeDir: (path) => fsCall('fs:removeDir', { path }),
      move: (from, to) => fsCall('fs:move', { from, to }),
    },

    shell: {
      run: (command, cwd) => call('shell:run', { command, cwd }),
    },
    net: {
      fetch: (url) => call('net:fetch', { url }),
    },
    notifications: {
      send: (title, body) => call('notifications:send', { title, body }),
    },
    appIcon: {
      get: () => call('appIcon:get'),
      set: (dataUrl) => call('appIcon:set', { dataUrl }),
      reset: () => call('appIcon:reset'),
    },
    dialog: {
      pickFolder: (options) => call('dialog:pickFolder', options),
      pickFiles: (options) => call('dialog:pickFiles', options),
      pickSaveFile: (options) => call('dialog:pickSaveFile', options),
    },

    pty: {
      listShells: () => call('pty:listShells'),
      spawn: (options) => call('pty:spawn', options),
      write: (session, data) => call('pty:write', { session, data }),
      resize: (session, cols, rows) => call('pty:resize', { session, cols, rows }),
      kill: (session) => call('pty:kill', { session }),
      listen: (session, onData, onExit) => {
        const id = String(++nextListenerId);
        const dataListener = (_event, payload) => {
          if (payload.modId === modId && payload.session === session) onData?.(payload.data);
        };
        const exitListener = (_event, payload) => {
          if (payload.modId === modId && payload.session === session) onExit?.(payload.exitCode);
        };
        ipcRenderer.on('pty:data', dataListener);
        ipcRenderer.on('pty:exit', exitListener);
        ptyListeners.set(id, [dataListener, exitListener]);
        return id;
      },
      unlisten: (id) => {
        const [dataListener, exitListener] = ptyListeners.get(id) || [];
        if (dataListener) ipcRenderer.removeListener('pty:data', dataListener);
        if (exitListener) ipcRenderer.removeListener('pty:exit', exitListener);
        ptyListeners.delete(id);
      },
    },

    // Folders you pick for this mod (needs "workspace.access"); see electron/workspace-fs.js.
    workspace: {
      pick: (title) => call('workspace:pick', { title }),
      list: () => call('workspace:list'),
      forget: (id) => call('workspace:forget', { id }),
      touch: (id) => call('workspace:touch', { id }),
      readDir: (id, path) => call('workspace:readDir', { id, path }),
      stat: (id, path) => call('workspace:stat', { id, path }),
      readFile: (id, path, encoding) => call('workspace:readFile', { id, path, encoding }),
      writeFile: (id, path, content, options = {}) => call('workspace:writeFile', { id, path, content, encoding: options.encoding, bom: options.bom }),
      mkdir: (id, path) => call('workspace:mkdir', { id, path }),
      rename: (id, from, to) => call('workspace:rename', { id, from, to }),
      copy: (id, from, to) => call('workspace:copy', { id, from, to }),
      delete: (id, path) => call('workspace:delete', { id, path }),
      absolutePath: (id, path) => call('workspace:absolutePath', { id, path }),
      reveal: (id, path) => call('workspace:reveal', { id, path }),
      listFiles: (id, excludes) => call('workspace:listFiles', { id, excludes }),
      search: (id, options = {}) => call('workspace:search', { id, ...options }),
      watch: (id) => call('workspace:watch', { id }),
      unwatch: (id) => call('workspace:unwatch', { id }),
      git: (id, args, input) => call('workspace:git', { id, args, input }),
      onChanged: (callback) => {
        const listener = (_event, payload) => { if (payload?.modId === modId) callback({ id: payload.id, paths: payload.paths }); };
        ipcRenderer.on('workspace:changed', listener);
        return () => ipcRenderer.removeListener('workspace:changed', listener);
      },
    },

    // Site settings (needs "site.permissions").
    sitePermissions: {
      listSites: () => call('sitePermissions:listSites'),
      getSite: (origin) => call('sitePermissions:getSite', { origin }),
      set: (origin, permission, state) => call('sitePermissions:set', { origin, permission, state }),
      revokeDevice: (origin, index) => call('sitePermissions:revokeDevice', { origin, index }),
      resetSite: (origin) => call('sitePermissions:resetSite', { origin }),
      clearData: (origin, partition) => call('sitePermissions:clearData', { origin, partition }),
    },
    // Downloads (needs "downloads").
    downloads: {
      list: () => call('downloads:list'),
      open: (id) => call('downloads:open', { id }),
      show: (id) => call('downloads:show', { id }),
      cancel: (id) => call('downloads:cancel', { id }),
      pause: (id) => call('downloads:pause', { id }),
      resume: (id) => call('downloads:resume', { id }),
      remove: (id) => call('downloads:remove', { id }),
      clear: () => call('downloads:clear'),
    },

    // Webview calls are permission gates: the renderer creates the <webview> element itself, and only plain
    // values cross the IPC boundary (never DOM nodes).
    webview: {
      create: ({ instance, url, partition, x, y, width, height } = {}) =>
        call('webview:create', { instance, url, partition, x, y, width, height }),
      close: ({ instance } = {}) => call('webview:close', { instance }),
      setVisible: ({ instance, visible } = {}) => call('webview:setVisible', { instance, visible }),
      setBounds: ({ instance, x, y, width, height } = {}) =>
        call('webview:setBounds', { instance, x, y, width, height }),
    },
  });
}

const boundApis = new Map();

contextBridge.exposeInMainWorld('electronAPI', {
  // Calls that need no mod identity.
  listMods: () => ipcRenderer.invoke('mods:list'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('updates:progress', listener);
    return () => ipcRenderer.removeListener('updates:progress', listener);
  },
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', { url }),

  // Web view requests the app page passes on to the <webview> element (public/js/webview-bridge.js):
  // open-in-new-tab requests and browser shortcuts pressed inside a page (electron/guest-browsing.js).
  webviews: {
    onOpenRequest: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('webview:open-request', listener);
      return () => ipcRenderer.removeListener('webview:open-request', listener);
    },
    onShortcut: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('webview:shortcut', listener);
      return () => ipcRenderer.removeListener('webview:shortcut', listener);
    },
    setBrowserShortcuts: (webContentsId, enabled) => ipcRenderer.invoke('webview:browserShortcuts', { webContentsId, enabled: !!enabled }),
  },
  // Download list changes (the list itself is read with forMod(id).downloads.list(), which needs "downloads").
  onDownloadsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('downloads:changed', listener);
    return () => ipcRenderer.removeListener('downloads:changed', listener);
  },

  // Permission prompts and device/screen pickers for web content (electron/site-permissions.js decides,
  // public/js/site-prompts.js draws them). Answers: { id, decision, deviceId?, shareAudio? }.
  sitePrompts: {
    onShow: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('site-prompt:show', listener);
      return () => ipcRenderer.removeListener('site-prompt:show', listener);
    },
    onUpdate: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('site-prompt:update', listener);
      return () => ipcRenderer.removeListener('site-prompt:update', listener);
    },
    onClose: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('site-prompt:close', listener);
      return () => ipcRenderer.removeListener('site-prompt:close', listener);
    },
    answer: ({ id, decision, deviceId, shareAudio } = {}) => ipcRenderer.invoke('site-prompt:answer', { id, decision, deviceId, shareAudio }),
  },

  // Popups opened by webview pages are hosted as native views inside the app window; the app page
  // (public/js/popup-frame.js) draws their frame and tells main where the view goes.
  popups: {
    onOpened: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('popup:opened', listener);
      return () => ipcRenderer.removeListener('popup:opened', listener);
    },
    onUpdated: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('popup:updated', listener);
      return () => ipcRenderer.removeListener('popup:updated', listener);
    },
    onClosed: (callback) => {
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('popup:closed', listener);
      return () => ipcRenderer.removeListener('popup:closed', listener);
    },
    setBounds: (id, { x, y, width, height, visible } = {}) =>
      ipcRenderer.invoke('popup:setBounds', { id, x, y, width, height, visible }),
    close: (id) => ipcRenderer.invoke('popup:close', { id }),
    focus: (id) => ipcRenderer.invoke('popup:focus', { id }),
    reload: (id) => ipcRenderer.invoke('popup:reload', { id }),
  },

  // Developer auto-refresh: main reports which mods had files change (only sent while the setting is on).
  onModFilesChanged: (callback) => {
    const listener = (_event, payload) => callback({ ids: Array.isArray(payload?.ids) ? payload.ids.filter((id) => typeof id === 'string') : [] });
    ipcRenderer.on('mods:files-changed', listener);
    return () => ipcRenderer.removeListener('mods:files-changed', listener);
  },

  // Everything permissioned: electronAPI.forMod('music').fs.readFile(...)
  // The top bar's logo follows the app icon.
  appIconImage: () => ipcRenderer.invoke('appIcon:current'),
  onAppIcon: (callback) => ipcRenderer.on('app-icon:changed', (_event, dataUrl) => callback(dataUrl)),
  forMod: (modId) => {
    if (typeof modId !== 'string' || !MOD_ID_PATTERN.test(modId)) throw new Error('invalid mod id');
    let api = boundApis.get(modId);
    if (!api) {
      api = createBoundApi(modId);
      boundApis.set(modId, api);
    }
    return api;
  },
});