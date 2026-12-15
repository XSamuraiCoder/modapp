// Electron main process: owns app data, permission checks, and native services.
const { app, BrowserWindow, WebContentsView, Menu, clipboard, components, nativeImage } = require('electron');
// `components` only exists on the castlabs Electron build (Widevine); it is undefined on stock Electron.
const { ipcMain } = require('electron');
const { dialog, Notification } = require('electron');
const { autoUpdater } = require('electron-updater');
const { shell: electronShell } = require('electron');
const { normalizeNotes, repoFromConfig, fetchReleaseBody } = require('./update-notes');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const path = require('path');
const net = require('net');
const dns = require('dns');
const { pathToFileURL } = require('url');
const pty = require('node-pty');
const { createModFilesystem } = require('./mod-fs');
const { createModManager, parseGithubUrl, parseZipUrl, downloadZipFile, downloadGithubZip, MOD_ID_PATTERN } = require('./mod-manager');
const { createSitePermissions } = require('./site-permissions');
const { createGuestBrowsing } = require('./guest-browsing');
const { createDownloads } = require('./downloads');
const tarballUpdate = require('./tarball-update');
const modRequires = require('./mod-requires');
const { createWorkspaceAccess } = require('./workspace-fs');

// Dev runs use the installed app's data folder (%APPDATA%\modapp: mod data, downloaded Widevine), so they
// see your real library and settings. Chromium's own profile (GPU / shader / Dawn caches, HTTP and code
// caches, cookies, localStorage, webview partitions) goes to .dev-data next to the project instead: Chromium
// writes every GPU cache into that profile and has no switch to move them alone, and two copies sharing one
// profile fight over its cache and database locks. So dev sign-ins stay separate from the installed app's.
// Careful: dev code now reads and writes the installed app's mod-data. Must run before anything reads paths.
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'modapp'));
  app.setPath('sessionData', path.join(__dirname, '..', '.dev-data'));
}
// A fully separate copy (testing, a second profile): MODAPP_USER_DATA=<folder> keeps mod data, settings
// files under it and the Chromium profile (cookies, caches) in that folder, away from everything else.
if (process.env.MODAPP_USER_DATA) {
  const isolated = path.resolve(process.env.MODAPP_USER_DATA);
  app.setPath('userData', isolated);
  app.setPath('sessionData', path.join(isolated, 'session'));
  app.setPath('downloads', path.join(isolated, 'downloads')); // a test copy doesn't fill your Downloads folder
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

// ============================================================
// Widevine CDM setup. Vanilla Electron doesn't bundle Widevine
// (licensing), but Chromium (which Electron embeds) can load an external
// CDM via these two command-line switches if pointed at one already
// installed by a real Chrome/Chromium on the machine. Must run before
// app.whenReady() -- Chromium reads these at startup, not on demand.
// Override with WIDEVINE_CDM_PATH / WIDEVINE_CDM_VERSION env vars if
// auto-detection below doesn't find your install.
//
// NOTE: on vanilla/stock Electron (installed via `npm install electron`),
// these command-line switches are inert -- stock Electron's Chromium was
// not compiled with Widevine support, so pointing at a CDM here has no
// effect and DRM-gated sites (Spotify, Netflix, etc.) will still fail
// with "Platform does not support navigator.requestMediaKeySystemAccess".
// Real Widevine support requires the castlabs Electron fork instead:
// https://github.com/castlabs/electron-releases
// This block is left in (and made safe to run under vanilla Electron)
// so the app doesn't crash either way -- it just won't unlock DRM
// playback unless you're on a Widevine-enabled Electron build.
// ============================================================
function platformDirName() {
  const map = { linux: { x64: 'linux_x64', arm64: 'linux_arm64' }, darwin: { x64: 'mac_x64', arm64: 'mac_arm64' }, win32: { x64: 'win_x64', ia32: 'win_x86' } };
  return map[process.platform]?.[process.arch] || null;
}

function findWidevineCdm() {
  if (process.env.WIDEVINE_CDM_PATH && process.env.WIDEVINE_CDM_VERSION) {
    return { path: process.env.WIDEVINE_CDM_PATH, version: process.env.WIDEVINE_CDM_VERSION };
  }
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const candidateRoots = {
    linux: [
      '/opt/google/chrome/WidevineCdm',
      '/opt/google/chrome-unstable/WidevineCdm',
      '/usr/lib64/chromium-browser/WidevineCdm',
      '/usr/lib/chromium/WidevineCdm',
      path.join(home, '.config/google-chrome/WidevineCdm'),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/Current/Libraries/WidevineCdm',
    ],
    win32: [
      'C:\\Program Files (x86)\\Google\\Chrome\\Application',
      'C:\\Program Files\\Google\\Chrome\\Application',
    ],
  };
  const dirName = platformDirName();
  if (!dirName) return null;

  for (const root of candidateRoots[process.platform] || []) {
    try {
      // Windows nests WidevineCdm under a versioned Chrome install dir
      // (Application/<chromeVersion>/WidevineCdm); Linux/macOS don't.
      const roots = process.platform === 'win32'
        ? fs.readdirSync(root).map((v) => path.join(root, v, 'WidevineCdm')).filter((p) => fs.existsSync(p))
        : [root];
      for (const cdmRoot of roots) {
        const platformDir = path.join(cdmRoot, '_platform_specific', dirName);
        const manifestPath = path.join(cdmRoot, 'manifest.json');
        if (fs.existsSync(platformDir) && fs.existsSync(manifestPath)) {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          return { path: platformDir, version: manifest.version };
        }
      }
    } catch {
      // candidate root doesn't exist / not readable — try the next one.
    }
  }
  return null;
}

// On castlabs Electron the CDM is installed by `components`, so don't point Chromium at an external one.
const widevine = components ? null : findWidevineCdm();
if (components) {
  console.log('[widevine] castlabs Electron detected; CDM is managed by the components API');
} else if (widevine) {
  app.commandLine.appendSwitch('widevine-cdm-path', widevine.path);
  app.commandLine.appendSwitch('widevine-cdm-version', widevine.version);
  console.log(`[widevine] using CDM ${widevine.version} from ${widevine.path}`);
} else {
  console.warn(
    '[widevine] no Widevine CDM found (checked common Chrome/Chromium install paths). ' +
    'DRM-gated sites (Spotify, Netflix, etc.) will not play. ' +
    'Set WIDEVINE_CDM_PATH and WIDEVINE_CDM_VERSION env vars to point at one manually.'
  );
}

let mainWindow;
const sitePermissions = createSitePermissions({
  userDataDir: app.getPath('userData'),
  getMainWindow: () => mainWindow,
  desktopCapturer: require('electron').desktopCapturer,
  ipcMain,
});
const guestBrowsing = createGuestBrowsing({ getMainWindow: () => mainWindow, ipcMain });
const downloads = createDownloads({
  userDataDir: app.getPath('userData'),
  getMainWindow: () => mainWindow,
  app,
  shell: electronShell,
  // Site settings → Automatic downloads: a page's second download asks first.
  allowDownload: (contents) => sitePermissions.allowDownload(contents),
});
// Folders you pick for a mod (an editor's project folder): see workspace-fs.js. Needs "workspace.access".
const workspaceAccess = createWorkspaceAccess({
  userDataDir: app.getPath('userData'),
  getMainWindow: () => mainWindow,
  dialog,
  shell: electronShell,
  ipcMain,
  validateModContext: (...args) => validateModContext(...args),
  requireEnabledPermission: (...args) => requireEnabledPermission(...args),
});
app.on('before-quit', () => workspaceAccess.stopAll());
const rootDir = path.join(__dirname, '..');
// Google (and some other sites) refuse to let you sign in from an "embedded browser" and detect it from the
// user agent, which by default contains "Electron/x.y.z" and this app's own name/version. Present the plain
// Chrome user agent instead. Set before any session is created so every webview partition picks it up.
app.userAgentFallback = app.userAgentFallback
  .replace(/\s+Electron\/\S+/i, '')
  .replace(/(Gecko\))\s+.*?\s+(Chrome\/)/, '$1 $2');

const isDev = !app.isPackaged;
// MODAPP_MODS_DIR=<folder> runs with another mods folder (testing a mod kept outside the repo, say).
const modsDir = process.env.MODAPP_MODS_DIR
  ? path.resolve(process.env.MODAPP_MODS_DIR)
  : isDev ? path.join(rootDir, 'mods') : path.join(app.getPath('userData'), 'mods');
// An isolated copy (MODAPP_USER_DATA) keeps its settings and mod on/off choices in its own folder too.
const settingsDir = process.env.MODAPP_USER_DATA ? app.getPath('userData') : modsDir;
const settingsPath = path.join(settingsDir, '.settings.json');
const configPath = path.join(settingsDir, '.config.json');
const modManager = createModManager({ modsDir, configPath }); // install / delete / load order

const defaultSettings = {
  siteTitle: 'modapp',
  siteIcon: 'M',
  tagline: 'a modular desktop app',
  defaultTab: 'home',
  accentColor: '#3b82f6',
  reduceMotion: false,
};

function ensureRuntimeSettingsFiles() {
  if (isDev) return;

  fs.mkdirSync(modsDir, { recursive: true });
  for (const [sourceName, targetName] of [['settings.json', '.settings.json'], ['mods-config.json', '.config.json']]) {
    const targetPath = path.join(modsDir, targetName);
    const sourcePath = path.join(rootDir, sourceName);
    if (!fs.existsSync(targetPath) && fs.existsSync(sourcePath)) fs.copyFileSync(sourcePath, targetPath);
  }
}

// The packaged app ships its mods read-only (extraResources -> process.resourcesPath/mods).
// Copy them into the writable mods folder (userData/mods) on every launch.
const bundledModsDir = path.join(process.resourcesPath || '', 'mods');

function hasNewerCore() {
  const installed = readJson(path.join(modsDir, 'core', 'mod.json'), null);
  const bundled = readJson(path.join(bundledModsDir, 'core', 'mod.json'), null);
  return !!installed && !!bundled && compareVersions(installed.version, bundled.version) > 0 && appSupports(modRequires.requiredEngine(installed));
}

// The oldest modapp a mod works with (mod.json requires.engine, or the older minApp).
function appSupports(minApp) {
  return !minApp || compareVersions(app.getVersion(), minApp) >= 0;
}

function syncBundledMods() {
  if (isDev || !fs.existsSync(bundledModsDir)) return;
  fs.mkdirSync(modsDir, { recursive: true });

  const deleted = new Set(modManager.removedIds());
  for (const entry of fs.readdirSync(bundledModsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || deleted.has(entry.name)) continue;
    // A Core updated from the mod index stays until the app ships one at least as new.
    if (entry.name === 'core' && hasNewerCore()) continue;
    fs.cpSync(path.join(bundledModsDir, entry.name), path.join(modsDir, entry.name), {
      recursive: true,
      force: true,
    });
  }
}

// Mods that used to ship with modapp and were replaced are listed in mods/.retired.json. On launch they are
// deleted from the mods folder (dev and installed builds alike), so an update doesn't leave the old copy
// running next to its replacement. Their saved data in mod-data is left alone.
function removeRetiredMods() {
  const retired = readJson(path.join(isDev ? modsDir : bundledModsDir, '.retired.json'), []);
  if (!Array.isArray(retired)) return;
  for (const id of retired) {
    if (typeof id !== 'string' || id === 'core') continue;
    try {
      if (fs.existsSync(path.join(modsDir, id, 'mod.json'))) modManager.remove(id);
    } catch (error) {
      console.warn(`[mods] could not remove retired mod '${id}': ${error.message}`);
    }
  }
}

syncBundledMods();
removeRetiredMods();
ensureRuntimeSettingsFiles();

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return fallback; }
}

function writeJson(filePath, value) {
  // Write to a temp file and rename so a crash mid-write can't leave truncated JSON behind.
  const temp = `${filePath}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, filePath);
}

// Changes whenever a mod's files are replaced (an install over an existing mod, or an edited mod.json), so the
// renderer can tell that a running mod is out of date and reload just that mod.
function modStamp(modDir, manifestPath) {
  try { return Math.max(fs.statSync(modDir).mtimeMs, fs.statSync(manifestPath).mtimeMs); }
  catch { return 0; }
}

// From source, mods are edited file by file, which leaves the folder's own time untouched. So the stamps list
// every file with its time: `stamp` for code (a change reloads the mod), `styleStamp` for CSS (swapped in
// place). Third-party folders are skipped: they are large and don't change.
function devStamps(modDir) {
  const code = [];
  const styles = [];
  const walk = (dir, prefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const name = `${prefix}${entry.name}`;
      if (entry.name.startsWith('.') || entry.name.endsWith('~') || /\.tmp(\.|$)/i.test(entry.name)) continue;
      if (entry.isDirectory()) {
        if (entry.name !== 'vendor' && entry.name !== 'node_modules') walk(path.join(dir, entry.name), `${name}/`);
        continue;
      }
      try { (/\.css$/i.test(name) ? styles : code).push(`${name}:${fs.statSync(path.join(dir, entry.name)).mtimeMs}`); }
      catch { /* removed while listing */ }
    }
  };
  walk(modDir, '');
  return { stamp: code.sort().join('|'), styleStamp: styles.sort().join('|') };
}

// mod.json "icon" is a Material Symbols name; an image inside the mod ("iconFile", or simply a file called
// icon.png) is shown instead of it, and
// "color" tints the mod's tile. (A separate key, so older app versions still show the symbol.)
// Images are handed to the UI as data: URLs, where an SVG can't run scripts or load anything.
const ICON_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
const MAX_ICON_BYTES = 256 * 1024;
const MAX_INDEX_ICON_BYTES = 64 * 1024; // all of these travel in one index.json
const ICON_DATA_URL = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;

function modLook(modDir, manifest) {
  const look = { iconUrl: '', color: /^#[0-9a-f]{6}$/i.test(manifest.color || '') ? manifest.color : '' };
  const name = typeof manifest.iconFile === 'string' && manifest.iconFile ? manifest.iconFile : 'icon.png';
  const type = ICON_TYPES[path.extname(name).toLowerCase()];
  if (!type) return look;
  try {
    const file = fs.realpathSync(path.join(modDir, name));
    if (file.startsWith(fs.realpathSync(modDir) + path.sep) && fs.statSync(file).size <= MAX_ICON_BYTES) {
      look.iconUrl = `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
    }
  } catch { /* missing: the default icon shows */ }
  return look;
}

function discoverMods() {
  const config = readJson(configPath, {});
  let entries;
  try { entries = fs.readdirSync(modsDir, { withFileTypes: true }); }
  catch { return []; } // no mods folder yet (e.g. a fresh dev checkout)
  const mods = entries
    .filter((entry) => entry.isDirectory() && MOD_ID_PATTERN.test(entry.name))
    .map((entry) => {
      const id = entry.name;
      const manifestPath = path.join(modsDir, id, 'mod.json');
      if (!fs.existsSync(manifestPath)) return null;
      const manifest = readJson(manifestPath, null);
      if (!manifest) return null;
      const core = id === 'core';
      return {
        ...manifest,
        ...modLook(path.join(modsDir, id), manifest),
        id,
        assetBase: `${pathToFileURL(path.join(modsDir, id)).href}/`,
        ...(isDev ? { dev: true, ...devStamps(path.join(modsDir, id)) } : { stamp: modStamp(path.join(modsDir, id), manifestPath) }),
        core,
        enabled: core ? true : (config[id] !== undefined ? config[id] : manifest.enabledByDefault !== false),
      };
    })
    .filter(Boolean);
  // Core first, then the saved order, but dependencies before the mods that need them; hidden mods left out.
  return modRequires.resolve(modManager.sortMods(modManager.visible(mods)), app.getVersion(), compareVersions);
}

// ============================================================
// New Centralized FS API Endpoints
// ============================================================

// Mod filesystem operations are registered below, after permission helpers.

// ============================================================
// Settings and Mod Management
// ============================================================
ipcMain.handle('settings:read', (event, { modId }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'settings.read');
  return { ...defaultSettings, ...readJson(settingsPath, {}) };
});
ipcMain.handle('settings:write', (event, { modId, changes }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'settings.write');
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('settings changes must be an object');
  const settings = { ...defaultSettings, ...readJson(settingsPath, {}), ...changes };
  writeJson(settingsPath, settings);
  applyDeveloperSettings(settings);
  return settings;
});

// ---- App icon ----
// A mod with "app.icon" can change the icon of the window, the dock and, on Linux, the app menu entry. The
// picture is kept in userData and only used while that mod is enabled. (Windows shortcuts keep their icon.)
const appIconPath = path.join(app.getPath('userData'), 'app-icon.png');
const appIconOwnerPath = path.join(app.getPath('userData'), 'app-icon.json');
// A copy under public/: the packager leaves electron/icon.png (its build icon) out of the app.
const defaultIconPath = path.join(__dirname, '..', 'public', 'app-icon.png');

function customIconOwner() {
  const { modId } = readJson(appIconOwnerPath, {});
  if (!modId || !fs.existsSync(appIconPath)) return '';
  try { requireEnabledPermission(modId, 'app.icon'); } catch { return ''; }
  return modId;
}

// The app menu reads its icon from the icon theme, not from the window. A per-user file overrides a system
// package's. With no custom icon, a stale copy (in-app updates don't replace it) is brought up to date.
function syncMenuIcon(custom) {
  if (process.platform !== 'linux' || !app.isPackaged) return;
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const file = path.join(data, 'icons', 'hicolor', '512x512', 'apps', 'modapp.png');
  try {
    // Never removed: a system package may be an older modapp, whose icon would come back.
    if (!custom && !fs.existsSync(file)) return;
    const wanted = fs.readFileSync(custom ? appIconPath : defaultIconPath);
    if (fs.existsSync(file) && fs.readFileSync(file).equals(wanted)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, wanted);
    fs.utimesSync(path.join(data, 'icons', 'hicolor'), new Date(), new Date()); // tells desktops to look again
  } catch (error) {
    console.warn(`[app-icon] couldn't update the menu icon: ${error.message}`);
  }
}

function applyAppIcon() {
  const custom = !!customIconOwner();
  const image = nativeImage.createFromPath(custom ? appIconPath : defaultIconPath);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(image);
  if (process.platform === 'darwin' && (custom || app.isPackaged)) app.dock?.setIcon(image);
  syncMenuIcon(custom);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-icon:changed', logoImage());
}
const logoImage = () => nativeImage.createFromPath(customIconOwner() ? appIconPath : defaultIconPath).resize({ width: 96, height: 96, quality: 'best' }).toDataURL();
// The top bar's logo. No permission: it's only the picture the window already shows.
ipcMain.handle('appIcon:current', () => logoImage());

const appIconState = () => {
  const modId = customIconOwner();
  return { custom: !!modId, modId, dataUrl: nativeImage.createFromPath(modId ? appIconPath : defaultIconPath).resize({ width: 128, height: 128 }).toDataURL() };
};
const appIconCaller = (event, modId) => {
  const caller = validateModContext(event, modId);
  requireEnabledPermission(caller, 'app.icon');
  return caller;
};

ipcMain.handle('appIcon:get', (event, { modId }) => { appIconCaller(event, modId); return appIconState(); });
ipcMain.handle('appIcon:set', (event, { modId, dataUrl }) => {
  const caller = appIconCaller(event, modId);
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 2_000_000) {
    throw new Error('the icon must be a PNG data URL under 1.5 MB');
  }
  const image = nativeImage.createFromDataURL(dataUrl);
  const { width, height } = image.getSize();
  if (image.isEmpty() || width !== height || width < 64 || width > 1024) throw new Error('the icon must be square, 64 to 1024 pixels');
  fs.writeFileSync(appIconPath, image.resize({ width: 512, height: 512, quality: 'best' }).toPNG());
  writeJson(appIconOwnerPath, { modId: caller });
  applyAppIcon();
  return appIconState();
});
ipcMain.handle('appIcon:reset', (event, { modId }) => {
  appIconCaller(event, modId);
  fs.rmSync(appIconPath, { force: true });
  fs.rmSync(appIconOwnerPath, { force: true });
  applyAppIcon();
  return appIconState();
});

// ---- Developer: auto-refresh mods ----
// With "devAutoRefreshMods" on (Settings, Developer), the mods folder is watched. When files inside a mod
// change, the renderer is told which mods and reloads just those (see ModAPI.refreshMods), so you can edit
// a mod and see the result without restarting. Config files and half-installed folders start with a dot and
// never match a mod id, so the app's own bookkeeping doesn't trigger it.
// Windows also reports a file as changed when something only reads it or touches its attributes (a search,
// an antivirus scan, another tool), so the watchers below act only when a file's modified time moved on.
const watchStartedAt = Date.now();
const watchedModified = new Map(); // absolute path -> last modified time acted on
// Editors' temporary and swap files (atomic saves write site.js.tmp.123 and rename it over site.js).
const TEMP_FILE = /(?:\.tmp(?:\.[\w.-]*)?|~|\.sw[a-p])$|(?:^|[\\/])\.#/i;
function fileReallyChanged(file) {
  if (TEMP_FILE.test(file)) return false;
  let stat;
  try { stat = fs.statSync(file); } catch { return true; } // deleted or renamed: that is a change
  if (!stat.isFile()) return false;
  const previous = watchedModified.get(file) ?? watchStartedAt;
  if (stat.mtimeMs <= previous) return false;
  watchedModified.set(file, stat.mtimeMs);
  return true;
}

let modWatcher = null;
let modWatchTimer = null;
const changedMods = new Map(); // mod id -> true while only .css files of that mod changed

function stopModWatcher() {
  if (modWatcher) { try { modWatcher.close(); } catch { /* already closed */ } }
  modWatcher = null;
  clearTimeout(modWatchTimer);
  changedMods.clear();
}

function flushModChanges() {
  const entries = [...changedMods];
  changedMods.clear();
  if (!entries.length || !mainWindow || mainWindow.isDestroyed()) return;
  // Only stylesheets changed: swap them in place, so the mod keeps its state.
  const reload = [];
  for (const [id, cssOnly] of entries) {
    if (!cssOnly) { reload.push(id); continue; }
    hotSwapStyles(`link[rel="stylesheet"][data-mod-id="${id}"]`).then((count) => {
      if (count) devLog(`mods/${id}: styles swapped in place`);
      else if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mods:files-changed', { ids: [id] });
    });
  }
  if (reload.length) {
    devLog(`mods/${reload.join(', mods/')}: reloading`);
    mainWindow.webContents.send('mods:files-changed', { ids: reload });
  }
}

function startModWatcher() {
  if (modWatcher) return;
  try {
    modWatcher = fs.watch(modsDir, { recursive: true }, (_event, filename) => {
      const parts = String(filename || '').split(/[\\/]/);
      if (!MOD_ID_PATTERN.test(parts[0]) || parts.some((part) => part === 'node_modules' || part === '.git')) return;
      if (!fileReallyChanged(path.join(modsDir, ...parts))) return;
      const isCss = /\.css$/i.test(parts[parts.length - 1]);
      changedMods.set(parts[0], (changedMods.get(parts[0]) ?? true) && isCss);
      clearTimeout(modWatchTimer);
      modWatchTimer = setTimeout(flushModChanges, 400); // an editor save or an install writes several files
    });
    modWatcher.on('error', (error) => { console.warn('[mods] file watcher stopped:', error.message); stopModWatcher(); });
  } catch (error) {
    console.warn('[mods] could not watch the mods folder:', error.message);
    modWatcher = null;
  }
}

function applyDeveloperSettings(settings) {
  // npm run dev always watches mods, whatever the setting says.
  if (liveReload || (settings && settings.devAutoRefreshMods === true)) startModWatcher();
  else stopModWatcher();
}

app.on('before-quit', stopModWatcher);

// ---- Developer: live reload (npm run dev) ----
// scripts/dev.js starts the app with MODAPP_LIVE_RELOAD=1 and restarts it when a main-process file in electron/
// changes. Everything else is handled here, without a restart:
//   public/**/*.css and mods/<id>/**/*.css       -> the stylesheet is swapped in place (no reload)
//   public/** (html, js) and electron/preload.js -> the window reloads
//   mods/<id>/** (anything else)                 -> just that mod is reloaded (the auto-refresh above)
// On a restart the window keeps its size and position and reopens the same tab: dev.js asks the app to quit
// with {type:'quit'}, the app answers with its state, and dev.js hands it to the next run in MODAPP_DEV_*.
const liveReload = isDev && process.env.MODAPP_LIVE_RELOAD === '1';
const publicDir = path.join(rootDir, 'public');
const devWatchers = [];

function devLog(message) {
  if (liveReload) console.log(`[dev] ${message}`);
}

// Replaces each matching <link> with a fresh copy (new ?hot= stamp) and removes the old one once the new one
// has loaded, so the page never flashes unstyled. Resolves to how many links were swapped.
function hotSwapStyles(selector) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(0);
  const code = `(() => {
    const stamp = Date.now();
    let count = 0;
    document.querySelectorAll(${JSON.stringify(selector)}).forEach((old) => {
      if (old.dataset.hotStale) return;
      old.dataset.hotStale = '1';
      const url = new URL(old.href);
      url.searchParams.set('hot', stamp);
      const next = old.cloneNode();
      delete next.dataset.hotStale;
      next.href = url.href;
      next.onload = next.onerror = () => old.remove();
      old.after(next);
      count += 1;
    });
    return count;
  })()`;
  return mainWindow.webContents.executeJavaScript(code).catch(() => 0);
}

function reloadWindow(reason) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  devLog(`${reason}: reloading the window`);
  mainWindow.webContents.reloadIgnoringCache();
}

function watchDev(dir, onChange) {
  try {
    const watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
      if (!filename || !fileReallyChanged(path.join(dir, String(filename)))) return;
      onChange(String(filename).replace(/\\/g, '/'));
    });
    watcher.on('error', (error) => console.warn(`[dev] stopped watching ${dir}: ${error.message}`));
    devWatchers.push(watcher);
  } catch (error) {
    console.warn(`[dev] could not watch ${dir}: ${error.message}`);
  }
}

function startLiveReload() {
  if (!liveReload) return;
  // public/: collect a burst of saves, then swap styles or reload.
  const changedPublic = new Set();
  let publicTimer = null;
  const flushPublic = async () => {
    const files = [...changedPublic];
    changedPublic.clear();
    const label = `public/${files.join(', public/')}`;
    if (files.some((file) => !/\.css$/i.test(file))) { reloadWindow(label); return; }
    let swapped = 0;
    for (const file of files) swapped += await hotSwapStyles(`link[rel="stylesheet"][href*=${JSON.stringify(file)}]`);
    if (swapped) devLog(`${label}: styles swapped in place`);
    else reloadWindow(`${label} (not linked from the page)`);
  };
  watchDev(publicDir, (file) => {
    changedPublic.add(file);
    clearTimeout(publicTimer);
    publicTimer = setTimeout(flushPublic, 150);
  });
  // The preload runs again on every page load, so a reload is enough for it.
  let preloadTimer = null;
  watchDev(__dirname, (file) => {
    if (file !== 'preload.js') return;
    clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => reloadWindow('electron/preload.js'), 150);
  });

  process.on('message', async (message) => {
    if (message?.type !== 'quit') return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      let tab = '';
      try { tab = String((await mainWindow.webContents.executeJavaScript('window.__modappActiveTab || ""')) || ''); } catch { /* page gone */ }
      try { process.send?.({ type: 'state', bounds: mainWindow.getNormalBounds(), tab }); } catch { /* dev.js gone */ }
    }
    app.quit();
  });
  app.on('before-quit', () => { for (const watcher of devWatchers.splice(0)) { try { watcher.close(); } catch { /* closed */ } } });
  devLog('live reload on: electron/ restarts the app, public/ reloads the window, mods/ reload just that mod, CSS swaps in place');
}

// Window bounds handed over by scripts/dev.js after a restart, if they still look sane.
function devBounds() {
  if (!liveReload || !process.env.MODAPP_DEV_BOUNDS) return {};
  try {
    const { x, y, width, height } = JSON.parse(process.env.MODAPP_DEV_BOUNDS);
    if ([x, y, width, height].every(Number.isFinite) && width >= 400 && height >= 300) return { x, y, width, height };
  } catch { /* ignore */ }
  return {};
}

// Listing also follows the icon: a mod that was deleted or turned off loses it.
ipcMain.handle('mods:list', () => { applyAppIcon(); return discoverMods(); });
ipcMain.handle('mods:toggle', (event, { modId, id }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.toggle');
  const mod = discoverMods().find((item) => item.id === id);
  if (!mod || mod.core || mod.blocked) return mod ? mod.enabled : false; // blocked: its choice is kept
  const config = readJson(configPath, {});
  config[id] = !mod.enabled;
  writeJson(configPath, config);
  applyAppIcon();
  return config[id];
});

// Upload (zip or folder), delete and reorder. Core can't be deleted or moved. Every change is confirmed or
// picked in a native dialog owned by the main process, so a mod can't install or delete anything silently.
const shortText = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : fallback);

// Shows what is about to be installed (name, author, source, permissions) and installs on confirmation.
// confirmed: nothing new to agree to (an ordinary update from the mod index), so no dialog.
async function confirmAndCommit(staged, source, { confirmed = false, quietUpdates = false, seen = new Set() } = {}) {
  const name = shortText(staged.manifest.name, staged.id);
  try {
    seen.add(staged.id);
    const result = await installDependencies(name, modRequires.dependencies(staged.manifest), { quietUpdates, seen });
    if (result?.canceled) { staged.cleanup(); return result; }
  } catch (error) {
    staged.cleanup();
    throw error;
  }
  if (!confirmed) try {
    const permissions = Array.isArray(staged.manifest.permissions) ? staged.manifest.permissions : [];
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: staged.exists ? 'Replace mod' : 'Install mod',
      message: `${staged.exists ? 'Replace' : 'Install'} "${name}"?`,
      detail: [
        `Author: ${shortText(staged.manifest.author, 'unknown')}`,
        `Source: ${source}`,
        `Permissions: ${permissions.length ? permissions.slice(0, 40).join(', ') : 'none'}`,
        '',
        'Mods run code inside the app. Only install mods you trust.',
        staged.exists ? 'The installed copy of this mod will be overwritten (its saved data is kept).' : '',
      ].filter((line, index, lines) => line || lines[index - 1] !== '').join('\n'),
      buttons: [staged.exists ? 'Replace' : 'Install', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) { staged.cleanup(); return { canceled: true }; }
  } catch (error) {
    staged.cleanup();
    throw error;
  }
  modManager.commit(staged);
  return { canceled: false, id: staged.id, name, replaced: staged.exists };
}

// Pick a .zip or a folder in a native dialog.
ipcMain.handle('mods:install', async (event, { modId, kind }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  const folder = kind === 'folder';
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: folder ? 'Choose a mod folder' : 'Choose a mod (.zip)',
    properties: folder ? ['openDirectory'] : ['openFile'],
    filters: folder ? undefined : [{ name: 'Mod', extensions: ['zip'] }],
  });
  if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
  return confirmAndCommit(modManager.stage(picked.filePaths[0]), picked.filePaths[0]);
});

// A .zip or folder dropped onto the Mods panel (the renderer turns the dropped File into a path).
ipcMain.handle('mods:installPath', async (event, { modId, path: droppedPath }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  if (typeof droppedPath !== 'string' || !path.isAbsolute(droppedPath)) throw new Error('invalid path');
  return confirmAndCommit(modManager.stage(droppedPath), droppedPath);
});

// A link to a .zip file, or to a GitHub repository (default branch, /tree/<branch> or a release tag; the mod must
// be at the top of the repo). Arbitrary links go through fetchPublic, which refuses private/internal addresses.
// Downloads a mod from a GitHub repository or zip link and installs it, always after asking. For a dependency,
// `needed` says which mod and version it has to be.
async function installFromUrl(url, { needed, quietUpdates, seen } = {}) {
  const text = String(url || '').trim();

  let github = null;
  if (!/\.zip([?#].*)?$/i.test(text)) {
    try { github = parseGithubUrl(text); } catch { /* not a repository link: treat it as a direct zip link */ }
  }

  let zipPath;
  let idHint;
  let source;
  if (github) {
    zipPath = await downloadGithubZip(github);
    idHint = github.repo;
    source = `github.com/${github.owner}/${github.repo}${github.ref ? ` (${github.ref})` : ''}`;
  } else {
    const link = parseZipUrl(text);
    zipPath = await downloadZipFile(link.url, {
      fileName: link.fileName,
      fetchImpl: (target) => fetchPublic(new URL(target)),
    });
    source = link.url.length > 90 ? `${link.url.slice(0, 87)}...` : link.url;
  }


  let staged;
  try {
    staged = modManager.stage(zipPath, { idHint: needed?.id || idHint });
  } finally {
    fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
  }
  if (needed && compareVersions(staged.manifest.version, needed.version) < 0) {
    staged.cleanup();
    throw new Error(`${needed.by} needs ${needed.id} ${needed.version}, but ${source} has ${staged.manifest.version || 'no version'}`);
  }
  return confirmAndCommit(staged, needed ? `${source} (needed by ${needed.by})` : source, { quietUpdates, seen });
}

// Installs or updates what a mod depends on: from the index when it has a new enough version, otherwise from
// the address the mod gives. Returns the result of an install the user cancelled, if any.
async function installDependencies(by, dependencies, { quietUpdates, seen }) {
  for (const [id, { version, url }] of Object.entries(dependencies)) {
    const have = discoverMods().find((mod) => mod.id === id);
    if (seen.has(id) || (have && compareVersions(have.version, version) >= 0)) continue;
    let offered;
    try { offered = (await fetchModIndex()).mods.find((mod) => mod.id === id); } catch (error) { if (!url) throw error; }
    let result;
    if (offered && compareVersions(offered.version, version) >= 0) result = await installFromIndex(id, { quietUpdates, seen });
    else if (url) result = await installFromUrl(url, { needed: { id, version, by }, quietUpdates, seen });
    else throw new Error(`${by} needs ${id} ${version}, which isn't in the mod index and no address was given`);
    if (result.canceled) return result;
  }
  return null;
}

ipcMain.handle('mods:installUrl', async (event, { modId, url }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  return installFromUrl(url);
});

// ============================================================
// Mod index. Only core ships with the app; every other mod is installed from the index: index.json and one
// zip per mod on the repository's `index` branch (built by scripts/build-mod-index.js). Settings → Mods lists
// it, and the mod site (https://xsamuraicoder.github.io/modapp/mods/) installs through modapp://install/<id>.
// A zip is only installed if its size and SHA-256 match the index, and every install is confirmed in the
// usual native dialog that lists the mod's permissions.
// ============================================================
const MOD_INDEX_URL = process.env.MODAPP_MOD_INDEX || 'https://raw.githubusercontent.com/XSamuraiCoder/modapp/index/index.json';
const MOD_SITE_URL = 'https://xsamuraicoder.github.io/modapp/mods/';
const MOD_INDEX_TTL_MS = 5 * 60 * 1000;
let modIndexCache = null; // { at, index }

function cleanIndexEntry(raw, base) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id : '';
  if (!MOD_ID_PATTERN.test(id)) return null;
  let url;
  try { url = new URL(String(raw.file || ''), base); } catch { return null; }
  if (url.protocol !== 'https:' || url.host !== base.host) return null; // zips live next to index.json
  if (!/^[0-9a-f]{64}$/i.test(String(raw.sha256 || '')) || !Number.isInteger(raw.size) || raw.size <= 0) return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  return {
    id,
    name: text(raw.name, 80) || id,
    version: text(raw.version, 32) || '0.0.0',
    author: text(raw.author, 80),
    description: text(raw.description, 500),
    icon: /^[a-z0-9_]{1,40}$/.test(raw.icon || '') ? raw.icon : '',
    iconUrl: ICON_DATA_URL.test(raw.iconData || '') && raw.iconData.length <= MAX_INDEX_ICON_BYTES * 1.4 ? raw.iconData : '',
    color: /^#[0-9a-f]{6}$/i.test(raw.color || '') ? raw.color : '',
    minApp: modRequires.requiredEngine(raw),
    dependencies: modRequires.dependencies(raw),
    permissions: Array.isArray(raw.permissions) ? raw.permissions.filter((p) => typeof p === 'string').slice(0, 60) : [],
    url: url.href,
    size: raw.size,
    sha256: raw.sha256.toLowerCase(),
  };
}

async function fetchModIndex({ force = false } = {}) {
  if (!force && modIndexCache && Date.now() - modIndexCache.at < MOD_INDEX_TTL_MS) return modIndexCache.index;
  const base = new URL(MOD_INDEX_URL);
  const response = await fetchPublic(base);
  if (!response.ok) throw new Error(`the mod index answered with status ${response.status}`);
  const data = JSON.parse((await readLimited(response, MAX_FETCH_BYTES)).toString('utf8'));
  if (!data || data.version !== 1 || !Array.isArray(data.mods)) throw new Error('the mod index is not in a format this version understands');
  const mods = data.mods.map((entry) => cleanIndexEntry(entry, base)).filter(Boolean);
  const index = { updated: typeof data.updated === 'string' ? data.updated : '', mods };
  modIndexCache = { at: Date.now(), index };
  return index;
}

// "1.10.0" > "1.9.2"
function compareVersions(a, b) {
  const pa = String(a || '0').split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

// The index, with what is installed: state 'available' | 'installed' | 'update'.
async function modIndexWithState(options) {
  const index = await fetchModIndex(options);
  const installed = new Map(discoverMods().map((mod) => [mod.id, mod]));
  return {
    ...index,
    site: MOD_SITE_URL,
    mods: index.mods.map((entry) => {
      const mod = installed.get(entry.id);
      let state = !mod ? 'available' : compareVersions(entry.version, mod.version) > 0 ? 'update' : 'installed';
      // Running from source, Core is the repository's own files: never overwrite those.
      if (state !== 'installed' && entry.id === 'core' && isDev) state = 'installed';
      else if (state !== 'installed' && !appSupports(entry.minApp)) state = 'unsupported';
      return { ...entry, state, installedVersion: mod?.version || '' };
    }),
  };
}

// quietUpdates: the request came from the app's own Update buttons, so an update that asks for no new
// permissions replaces the installed mod without a dialog. New installs, updates wanting more access, and
// modapp:// links (which any web page can open) still ask.
async function installFromIndex(id, { quietUpdates = false, seen = new Set() } = {}) {
  if (typeof id !== 'string' || !MOD_ID_PATTERN.test(id)) throw new Error('invalid mod id');
  let entry = (await fetchModIndex()).mods.find((m) => m.id === id);
  if (!entry) entry = (await fetchModIndex({ force: true })).mods.find((m) => m.id === id);
  if (!entry) throw new Error(`"${id}" isn't in the mod index`);
  if (!appSupports(entry.minApp)) throw new Error(`"${entry.name}" ${entry.version} needs modapp ${entry.minApp} or newer. Update the app first.`);
  if (id === 'core' && isDev) throw new Error('Core is run from source here; update the repository instead.');
  const indexHost = new URL(MOD_INDEX_URL).hostname;
  const zipPath = await downloadZipFile(entry.url, {
    fetchImpl: (target, init) => fetchPublic(new URL(target), init),
    fileName: `${id}.zip`,
    hostOk: (host) => host === indexHost,
    notFound: 'the mod\'s zip is missing from the index',
  });
  let staged;
  try {
    const data = fs.readFileSync(zipPath);
    const hash = require('crypto').createHash('sha256').update(data).digest('hex');
    if (data.length !== entry.size || hash !== entry.sha256) throw new Error('the downloaded zip doesn\'t match the mod index (it may have been updated just now; try again)');
    staged = modManager.stage(zipPath, { idHint: id, allowCore: id === 'core' });
  } finally {
    fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
  }
  if (staged.id !== id) { staged.cleanup(); throw new Error('the zip holds a different mod'); }
  const installed = discoverMods().find((mod) => mod.id === id);
  const permissions = (value) => (Array.isArray(value) ? value : []);
  const confirmed = quietUpdates && !!installed && compareVersions(entry.version, installed.version) > 0
    && permissions(staged.manifest.permissions).every((p) => permissions(installed.permissions).includes(p));
  const result = await confirmAndCommit(staged, `modapp mod index (${entry.name} ${entry.version})`, { confirmed, quietUpdates, seen });
  // Core can't be swapped under the running page: reload the window to start the new one.
  if (id === 'core' && !result.canceled) setTimeout(() => mainWindow?.webContents.reload(), 500);
  return result;
}

ipcMain.handle('mods:index', async (event, { modId, force }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  return modIndexWithState({ force: !!force });
});

ipcMain.handle('mods:installFromIndex', async (event, { modId, id }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  return installFromIndex(id, { quietUpdates: true });
});

ipcMain.handle('mods:openSite', (event, { modId }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  return electronShell.openExternal(MOD_SITE_URL);
});

// ---- modapp:// links ----
// modapp://install/<id> (or modapp://install?id=<id>) installs that mod from the index. Only ids from the
// index are accepted, never a zip address, so a link can't point the app at arbitrary code; and the install
// is still confirmed in the permission dialog.
const PROTOCOL = 'modapp';
const pendingLinks = [];
let linksReady = false;

// Only the installed app owns modapp:// links (and is single-instance, so a link opened while it runs reaches
// the running window). A dev checkout leaves both alone, so it never steals links from the installed app.
// MODAPP_PROTOCOL_DEV=1 npm start registers the checkout instead, for testing links.
const ownsLinks = app.isPackaged || !!process.env.MODAPP_PROTOCOL_DEV;
const gotInstanceLock = ownsLinks ? app.requestSingleInstanceLock() : true;
if (!gotInstanceLock) {
  app.quit();
} else if (ownsLinks) {
  app.on('second-instance', (_event, argv) => {
    const link = linkFromArgv(argv);
    if (link) { handleLink(link); return; }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.on('open-url', (event, link) => { event.preventDefault(); handleLink(link); }); // macOS
}

function registerProtocol() {
  if (!ownsLinks) return;
  if (process.defaultApp && process.argv.length >= 2) {
    // A dev checkout (electron <app path>): register that, so links reach it.
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

const linkFromArgv = (argv) => (argv || []).find((arg) => typeof arg === 'string' && arg.toLowerCase().startsWith(`${PROTOCOL}://`));

function handleLink(link) {
  if (!link) return;
  if (!linksReady) { pendingLinks.push(link); return; }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  runLink(link).catch((error) => {
    console.warn('[modapp link]', error);
    dialog.showMessageBox(mainWindow, { type: 'error', title: 'Couldn\'t install the mod', message: 'Couldn\'t install the mod', detail: String(error?.message || error), noLink: true }).catch(() => {});
  });
}

async function runLink(link) {
  let url;
  try { url = new URL(link); } catch { throw new Error('that modapp:// link is not valid'); }
  const action = (url.hostname || url.pathname.replace(/^\/+/, '').split('/')[0]).toLowerCase();
  if (action !== 'install') throw new Error(`unknown modapp:// link "${action}"`);
  const fromPath = url.pathname.split('/').filter(Boolean).pop();
  const id = url.searchParams.get('id') || (url.hostname ? fromPath : url.pathname.split('/').filter(Boolean)[1]);
  const result = await installFromIndex(decodeURIComponent(id || ''));
  if (result.canceled || !mainWindow || mainWindow.isDestroyed()) return;
  // Load it straight away (bootstrap.js picks up new and replaced mods).
  mainWindow.webContents.send('mods:files-changed', { ids: [result.id] });
}

function linksAreReady() {
  linksReady = true;
  for (const link of pendingLinks.splice(0)) handleLink(link);
}

ipcMain.handle('mods:remove', async (event, { modId, id }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  if (typeof id !== 'string' || !MOD_ID_PATTERN.test(id)) throw new Error('invalid mod id');
  if (id === 'core') throw new Error('the core mod cannot be deleted');
  const mod = discoverMods().find((item) => item.id === id);
  if (!mod) throw new Error(`mod '${id}' is not installed`);
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Delete mod',
    message: `Delete "${shortText(mod.name, id)}"?`,
    detail: 'The mod is hidden and stops running. Its files and saved data are kept, so installing it again brings it back.',
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return { removed: false };
  modManager.hide(id); // hidden, not erased
  return { removed: true, hidden: true };
});

ipcMain.handle('mods:reorder', (event, { modId, order }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'mods.manage');
  modManager.saveOrder(order, discoverMods().map((item) => item.id));
  return discoverMods().map((item) => item.id);
});

// Update flow. The renderer owns the confirmation UI (the Core mod's update dialog,
// which shows the release notes as markdown); main reports what is available and,
// when asked, downloads and installs it.
let updateInstalling = false;
// tar.gz installs (Linux distros without deb or rpm) are updated by tarball-update.js, not electron-updater.
const tarballInstall = tarballUpdate.isTarballInstall({ packaged: app.isPackaged });

async function findUpdate() {
  if (tarballInstall) {
    return tarballUpdate.findTarballUpdate({
      repo: repoFromConfig(process.resourcesPath),
      currentVersion: app.getVersion(),
      fetchImpl: (url, init) => fetch(url, init),
    });
  }
  const result = await autoUpdater.checkForUpdates();
  if (!result) return null;
  // isUpdateAvailable also covers "the latest release is older than what's installed".
  const available = result.isUpdateAvailable ?? (result.updateInfo?.version !== app.getVersion());
  return available ? result.updateInfo : null;
}

ipcMain.handle('updates:check', async () => {
  if (!app.isPackaged) return { available: false, configured: false };
  const update = await findUpdate();
  if (!update) return { available: false };

  const repo = repoFromConfig(process.resourcesPath);
  // The raw release body is markdown. If GitHub can't be reached, fall back to the
  // updater's own notes (HTML from the releases feed, converted to markdown).
  const release = await fetchReleaseBody({ repo, version: update.version });
  return {
    available: true,
    version: update.version,
    currentVersion: app.getVersion(),
    body: release?.body || normalizeNotes(update.releaseNotes),
    bodyFormat: 'markdown',
    date: update.releaseDate || null,
    releaseUrl: release?.url || `https://github.com/${repo}/releases/tag/v${update.version}`,
  };
});

ipcMain.handle('updates:install', async () => {
  if (!app.isPackaged) return { installed: false, available: false };
  if (updateInstalling) return { installed: false, available: true, busy: true };
  // Claim the slot before the first await so a double click can't start two downloads.
  updateInstalling = true;

  const sendProgress = ({ percent, transferred, total, bytesPerSecond }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('updates:progress', { percent, transferred, total, bytesPerSecond });
    }
  };

  let version;
  try {
    const update = await findUpdate();
    if (!update) {
      updateInstalling = false;
      return { installed: false, available: false };
    }
    version = update.version;
    if (tarballInstall) {
      const installDir = path.dirname(process.execPath);
      const staging = await tarballUpdate.prepareTarballUpdate(update, { installDir, onProgress: sendProgress });
      tarballUpdate.scheduleSwap({ installDir, staging });
      setTimeout(() => app.quit(), 400); // the swap script waits for this process, then starts the new version
      return { installed: true, available: true, version };
    }
    autoUpdater.on('download-progress', sendProgress);
    await autoUpdater.downloadUpdate();
  } catch (error) {
    updateInstalling = false;
    throw error;
  } finally {
    autoUpdater.removeListener('download-progress', sendProgress);
  }
  // Give the renderer a moment to receive this result before the app quits.
  setTimeout(() => autoUpdater.quitAndInstall(true, true), 400);
  return { installed: true, available: true, version };
});

// Opens a link from rendered markdown in the OS browser (never inside the app window).
ipcMain.handle('app:openExternal', async (_event, { url }) => {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('invalid url'); }
  if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) throw new Error('only http(s) and mailto links can be opened');
  await electronShell.openExternal(parsed.href);
});

function modPermissions(modId) {
  if (typeof modId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(modId)) throw new Error('invalid mod id');
  
  // modId is already restricted to [A-Za-z0-9_-], but keep the manifest inside modsDir regardless.
  const modsDirResolved = path.resolve(modsDir);
  const manifestPath = path.resolve(modsDirResolved, modId, 'mod.json');
  if (!manifestPath.startsWith(modsDirResolved + path.sep)) {
    throw new Error(`mod '${modId}' path resolves outside mods directory`);
  }

  const manifest = readJson(manifestPath, null);
  return new Set(manifest?.permissions || []);
}

function requirePermission(modId, permission) {
  if (!modPermissions(modId).has(permission)) {
    throw new Error(`mod '${modId}' lacks permission '${permission}'`);
  }
}

function requireEnabledPermission(modId, permission) {
  requirePermission(modId, permission);
  if (!modEnabled(modId)) throw new Error(`mod '${modId}' is disabled`);
}

function modEnabled(modId) {
  if (modId === 'core') return true;
  const mod = discoverMods().find((item) => item.id === modId);
  return !!mod?.enabled;
}

const modFilesystem = createModFilesystem({
  dataDir: path.join(app.getPath('userData'), 'mod-data'),
  requireEnabled(modId) {
    if (!modEnabled(modId)) throw new Error(`mod '${modId}' is disabled`);
  },
  requirePermission(modId, permission) {
    if (!modEnabled(modId)) throw new Error(`mod '${modId}' is disabled`);
    requirePermission(modId, permission);
  },
});

for (const [operation, method] of [
  ['ensureDir', 'ensureDir'], ['readFile', 'readFile'], ['readBytes', 'readBytes'],
  ['writeFile', 'writeFile'], ['writeBytes', 'writeBytes'], ['readDir', 'readDir'],
  ['exists', 'exists'], ['resolvePath', 'resolvePath'], ['toFileUrl', 'toFileUrl'], ['removeFile', 'removeFile'],
  ['removeDir', 'removeDir'], ['move', 'move'],
]) {
  ipcMain.handle(`fs:${operation}`, (event, { modId, path: filePath, from, to, content }) => {
    const callerModId = validateModContext(event, modId);
    try {
      if (operation === 'move') return modFilesystem[method](callerModId, from, to);
      if (operation === 'writeFile' || operation === 'writeBytes') return modFilesystem[method](callerModId, filePath, content);
      return modFilesystem[method](callerModId, filePath);
    } catch (error) {
      // A missing file is a normal answer (first run, optional config). Throwing from an ipcMain handler makes
      // Electron print a stack trace for every one, so hand it to preload.js, which rethrows it in the renderer.
      if (error && error.code === 'ENOENT') return { __fsError: { code: 'ENOENT', message: error.message } };
      throw error;
    }
  });
}

// ============================================================
// Mod webviews. Electron renders these as <webview> elements in the frontend
// so CSS containment and stacking work; these IPC handlers remain the
// permission gate before the frontend creates or manages an element.
// ============================================================
// The modId comes from the payload (preload injects it) and goes through validateModContext like every
// other handler. getCallerModId alone always returned null here, so every webview call used to throw.
function requireWebviewAccess(event, modId) {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'webview.access');
  return callerModId;
}

// Webview sessions (partitions). A mod's webviews use its own session, persist:mod-<id>. The Browser's
// session, persist:browser, holds the user's sign-ins, so only the Browser mod and mods with the
// "webview.browser_session" permission may use it. webview:create records the partition it cleared, and
// will-attach-webview refuses a <webview> on any partition nobody was cleared for, so setting the
// partition attribute by hand no longer gets a mod into another mod's cookies.
// Limit: all mods share one renderer, so once a partition is cleared any page script could attach to it.
// This stops a mod from reaching a session nobody legitimately opened; it is not per-mod isolation.
// A mod may also declare its own session prefixes in mod.json ("webviewPartitions": ["persist:msg-"]), e.g.
// one session per account so each keeps its own login. A declared prefix is honoured only if it is safely
// its own: it starts with "persist:" and has a name, isn't the shared browser session or inside another
// mod's persist:mod-<id> space, and doesn't overlap a prefix any other installed mod declares.
const BROWSER_PARTITION = 'persist:browser';
const grantedPartitions = new Set();

function declaredPartitionPrefixes(mod) {
  const list = Array.isArray(mod?.webviewPartitions) ? mod.webviewPartitions : [];
  return list.filter((p) => typeof p === 'string' && /^persist:[A-Za-z0-9_.-]{2,48}$/.test(p));
}

function modOwnsPartition(modId, requested) {
  if (!/^persist:[A-Za-z0-9_.-]{3,120}$/.test(requested)) return false;
  if (requested === BROWSER_PARTITION || requested.startsWith('persist:mod-')) return false;
  const mods = discoverMods();
  const mine = declaredPartitionPrefixes(mods.find((m) => m.id === modId)).filter((p) => requested.startsWith(p));
  if (!mine.length) return false;
  const overlaps = (a, b) => a.startsWith(b) || b.startsWith(a);
  const clash = mods.some((m) => m.id !== modId && declaredPartitionPrefixes(m).some((p) => mine.some((own) => overlaps(own, p))));
  if (clash) console.warn(`[webview] mod '${modId}' declares a session prefix another mod also declares; refusing '${requested}'`);
  return !clash;
}

function resolveWebviewPartition(modId, requested) {
  const own = `persist:mod-${modId}`;
  if (requested === undefined || requested === null || requested === '' || requested === own) return own;
  if (requested === BROWSER_PARTITION && modPermissions(modId).has('webview.browser_session')) return BROWSER_PARTITION;
  if (typeof requested === 'string' && modOwnsPartition(modId, requested)) return requested;
  throw new Error(`mod '${modId}' may not use webview partition '${String(requested).slice(0, 80)}'`);
}

// ---- Site settings (needs "site.permissions"): saved permission choices and granted devices per site,
// and clearing a site's cookies/storage in a web view session the mod may use.
function requireSiteSettings(event, modId) {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'site.permissions');
  return callerModId;
}
ipcMain.handle('sitePermissions:listSites', (event, { modId }) => { requireSiteSettings(event, modId); return sitePermissions.settings.listSites(); });
ipcMain.handle('sitePermissions:getSite', (event, { modId, origin }) => { requireSiteSettings(event, modId); return sitePermissions.settings.getSite(origin); });
ipcMain.handle('sitePermissions:set', (event, { modId, origin, permission, state }) => {
  requireSiteSettings(event, modId);
  return sitePermissions.settings.setPermission(origin, permission, state);
});
ipcMain.handle('sitePermissions:revokeDevice', (event, { modId, origin, index }) => {
  requireSiteSettings(event, modId);
  return sitePermissions.settings.revokeDevice(origin, index);
});
ipcMain.handle('sitePermissions:resetSite', (event, { modId, origin }) => { requireSiteSettings(event, modId); return sitePermissions.settings.resetSite(origin); });
ipcMain.handle('sitePermissions:clearData', async (event, { modId, origin, partition }) => {
  const callerModId = requireSiteSettings(event, modId);
  const o = sitePermissions.originOf(origin);
  if (!o) throw new Error('not a web site origin');
  const ses = require('electron').session.fromPartition(resolveWebviewPartition(callerModId, partition));
  await ses.clearStorageData({ origin: o });
  await ses.clearCache();
  return true;
});

// ---- Downloads (needs "downloads") ----
function requireDownloads(event, modId) {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'downloads');
  return callerModId;
}
ipcMain.handle('downloads:list', (event, { modId }) => { requireDownloads(event, modId); return downloads.list(); });
for (const action of ['open', 'show', 'cancel', 'pause', 'resume', 'remove']) {
  ipcMain.handle(`downloads:${action}`, (event, { modId, id }) => { requireDownloads(event, modId); return downloads[action](id); });
}
ipcMain.handle('downloads:clear', (event, { modId }) => { requireDownloads(event, modId); return downloads.clear(); });

ipcMain.handle('webview:create', (event, { modId, url, partition }) => {
  const callerModId = requireWebviewAccess(event, modId);
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { throw new Error(`invalid url (received ${typeof url}: ${String(typeof url === 'object' ? JSON.stringify(url) : url).slice(0, 120)})`); }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('only http(s) URLs can be opened in a mod webview');
  }
  grantedPartitions.add(resolveWebviewPartition(callerModId, partition));
  return true;
});

ipcMain.handle('webview:close', (event, { modId }) => {
  requireWebviewAccess(event, modId);
  return true;
});

ipcMain.handle('webview:setVisible', (event, { modId }) => {
  requireWebviewAccess(event, modId);
  return true;
});

ipcMain.handle('webview:setBounds', (event, { modId }) => {
  requireWebviewAccess(event, modId);
  return true;
});

// ============================================================
// Embedded popups. When a page in a mod webview opens a real popup (window.open with
// features: OAuth/login windows, payment dialogs, "pop out" players), Chromium wants a
// separate OS window. Instead we let it create the window for real, so window.opener,
// postMessage and window.close() keep working, but host its WebContents in a native
// WebContentsView inside the app window. The renderer (public/js/popup-frame.js) draws
// the frame (title bar, close button) and reports where the view's container is; the
// view is positioned exactly over that container.
// ============================================================
const popupContents = new WeakSet();   // WebContents of embedded popups
const popups = new Map();              // id -> { view, contents, opener, onOpenerGone }
let nextPopupId = 1;

// Popup blocking, like a normal browser: a page may only open a popup shortly after the user clicked or
// typed in it, and only a few at a time, so a hostile page can't bury the app under popups.
const POPUP_GESTURE_MS = 10000;
const MAX_POPUPS_PER_OPENER = 3;
const MAX_POPUPS_TOTAL = 8;
const GESTURE_INPUT_TYPES = new Set(['mouseDown', 'mouseUp', 'keyDown', 'rawKeyDown', 'char', 'touchStart', 'touchEnd', 'gestureTap']);
const lastGestureAt = new WeakMap();   // WebContents -> time of the last click / key press in it

function trackUserGestures(contents) {
  contents.on('input-event', (_event, input) => {
    if (GESTURE_INPUT_TYPES.has(input?.type)) lastGestureAt.set(contents, Date.now());
  });
}

// Why a popup from `opener` is refused right now, or null if it may open.
function popupRefusal(opener) {
  if (Date.now() - (lastGestureAt.get(opener) || 0) > POPUP_GESTURE_MS) return 'not opened from a click or key press';
  if (popups.size >= MAX_POPUPS_TOTAL) return `${MAX_POPUPS_TOTAL} popups already open`;
  let fromOpener = 0;
  for (const popup of popups.values()) if (popup.opener === opener) fromOpener += 1;
  if (fromOpener >= MAX_POPUPS_PER_OPENER) return `this page already has ${MAX_POPUPS_PER_OPENER} popups open`;
  return null;
}

// The popup frames are drawn by the app page, so if that page reloads or crashes, the native views would
// be left behind with no frame or close button. Close them all instead.
function closeAllPopups() {
  for (const id of [...popups.keys()]) closePopup(id);
}

function sendToApp(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function closePopup(id) {
  const popup = popups.get(id);
  if (!popup) return;
  popups.delete(id);
  if (!popup.opener.isDestroyed()) popup.opener.removeListener('destroyed', popup.onOpenerGone);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.contentView.removeChildView(popup.view); } catch { /* window already torn down */ }
  }
  if (!popup.contents.isDestroyed()) popup.contents.close();
  // Last popup gone: the app page may be throttled again when it's really in the background.
  if (!popups.size && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setBackgroundThrottling(true);
  sendToApp('popup:closed', { id });
}

// `options.webContents` is the window Chromium already created for window.open. Without it (a sign-in
// page we moved out of the tab, see redirectSignInToPopup), a new view is made in the opener's session.
function embedPopup(opener, options, url) {
  let view;
  let contents;
  if (options.webContents) {
    contents = options.webContents;
    popupContents.add(contents);
    view = new WebContentsView({ webContents: contents });
  } else {
    view = new WebContentsView({
      webPreferences: { session: opener.session, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
    });
    contents = view.webContents;
    popupContents.add(contents);
  }
  view.setBackgroundColor('#ffffff');
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); // hidden until the renderer reports its frame
  // Adding a native view on top makes Electron mark the app page as hidden: it stops painting and its
  // animation frames stop, so neither the popup frame nor the popup's position (sent from a frame
  // callback in popup-frame.js) would ever show. Keep the page "visible" while any popup is open.
  mainWindow.webContents.setBackgroundThrottling(false);
  mainWindow.contentView.addChildView(view);

  const id = nextPopupId++;
  const onOpenerGone = () => closePopup(id);
  popups.set(id, { view, contents, opener, onOpenerGone });
  setupGuestContents(contents);

  const info = () => (contents.isDestroyed() ? null : { id, url: contents.getURL(), title: contents.getTitle() });
  const update = () => { const data = info(); if (data) sendToApp('popup:updated', data); };
  contents.on('page-title-updated', update);
  contents.on('did-navigate', update);
  contents.on('did-navigate-in-page', update);
  // The page called window.close(), or the renderer crashed: drop the frame.
  contents.once('destroyed', () => closePopup(id));
  contents.on('render-process-gone', () => closePopup(id));
  // Like a normal popup, it goes away with the page that opened it.
  opener.once('destroyed', onOpenerGone);

  sendToApp('popup:opened', {
    id,
    url,
    title: '',
    width: Number(options.width) || 0,
    height: Number(options.height) || 0,
    openerUrl: opener.isDestroyed() ? '' : opener.getURL(),
  });
  if (!options.webContents) contents.loadURL(url).catch(() => { /* aborted or replaced by a redirect */ });
  return contents;
}

// Many sites sign in by sending the whole tab to the identity provider (YouTube -> accounts.google.com
// with ?continue=back), not with window.open. When that happens after a click, the sign-in opens in a
// popup instead and the page stays put. Once the popup is back on the site that asked (sign-in done,
// cookies set in the shared session), the popup closes and the tab loads where it landed.
function siteOf(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return ''; }
  const labels = host.split('.');
  const shortSecondLevel = ['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'ne', 'or'];
  const n = labels.length >= 3 && labels[labels.length - 1].length === 2 && shortSecondLevel.includes(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-n).join('.');
}

function redirectSignInToPopup(opener, url, returnUrl) {
  const popupContentsForSignIn = embedPopup(opener, { width: 500, height: 680 }, url);
  const openerSite = siteOf(returnUrl);
  let reachedSite = false;
  let handedBack = false;

  const popupId = () => [...popups.entries()].find(([, p]) => p.contents === popupContentsForSignIn)?.[0];
  const handBack = () => {
    if (handedBack || popupContentsForSignIn.isDestroyed()) return;
    handedBack = true;
    const landed = popupContentsForSignIn.getURL();
    const target = landed && !isSignInUrl(landed) && siteOf(landed) === openerSite ? landed : returnUrl;
    if (!opener.isDestroyed()) opener.loadURL(target).catch(() => {});
    const id = popupId();
    if (id !== undefined) closePopup(id);
  };

  popupContentsForSignIn.on('did-navigate', (_event, landedUrl) => {
    if (siteOf(landedUrl) !== openerSite) return;
    reachedSite = true;
    if (isSignInUrl(landedUrl)) return; // still a step of the sign-in (e.g. youtube.com/signin), wait for the next page
    // Let the landing page finish (it may redirect once more), then hand it to the tab.
    const settle = () => setTimeout(handBack, 400);
    if (popupContentsForSignIn.isLoading()) popupContentsForSignIn.once('did-stop-loading', settle);
    else settle();
  });
  // Closed by hand after getting back to the site: the session is signed in, so refresh the tab.
  popupContentsForSignIn.once('destroyed', () => {
    if (!handedBack && reachedSite && !opener.isDestroyed()) opener.reload();
  });
}

// Only the app's own page may drive popup frames.
function requireAppWindow(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('popup frames are managed by the app window only');
}

ipcMain.handle('popup:setBounds', (event, { id, x, y, width, height, visible }) => {
  requireAppWindow(event);
  const popup = popups.get(id);
  if (!popup) return false;
  const zoom = mainWindow.webContents.getZoomFactor() || 1;
  const n = (v) => Math.max(0, Math.round((Number(v) || 0) * zoom));
  popup.view.setBounds(visible === false
    ? { x: 0, y: 0, width: 0, height: 0 }
    : { x: n(x), y: n(y), width: n(width), height: n(height) });
  return true;
});

ipcMain.handle('popup:close', (event, { id }) => {
  requireAppWindow(event);
  closePopup(id);
  return true;
});

ipcMain.handle('popup:focus', (event, { id }) => {
  requireAppWindow(event);
  const popup = popups.get(id);
  if (!popup) return false;
  // Re-adding moves the view to the top of the native stack.
  mainWindow.contentView.addChildView(popup.view);
  popup.contents.focus();
  return true;
});

ipcMain.handle('popup:reload', (event, { id }) => {
  requireAppWindow(event);
  popups.get(id)?.contents.reload();
  return true;
});

function createWindow() {
  // After a live-reload restart, come back where the window was, without stealing focus from the editor.
  const quietRestart = liveReload && process.env.MODAPP_DEV_RESTART === '1';
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    ...devBounds(),
    show: !quietRestart,
    title: 'modapp',
    icon: defaultIconPath,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  if (quietRestart) mainWindow.once('ready-to-show', () => mainWindow?.showInactive());
  applyAppIcon();

  // ?dev=live lets the page remember its open tab; ?tab= is the tab that was open before a restart.
  mainWindow.loadFile(path.join(__dirname, '..', 'public', 'index.html'),
    liveReload ? { query: { dev: 'live', tab: process.env.MODAPP_DEV_TAB || '' } } : undefined);

  // Popup frames live in the app page; a reload or crash there would orphan the native popup views.
  mainWindow.webContents.on('did-navigate', closeAllPopups);
  mainWindow.webContents.on('render-process-gone', closeAllPopups);

  mainWindow.on('closed', () => {
    popups.clear();
    mainWindow = null;
  });
}

// Test switch: PowerShell> $env:MODAPP_NO_GPU=1; npm start   (rules out GPU/hardware-decode playback problems)
if (process.env.MODAPP_NO_GPU) app.disableHardwareAcceleration();

// Electron's default user agent contains "Electron/x" and sites (Spotify, Google) treat that as an unknown or
// mobile browser. Report a normal desktop Chrome for the current OS and Chromium version instead.
function desktopUserAgent() {
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
    : 'X11; Linux x86_64';
  const major = process.versions.chrome.split('.')[0];
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// ---- Google sign-in ----
// Google refuses to sign in from embedded Chromium ("This browser or app may not be secure"): it reads the
// browser's identity from the user agent and the Client Hints brand list (Sec-CH-UA, navigator.userAgentData),
// which in Electron says "Chromium" without "Google Chrome". Firefox is allowed and sends no Client Hints, so
// on Google's sign-in host only, web views identify as a current Firefox: Firefox user agent, no Sec-CH-UA*
// headers. Everything else on the web still sees the normal desktop Chrome identity above.
// Google may change its checks at any time; if sign-in stops working, this is the place to look.
const GOOGLE_SIGN_IN_HOSTS = ['accounts.google.com'];

function isGoogleSignIn(url) {
  try { return GOOGLE_SIGN_IN_HOSTS.includes(new URL(url).hostname.toLowerCase()); } catch { return false; }
}

// A current Firefox version, worked out from the date (Firefox ships every 4 weeks; 133 was 2024-11-26),
// one behind to never claim a release that doesn't exist yet.
function firefoxUserAgent() {
  const releases = Math.floor((Date.now() - Date.UTC(2024, 10, 26)) / (28 * 24 * 3600 * 1000));
  const version = Math.max(133, 133 + releases - 1);
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10.15'
    : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}; rv:${version}.0) Gecko/20100101 Firefox/${version}.0`;
}

const googleSignInSessions = new WeakSet();
function useFirefoxIdentityForGoogleSignIn(contents) {
  const ses = contents.session;
  if (!googleSignInSessions.has(ses)) {
    googleSignInSessions.add(ses);
    const urls = GOOGLE_SIGN_IN_HOSTS.map((host) => `https://${host}/*`);
    ses.webRequest.onBeforeSendHeaders({ urls }, (details, callback) => {
      const requestHeaders = {};
      for (const [name, value] of Object.entries(details.requestHeaders)) {
        if (/^sec-ch-ua/i.test(name)) continue;
        requestHeaders[name] = value;
      }
      for (const name of Object.keys(requestHeaders)) if (/^user-agent$/i.test(name)) delete requestHeaders[name];
      requestHeaders['User-Agent'] = firefoxUserAgent();
      callback({ requestHeaders });
    });
  }
  // The page's own navigator.userAgent follows the tab: Firefox while it's on Google's sign-in, Chrome elsewhere.
  contents.on('did-start-navigation', (_event, details) => {
    if (details.isMainFrame === false || details.isSameDocument) return;
    const google = isGoogleSignIn(details.url);
    const wanted = google ? firefoxUserAgent() : desktopUserAgent();
    if (contents.getUserAgent() !== wanted) contents.setUserAgent(wanted);
  });
}

// Right-click menu for the app window and every webview, in place of the menu bar.
function attachContextMenu(contents) {
  contents.on('context-menu', (_event, params) => {
    const { editFlags } = params;
    const isWebview = contents.getType() === 'webview' || popupContents.has(contents);
    const items = [];

    if (params.linkURL) {
      if (isWebview && /^https?:/i.test(params.linkURL)) {
        items.push({ label: 'Open link in new tab', click: () => guestBrowsing.requestOpen(contents, params.linkURL, 'background-tab') });
      }
      items.push({ label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) }, { type: 'separator' });
    }
    if (params.isEditable) {
      items.push(
        { role: 'undo', enabled: editFlags.canUndo },
        { role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: editFlags.canCut },
      );
    }
    if (params.isEditable || params.selectionText) items.push({ role: 'copy', enabled: editFlags.canCopy });
    if (params.isEditable) items.push({ role: 'paste', enabled: editFlags.canPaste });
    items.push({ role: 'selectAll' });

    if (isWebview) {
      const history = contents.navigationHistory;
      items.push(
        { type: 'separator' },
        { label: 'Back', enabled: history.canGoBack(), click: () => history.goBack() },
        { label: 'Forward', enabled: history.canGoForward(), click: () => history.goForward() },
        { label: 'Reload', click: () => contents.reload() },
      );
    }
    if (isDev) {
      items.push({ type: 'separator' }, { label: 'Inspect element', click: () => contents.inspectElement(params.x, params.y) });
    }

    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(contents.hostWebContents || contents) || undefined });
  });
}

app.on('web-contents-created', (_event, contents) => {
  attachContextMenu(contents);
  if (contents.getType() === 'window') {
    // The app window enables <webview>. Never let a webview be attached with Node access or its own
    // preload, and only allow http(s) pages; keep the app window itself on the app's own page.
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      delete webPreferences.preload;
      delete webPreferences.preloadURL;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
      if (!/^https?:/i.test(String(params.src || ''))) { event.preventDefault(); return; }
      // Only sessions webview:create cleared (see resolveWebviewPartition). An empty partition would be the
      // app window's own session, which is never handed out.
      const partition = String(params.partition || '');
      if (!grantedPartitions.has(partition)) {
        console.warn(`[webview] blocked a webview on partition '${partition.slice(0, 80)}': no mod was cleared to use it`);
        event.preventDefault();
      }
    });
    // Embedded popups also report as 'window' and are only marked after this runs, so these checks are
    // made when the event fires; embedPopup installs the popup's own window-open handler over this one.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, url) => {
      if (popupContents.has(contents)) return;
      if (url !== contents.getURL()) event.preventDefault();
    });
    return;
  }
  if (contents.getType() !== 'webview') return;
  setupGuestContents(contents);
});

// Sign-in pages: identity providers' own hosts, and any address whose path says it's a login/OAuth step.
// These open as popups even when the page asked for a plain new tab, because sign-in flows rely on the
// opener (window.opener / postMessage) to hand the result back.
const SIGN_IN_HOSTS = [
  'accounts.google.com', 'appleid.apple.com', 'idmsa.apple.com',
  'login.microsoftonline.com', 'login.microsoft.com', 'login.live.com', 'account.live.com',
  'login.yahoo.com', 'accounts.spotify.com', 'id.twitch.tv', 'accounts.firefox.com',
  'oauth.vk.com', 'access.line.me', 'auth.atlassian.com',
];
const SIGN_IN_HOST_SUFFIXES = ['.okta.com', '.auth0.com', '.onelogin.com', '.b2clogin.com'];
const SIGN_IN_SUBDOMAINS = ['accounts', 'account', 'login', 'signin', 'auth', 'sso', 'oauth', 'identity', 'id'];
// A whole path segment (lowercase, as sign-in endpoints are), optionally with a file extension:
// /login, /oauth2/authorize, /dialog/oauth, /signin/v2. Words inside titles (/how-to-login) don't count.
const SIGN_IN_SEGMENT = /^(oauth2?|openid|openid-connect|sso|saml2?|authorize|signin|sign-in|sign_in|login|log-in|logon|auth)(\.[a-z]+)?$/;

function isSignInUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  const host = parsed.hostname.toLowerCase();
  if (SIGN_IN_HOSTS.includes(host) || SIGN_IN_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  // accounts.youtube.com, login.example.com, auth.example.com, ...
  if (host.split('.').length >= 3 && SIGN_IN_SUBDOMAINS.includes(host.split('.')[0])) return true;
  if (parsed.pathname.split('/').some((segment) => SIGN_IN_SEGMENT.test(segment))) return true;
  // OAuth requests carry these in the query whatever the path is.
  return ['client_id', 'redirect_uri', 'response_type'].filter((key) => parsed.searchParams.has(key)).length >= 2;
}

// Rules shared by mod webviews and the popups they open.
function setupGuestContents(contents) {
  contents.setUserAgent(desktopUserAgent());
  useFirefoxIdentityForGoogleSignIn(contents);
  // Camera/mic/location/... prompts, USB/serial/HID/Bluetooth pickers, screen sharing (site-permissions.js).
  sitePermissions.attach(contents);
  // New-tab requests and browser shortcuts handed to the app page (guest-browsing.js); downloads.
  guestBrowsing.attach(contents);
  downloads.attach(contents);
  trackUserGestures(contents);

  // Debug aid: PowerShell> $env:MODAPP_DEBUG_WEBVIEW=1; npm start
  // Prints webview errors, DRM/licence requests and failed HTTP requests to this terminal.
  if (process.env.MODAPP_DEBUG_WEBVIEW) {
    contents.on('console-message', (event, level, message) => {
      const lvl = event.level ?? level;
      const msg = String(event.message ?? message);
      if (lvl === 'error' || lvl === 3 || /drm|eme|widevine|licen[sc]e|keysystem|mediakeys/i.test(msg)) {
        console.log('[webview console]', lvl, msg.slice(0, 400));
      }
    });
    contents.session.webRequest.onCompleted({ urls: ['*://*/*'] }, (details) => {
      const drm = /licen[sc]e|widevine|drm|playready/i.test(details.url);
      if ((details.statusCode >= 400 && !/sessions\/current/.test(details.url)) || drm) {
        console.log('[webview http]', details.statusCode, details.method, details.url.slice(0, 200));
      }
    });
    contents.on('media-started-playing', () => console.log('[webview] media started'));
    contents.on('media-paused', () => console.log('[webview] media paused'));
  }
  // Webviews only ever show http(s) pages.
  const httpOnly = (event, url) => { if (!/^https?:/i.test(url)) event.preventDefault(); };
  contents.on('will-navigate', httpOnly);

  // A click that sends this page to another site's sign-in page: show that in a popup instead.
  contents.on('will-navigate', (event, url) => {
    if (event.defaultPrevented || popupContents.has(contents) || !mainWindow || mainWindow.isDestroyed()) return;
    const from = contents.getURL();
    if (!/^https?:/i.test(from) || isSignInUrl(from) || !isSignInUrl(url)) return;
    if (siteOf(url) === siteOf(from)) return; // the site's own login page: nothing to hand back
    const refusal = popupRefusal(contents);
    if (refusal) return; // no click (an automatic redirect) or too many popups: let it navigate as usual
    event.preventDefault();
    redirectSignInToPopup(contents, url, from);
  });
  contents.on('will-redirect', httpOnly);

  // New windows. Real popups (window.open with a size), sign-in pages (however they were opened) and
  // script-made blank windows are embedded in a frame inside the app, so the page that opened them can
  // still talk to them and finish signing you in. Plain new tabs (target=_blank, middle click) of
  // ordinary pages load in the same view, as before.
  contents.setWindowOpenHandler(({ url, disposition }) => {
    if (!/^https?:/i.test(url) && url !== 'about:blank') return { action: 'deny' };
    const asPopup = disposition === 'new-window' || url === 'about:blank' || isSignInUrl(url);
    if (asPopup && mainWindow && !mainWindow.isDestroyed()) {
      // Site settings → Pop-ups: Block.
      if (sitePermissions.popupsBlocked(contents)) {
        console.warn(`[popup] blocked a popup to ${url.slice(0, 120)}: pop-ups are blocked for this site`);
        return { action: 'deny' };
      }
      const refusal = popupRefusal(contents);
      if (refusal) {
        console.warn(`[popup] blocked a popup to ${url.slice(0, 120)}: ${refusal}`);
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        createWindow: (options) => embedPopup(contents, options, url),
      };
    }
    // A new tab: the web view's mod decides (the Browser opens a tab); otherwise it loads in place.
    guestBrowsing.requestOpen(contents, url, disposition === 'background-tab' ? 'background-tab' : 'foreground-tab');
    return { action: 'deny' };
  });
}

app.whenReady().then(async () => {
  if (!gotInstanceLock) return; // another copy is running and got our arguments
  // `app.components` (the Chromium component updater used to load an
  // external Widevine CDM) only exists on Widevine-enabled Electron
  // builds such as the castlabs fork (castlabs/electron-releases).
  // On vanilla/stock Electron this API doesn't exist -- calling it
  // unconditionally crashes app startup with an UnhandledPromiseRejection
  // before the window is ever created. Guard it so the app still runs
  // (without DRM/Widevine playback) on stock Electron, and still gets
  // full Widevine support automatically if you later switch back to the
  // castlabs build.
  if (components && typeof components.whenReady === 'function') {
    const cdmVersion = () => components.status()?.[components.WIDEVINE_CDM_ID]?.version;
    // components.status() is empty until whenReady() resolves, even when the CDM is already on disk, so it can't
    // tell a first install from a normal start. The component updater's marker file in userData can.
    const hadCdm = fs.existsSync(path.join(app.getPath('userData'), 'WidevineCdm', 'latest-component-updated-widevine-cdm'));
    let cdmReady = false;
    try {
      await components.whenReady();
      cdmReady = true;
      console.log('components ready:', components.status());
    } catch (err) {
      // e.g. offline at first launch: the CDM download fails. Open the app anyway (DRM playback stays off until a
      // later start succeeds) rather than leaving a windowless process behind.
      console.warn('[widevine] CDM not available:', err?.message || err);
    }
    // On Linux a CDM that was just installed for the first time can't be used until the app restarts
    // (sandboxing), so DRM sites would fail on the very first run. Relaunch once to pick it up.
    if (process.platform === 'linux' && cdmReady && !hadCdm && cdmVersion()) {
      console.log('[widevine] CDM installed for the first time; relaunching so Linux can load it');
      // The relaunched process inherits our environment; with CHROME_DESKTOP (which Electron sets on itself) present,
      // its zygote crashes at startup on some systems, so the app would just vanish instead of coming back.
      delete process.env.CHROME_DESKTOP;
      app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : undefined);
      app.exit(0);
      return;
    }
  } else {
    console.warn(
      '[widevine] app.components is not available on this Electron build. ' +
      'This means you are on vanilla/stock Electron, not a Widevine-enabled ' +
      'build (e.g. castlabs/electron-releases). DRM-gated sites like Spotify ' +
      'will load but will not be able to play audio ' +
      '(EMEError: Platform does not support navigator.requestMediaKeySystemAccess).'
    );
  }
  // No menu bar. Windows/Linux get none; macOS can't drop its top bar, so keep a minimal one
  // (it is also what makes Cmd+C/V work there).
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }])
    : null);
  createWindow();
  startLiveReload();
  applyDeveloperSettings({ ...defaultSettings, ...readJson(settingsPath, {}) });
  // modapp:// links: one this launch was opened with waits until the page (and its mods) have loaded.
  registerProtocol();
  if (ownsLinks) handleLink(linkFromArgv(process.argv));
  mainWindow.webContents.once('did-finish-load', () => setTimeout(linksAreReady, 500));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

const notificationTimes = new Map();

// Mod context tracking: maps frame IDs to mod IDs
// This ensures mods can only use their own ID for API calls
const modContexts = new Map(); // frameId -> modId

function getCallerModId(event) {
  // Get the frame ID from the IPC event
  const frameId = event?.frameId || event?.sender?.frameId;
  if (!frameId) return null;
  
  // Look up which mod this frame belongs to
  return modContexts.get(frameId) || null;
}

function validateModContext(event, requestedModId) {
  const callerModId = getCallerModId(event);

  // If we can determine the caller's mod from frame context, validate it matches
  if (callerModId) {
    // Ensure the requested modId matches the caller's modId
    if (callerModId !== requestedModId) {
      throw new Error(`mod '${callerModId}' cannot impersonate mod '${requestedModId}'`);
    }
    return callerModId;
  }

  // If frame context is not available (all mods in same renderer), trust the modId from payload
  // The preload script injects the currentModId into all API calls
  if (!requestedModId) {
    throw new Error('cannot determine caller mod context');
  }

  return requestedModId;
}

ipcMain.handle('shell:run', (event, { modId, command, cwd = '' }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'shell.run');
  if (typeof command !== 'string' || !command.trim() || Buffer.byteLength(command) > 64 * 1024) {
    throw new Error('shell.run needs a non-empty command smaller than 64 KiB');
  }
  const workingDirectory = modFilesystem.resolvePath(callerModId, cwd || '');
  fs.mkdirSync(workingDirectory, { recursive: true });
  const executable = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
  // On Windows, cmd /s /c "<command>" with verbatim arguments is the only way to keep inner quotes intact;
  // without it Node re-quotes the argument and cmd sees backslash-escaped quotes it doesn't understand.
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command];
  return new Promise((resolve) => {
    execFile(executable, args, {
    cwd: workingDirectory,
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    windowsVerbatimArguments: process.platform === 'win32',
  }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        timedOut: error?.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
    });
  });
});

// ---- net.fetch: public internet only ----
const MAX_FETCH_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)   // carrier-grade NAT
      || (a === 169 && b === 254)             // link-local + cloud metadata
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0)
      || a >= 224;                            // multicast / reserved
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (dotted) return isPrivateAddress(dotted[1]);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower); // how URL normalizes IPv4-mapped addresses
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return true; // not an IP address: treat as unsafe
}

async function assertPublicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase(); // URL keeps brackets around IPv6 hosts
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new Error('fetch to localhost/internal addresses not allowed');
  }
  const addresses = net.isIP(host) ? [{ address: host }] : await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('fetch to private/internal network addresses not allowed');
  }
}

// Redirects are followed by hand so every hop is checked, not just the first URL.
// (A DNS answer can still change between this check and the request; this blocks the common cases.)
async function fetchPublic(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('fetch_url: url must be http(s)');
    await assertPublicHost(current.hostname);
    const response = await fetch(current, { signal: AbortSignal.timeout(20000), redirect: 'manual' });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new Error('too many redirects');
}

async function readLimited(response, limit) {
  const tooLarge = () => new Error('response is too large (max 1 MiB)');
  if (Number(response.headers.get('content-length')) > limit) throw tooLarge();
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > limit) throw tooLarge(); // leaving the loop cancels the download
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

ipcMain.handle('net:fetch', async (event, { modId, url }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'net.fetch');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid URL'); }

  const response = await fetchPublic(parsed);
  const bytes = await readLimited(response, MAX_FETCH_BYTES);
  return {
    code: response.ok ? 0 : response.status,
    stdout: bytes.toString('utf8'),
    stderr: response.ok ? '' : response.statusText,
    timedOut: false,
  };
});

ipcMain.handle('notifications:send', (event, { modId, title, body }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'notifications.send');
  if (typeof title !== 'string' || !title.trim()) throw new Error('notification title must not be empty');
  if (title.length > 500 || String(body || '').length > 500) throw new Error('notification title/body is too long');
  const now = Date.now();
  const recent = (notificationTimes.get(callerModId) || []).filter((timestamp) => now - timestamp < 60000);
  if (recent.length >= 10) throw new Error(`mod '${callerModId}' is sending notifications too fast (max 10/min)`);
  recent.push(now);
  notificationTimes.set(callerModId, recent);
  if (!Notification.isSupported()) throw new Error('OS notifications are not supported');
  new Notification({ title, body: String(body || '') }).show();
});

ipcMain.handle('dialog:pickFolder', async (event, { modId, title, defaultDir }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'dialog.pick');
  
  // Validate defaultDir doesn't contain traversal or null bytes
  if (defaultDir) {
    if (typeof defaultDir !== 'string') throw new Error('defaultDir must be a string');
    if (defaultDir.includes('\0')) throw new Error('defaultDir contains null bytes');
    if (defaultDir.includes('..')) throw new Error('defaultDir contains path traversal');
  }
  
  const result = await dialog.showOpenDialog(mainWindow, {
    title: title || undefined,
    defaultPath: defaultDir || undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  
  // Validate returned path
  if (!result.canceled && result.filePaths[0]) {
    const selectedPath = result.filePaths[0];
    if (typeof selectedPath !== 'string' || selectedPath.includes('\0')) {
      throw new Error('invalid file path selected');
    }
  }
  
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle('dialog:pickFiles', async (event, { modId, title, defaultDir, multiple }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'dialog.pick');
  
  // Validate defaultDir
  if (defaultDir) {
    if (typeof defaultDir !== 'string') throw new Error('defaultDir must be a string');
    if (defaultDir.includes('\0')) throw new Error('defaultDir contains null bytes');
    if (defaultDir.includes('..')) throw new Error('defaultDir contains path traversal');
  }
  
  const result = await dialog.showOpenDialog(mainWindow, {
    title: title || undefined,
    defaultPath: defaultDir || undefined,
    properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
  });
  
  // Validate returned paths
  if (!result.canceled && result.filePaths) {
    for (const filePath of result.filePaths) {
      if (typeof filePath !== 'string' || filePath.includes('\0')) {
        throw new Error('invalid file path selected');
      }
    }
  }
  
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('dialog:pickSaveFile', async (event, { modId, title, defaultDir, defaultName }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'dialog.pick');
  
  // Validate defaultDir and defaultName
  if (defaultDir) {
    if (typeof defaultDir !== 'string') throw new Error('defaultDir must be a string');
    if (defaultDir.includes('\0')) throw new Error('defaultDir contains null bytes');
    if (defaultDir.includes('..')) throw new Error('defaultDir contains path traversal');
  }
  if (defaultName) {
    if (typeof defaultName !== 'string') throw new Error('defaultName must be a string');
    if (defaultName.includes('\0')) throw new Error('defaultName contains null bytes');
    if (defaultName.includes('/') || defaultName.includes('\\')) throw new Error('defaultName contains path separators');
  }
  
  const result = await dialog.showSaveDialog(mainWindow, {
    title: title || undefined,
    defaultPath: defaultDir && defaultName ? path.join(defaultDir, defaultName) : (defaultDir || defaultName || undefined),
  });
  
  // Validate returned path
  if (!result.canceled && result.filePath) {
    if (typeof result.filePath !== 'string' || result.filePath.includes('\0')) {
      throw new Error('invalid file path selected');
    }
  }
  
  return result.canceled ? null : result.filePath || null;
});

const ptySessions = new Map();
// Terminals (and anything a mod runs in one, like a local server) end with the app instead of being left behind.
app.on('before-quit', () => {
  for (const { terminal } of ptySessions.values()) { try { terminal.kill(); } catch { /* already gone */ } }
  ptySessions.clear();
});

function availableShells() {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || 'C:\\Windows';
    const candidates = [
      { id: 'powershell', label: 'Windows PowerShell', path: path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') },
      { id: 'cmd', label: 'Command Prompt', path: process.env.ComSpec || path.join(root, 'System32', 'cmd.exe') },
    ];
    if (process.env.ProgramFiles) {
      candidates.unshift({ id: 'pwsh', label: 'PowerShell 7', path: path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe') });
    }
    return candidates.filter((item) => fs.existsSync(item.path)).map((item) => ({ ...item, args: [] }));
  }
  return [...new Set([process.env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh'].filter(Boolean))]
    .filter((shellPath) => fs.existsSync(shellPath) && !shellPath.endsWith('/nologin') && !shellPath.endsWith('/false'))
    .map((shellPath) => ({ id: shellPath, label: path.basename(shellPath), path: shellPath, args: [] }));
}

function ptySessionKey(modId, session) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9]{16,64}$/.test(session)) throw new Error('invalid terminal session id');
  return `${modId}:${session}`;
}

// The terminal inherits the app's environment minus anything that looks like a credential.
const SENSITIVE_ENV = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIALS?|PRIVATE|API_?KEY|ACCESS_?KEY|AUTH)(_|$)|^(AWS|AZURE|GCP|GOOGLE_APPLICATION|GITHUB|GITLAB|NPM|SSH|GPG)_|_KEY$/i;

function terminalEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SENSITIVE_ENV.test(key)) continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  // Electron sets CHROME_DESKTOP on itself; an Electron/Chromium app started from this terminal would inherit it,
  // and on some Linux systems (timeOS) its zygote then crashes at startup ("Zygote process exited prematurely").
  delete env.CHROME_DESKTOP;
  return env;
}

ipcMain.handle('pty:listShells', (event, { modId }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'pty.access');
  return availableShells().map(({ id, label }) => ({ id, label }));
});

ipcMain.handle('pty:spawn', (event, { modId, session, shellId, cols, rows, cwd, workspace }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'pty.access');
  const key = ptySessionKey(callerModId, session);
  if (ptySessions.has(key)) throw new Error('terminal session already exists');
  if ([...ptySessions.keys()].filter((existing) => existing.startsWith(`${callerModId}:`)).length >= 16) {
    throw new Error('too many open terminal sessions');
  }
  const shell = availableShells().find((item) => item.id === shellId) || availableShells()[0];
  if (!shell) throw new Error('no supported shell was found');
  // A terminal can start inside a folder the mod was granted (workspace: { id, path }), e.g. an editor's
  // project folder; otherwise it starts in the mod's own data folder.
  let workingDirectory;
  if (workspace && typeof workspace === 'object' && typeof workspace.id === 'string') {
    requireEnabledPermission(callerModId, 'workspace.access');
    workingDirectory = workspaceAccess.cwdFor(callerModId, workspace.id, typeof workspace.path === 'string' ? workspace.path : '');
  } else {
    workingDirectory = modFilesystem.resolvePath(callerModId, cwd || '');
    fs.mkdirSync(workingDirectory, { recursive: true });
  }

  const env = terminalEnvironment();

  const terminal = pty.spawn(shell.path, shell.args, {
    name: 'xterm-256color',
    cols: Math.max(1, Math.min(500, Number(cols) || 80)),
    rows: Math.max(1, Math.min(300, Number(rows) || 24)),
    cwd: workingDirectory,
    env,
  });
  ptySessions.set(key, { modId: callerModId, session, terminal });
  terminal.onData((data) => mainWindow?.webContents.send('pty:data', { modId: callerModId, session, data }));
  terminal.onExit(({ exitCode }) => {
    ptySessions.delete(key);
    mainWindow?.webContents.send('pty:exit', { modId: callerModId, session, exitCode });
  });
  return shell.label;
});

ipcMain.handle('pty:write', (event, { modId, session, data }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'pty.access');
  const entry = ptySessions.get(ptySessionKey(callerModId, session));
  if (entry && typeof data === 'string' && Buffer.byteLength(data) <= 64 * 1024) entry.terminal.write(data);
});

ipcMain.handle('pty:resize', (event, { modId, session, cols, rows }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'pty.access');
  const entry = ptySessions.get(ptySessionKey(callerModId, session));
  if (entry) entry.terminal.resize(Math.max(1, Math.min(500, Number(cols) || 80)), Math.max(1, Math.min(300, Number(rows) || 24)));
});

ipcMain.handle('pty:kill', (event, { modId, session }) => {
  const callerModId = validateModContext(event, modId);
  requireEnabledPermission(callerModId, 'pty.access');
  const key = ptySessionKey(callerModId, session);
  ptySessions.get(key)?.terminal.kill();
  ptySessions.delete(key);
});

app.on('before-quit', () => {
  for (const { terminal } of ptySessions.values()) terminal.kill();
  ptySessions.clear();
});
