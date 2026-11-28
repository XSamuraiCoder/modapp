// Workspace folders: file access for mods (an editor, a file manager...) to folders YOU pick.
//
// Mods normally only see their own data folder. With the "workspace.access" permission a mod can ask you to
// pick a folder in the system dialog; that folder (and everything under it) is then granted to that mod,
// remembered across restarts (workspace-grants.json), and can be forgotten again. Every call names a granted
// folder by id plus a path relative to it; paths can't leave the folder, not even through links.
//
// Besides read / write / list / rename / delete (to the Recycle Bin / Trash), it offers what an editor needs:
// a file list for quick open, find in files, change notifications and running git (git only, no shell).
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');

const MAX_READ = 50 * 1024 * 1024;          // bytes; bigger files aren't opened in an editor
const SEARCH_MAX_FILE = 2 * 1024 * 1024;    // find in files skips bigger files
const LIST_MAX = 50000;                      // files listed for quick open
const DEFAULT_EXCLUDES = ['.git', 'node_modules', '.hg', '.svn', '.DS_Store', 'Thumbs.db'];
const GRANTS_MAX = 30;

function createWorkspaceAccess({ userDataDir, getMainWindow, dialog, shell, ipcMain, validateModContext, requireEnabledPermission }) {
  const grantsPath = path.join(userDataDir, 'workspace-grants.json');
  let grants = {};
  try { grants = JSON.parse(fs.readFileSync(grantsPath, 'utf8')) || {}; } catch { grants = {}; }
  const saveGrants = () => {
    try {
      const temp = `${grantsPath}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(grants, null, 2));
      fs.renameSync(temp, grantsPath);
    } catch (error) { console.warn('[workspace] could not save grants:', error.message); }
  };
  const newId = () => require('crypto').randomBytes(8).toString('hex');

  function caller(event, modId) {
    const id = validateModContext(event, modId);
    requireEnabledPermission(id, 'workspace.access');
    return id;
  }

  function grantFor(modId, id) {
    const grant = (grants[modId] || []).find((g) => g.id === id);
    if (!grant) throw new Error('that folder is not open (pick it again)');
    if (!fs.existsSync(grant.path)) throw new Error(`the folder ${grant.path} no longer exists`);
    return grant;
  }

  // Absolute path for `rel` inside the granted folder; throws if it would leave it.
  function resolveIn(grant, rel = '') {
    if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('invalid path');
    if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new Error('paths are relative to the open folder');
    const root = path.resolve(grant.path);
    const target = path.resolve(root, rel);
    const within = (base, p) => p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
    if (!within(root, target)) throw new Error('path leaves the open folder');
    // Links inside the folder must not lead outside it.
    let real = target;
    try { real = fs.realpathSync(target); } catch {
      try { real = path.join(fs.realpathSync(path.dirname(target)), path.basename(target)); } catch { /* new path */ }
    }
    let realRoot = root;
    try { realRoot = fs.realpathSync(root); } catch { /* ok */ }
    if (!within(realRoot, real)) throw new Error('path leaves the open folder');
    return target;
  }
  const relOf = (grant, abs) => path.relative(path.resolve(grant.path), abs).split(path.sep).join('/');

  const isBinary = (buffer) => {
    const n = Math.min(buffer.length, 8000);
    for (let i = 0; i < n; i++) if (buffer[i] === 0) return true;
    return false;
  };

  // ---- grants ----
  ipcMain.handle('workspace:pick', async (event, { modId, title }) => {
    const m = caller(event, modId);
    const win = getMainWindow();
    const result = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, {
      title: typeof title === 'string' && title ? title.slice(0, 120) : 'Open Folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    const folder = path.resolve(result.filePaths[0]);
    const list = (grants[m] ||= []);
    let grant = list.find((g) => path.resolve(g.path) === folder);
    if (!grant) {
      grant = { id: newId(), path: folder, name: path.basename(folder) || folder };
      list.push(grant);
      if (list.length > GRANTS_MAX) list.splice(0, list.length - GRANTS_MAX);
    }
    grant.lastOpened = Date.now();
    saveGrants();
    return { ...grant };
  });
  ipcMain.handle('workspace:list', (event, { modId }) => {
    const m = caller(event, modId);
    return (grants[m] || []).map((g) => ({ ...g, exists: fs.existsSync(g.path) }));
  });
  ipcMain.handle('workspace:forget', (event, { modId, id }) => {
    const m = caller(event, modId);
    stopWatch(m, id);
    grants[m] = (grants[m] || []).filter((g) => g.id !== id);
    saveGrants();
    return true;
  });
  ipcMain.handle('workspace:touch', (event, { modId, id }) => {
    const m = caller(event, modId);
    const g = grantFor(m, id);
    g.lastOpened = Date.now();
    saveGrants();
    return true;
  });

  // ---- files ----
  ipcMain.handle('workspace:readDir', async (event, { modId, id, path: rel }) => {
    const g = grantFor(caller(event, modId), id);
    const dir = resolveIn(g, rel);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      let type = e.isDirectory() ? 'dir' : e.isFile() ? 'file' : e.isSymbolicLink() ? 'link' : 'other';
      if (type === 'link') {
        try { type = (await fsp.stat(path.join(dir, e.name))).isDirectory() ? 'dir' : 'file'; } catch { type = 'file'; }
      }
      out.push({ name: e.name, type });
    }
    return out;
  });
  ipcMain.handle('workspace:stat', async (event, { modId, id, path: rel }) => {
    const g = grantFor(caller(event, modId), id);
    try {
      const s = await fsp.stat(resolveIn(g, rel));
      return { exists: true, type: s.isDirectory() ? 'dir' : 'file', size: s.size, mtime: s.mtimeMs };
    } catch { return { exists: false }; }
  });
  ipcMain.handle('workspace:readFile', async (event, { modId, id, path: rel, encoding = 'utf8' }) => {
    const g = grantFor(caller(event, modId), id);
    const file = resolveIn(g, rel);
    const s = await fsp.stat(file);
    if (s.size > MAX_READ) return { tooLarge: true, size: s.size, mtime: s.mtimeMs };
    const buffer = await fsp.readFile(file);
    if (encoding === 'base64') return { content: buffer.toString('base64'), size: s.size, mtime: s.mtimeMs };
    if (isBinary(buffer)) return { binary: true, size: s.size, mtime: s.mtimeMs };
    let text = buffer.toString('utf8');
    const bom = text.charCodeAt(0) === 0xfeff;
    if (bom) text = text.slice(1);
    return { content: text, size: s.size, mtime: s.mtimeMs, bom, eol: /\r\n/.test(text) ? 'crlf' : 'lf' };
  });
  ipcMain.handle('workspace:writeFile', async (event, { modId, id, path: rel, content, encoding = 'utf8', bom = false }) => {
    const g = grantFor(caller(event, modId), id);
    const file = resolveIn(g, rel);
    if (typeof content !== 'string') throw new Error('content must be a string');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const data = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from((bom ? '﻿' : '') + content, 'utf8');
    await fsp.writeFile(file, data);
    const s = await fsp.stat(file);
    return { size: s.size, mtime: s.mtimeMs };
  });
  ipcMain.handle('workspace:mkdir', async (event, { modId, id, path: rel }) => {
    const g = grantFor(caller(event, modId), id);
    await fsp.mkdir(resolveIn(g, rel), { recursive: true });
    return true;
  });
  ipcMain.handle('workspace:rename', async (event, { modId, id, from, to }) => {
    const g = grantFor(caller(event, modId), id);
    const a = resolveIn(g, from);
    const b = resolveIn(g, to);
    if (fs.existsSync(b) && a.toLowerCase() !== b.toLowerCase()) throw new Error(`${to} already exists`);
    await fsp.mkdir(path.dirname(b), { recursive: true });
    await fsp.rename(a, b);
    return true;
  });
  ipcMain.handle('workspace:copy', async (event, { modId, id, from, to }) => {
    const g = grantFor(caller(event, modId), id);
    const a = resolveIn(g, from);
    const b = resolveIn(g, to);
    if (fs.existsSync(b)) throw new Error(`${to} already exists`);
    await fsp.cp(a, b, { recursive: true, errorOnExist: true });
    return true;
  });
  // Deleting moves to the Recycle Bin / Trash, like an editor's Delete.
  ipcMain.handle('workspace:delete', async (event, { modId, id, path: rel }) => {
    const g = grantFor(caller(event, modId), id);
    const target = resolveIn(g, rel);
    if (target === path.resolve(g.path)) throw new Error('the open folder itself can\'t be deleted here');
    await shell.trashItem(target);
    return true;
  });
  ipcMain.handle('workspace:absolutePath', (event, { modId, id, path: rel }) => resolveIn(grantFor(caller(event, modId), id), rel || ''));
  ipcMain.handle('workspace:reveal', (event, { modId, id, path: rel }) => {
    const target = resolveIn(grantFor(caller(event, modId), id), rel || '');
    shell.showItemInFolder(target);
    return true;
  });

  // Every file (relative paths), for quick open. Skips excluded folders; stops at LIST_MAX.
  async function walk(g, excludes, onFile) {
    const root = path.resolve(g.path);
    const skip = new Set([...DEFAULT_EXCLUDES, ...(Array.isArray(excludes) ? excludes : [])].filter((x) => typeof x === 'string'));
    const stack = [root];
    let count = 0;
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (skip.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(abs);
        else if (e.isFile()) {
          if ((await onFile(abs, relOf(g, abs))) === false) return;
          if (++count >= LIST_MAX) return;
        }
      }
    }
  }
  ipcMain.handle('workspace:listFiles', async (event, { modId, id, excludes }) => {
    const g = grantFor(caller(event, modId), id);
    const files = [];
    await walk(g, excludes, (_abs, rel) => { files.push(rel); });
    return files;
  });

  // Find in files. query: plain text or a regular expression.
  ipcMain.handle('workspace:search', async (event, { modId, id, query, isRegex = false, matchCase = false, wholeWord = false, include = '', excludes, maxResults = 2000 }) => {
    const g = grantFor(caller(event, modId), id);
    if (typeof query !== 'string' || !query) return { files: [], total: 0 };
    let source = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (wholeWord) source = `\\b${source}\\b`;
    let re;
    try { re = new RegExp(source, matchCase ? 'g' : 'gi'); } catch (e) { throw new Error(`invalid regular expression: ${e.message}`); }
    const includeRe = include ? globToRegExp(include) : null;
    const files = [];
    let total = 0;
    const cap = Math.min(Number(maxResults) || 2000, 10000);
    await walk(g, excludes, async (abs, rel) => {
      if (includeRe && !includeRe.test(rel)) return true;
      let buffer;
      try {
        const s = await fsp.stat(abs);
        if (s.size > SEARCH_MAX_FILE) return true;
        buffer = await fsp.readFile(abs);
      } catch { return true; }
      if (isBinary(buffer)) return true;
      const lines = buffer.toString('utf8').split(/\r?\n/);
      const matches = [];
      for (let i = 0; i < lines.length && total < cap; i++) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(lines[i])) && total < cap) {
          if (!m[0].length) { re.lastIndex++; continue; }
          matches.push({ line: i + 1, column: m.index + 1, length: m[0].length, preview: lines[i].slice(0, 400) });
          total++;
        }
      }
      if (matches.length) files.push({ path: rel, matches });
      return total < cap;
    });
    return { files, total, capped: total >= cap };
  });

  // ---- change notifications ----
  const watchers = new Map(); // `${modId}:${id}` -> { watcher, timer, paths:Set }
  function stopWatch(m, id) {
    const key = `${m}:${id}`;
    const w = watchers.get(key);
    if (!w) return;
    try { w.watcher.close(); } catch { /* closed */ }
    clearTimeout(w.timer);
    watchers.delete(key);
  }
  ipcMain.handle('workspace:watch', (event, { modId, id }) => {
    const m = caller(event, modId);
    const g = grantFor(m, id);
    const key = `${m}:${id}`;
    if (watchers.has(key)) return true;
    const state = { paths: new Set(), timer: null, watcher: null };
    const flush = () => {
      state.timer = null;
      const paths = [...state.paths];
      state.paths.clear();
      const win = getMainWindow();
      if (paths.length && win && !win.isDestroyed()) win.webContents.send('workspace:changed', { modId: m, id, paths });
    };
    try {
      state.watcher = fs.watch(path.resolve(g.path), { recursive: true }, (_type, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join('/');
        if (rel.split('/').some((part) => part === '.git' || part === 'node_modules')) return;
        state.paths.add(rel);
        if (!state.timer) state.timer = setTimeout(flush, 200);
      });
      state.watcher.on('error', () => stopWatch(m, id));
    } catch (error) {
      console.warn('[workspace] could not watch', g.path, error.message);
      return false;
    }
    watchers.set(key, state);
    return true;
  });
  ipcMain.handle('workspace:unwatch', (event, { modId, id }) => { stopWatch(caller(event, modId), id); return true; });

  // ---- git (only git, run directly without a shell, in the open folder) ----
  ipcMain.handle('workspace:git', (event, { modId, id, args, input }) => {
    const g = grantFor(caller(event, modId), id);
    if (!Array.isArray(args) || !args.length || args.some((a) => typeof a !== 'string' || a.includes('\0'))) throw new Error('git needs a list of arguments');
    // No running other programs through git's own options.
    if (args.some((a) => /^(-c|--exec-path|--upload-pack|--receive-pack|-u)$/i.test(a) || /^--(exec|upload-pack|receive-pack)=/i.test(a))) {
      throw new Error('that git option isn\'t allowed here');
    }
    return new Promise((resolve) => {
      const child = execFile('git', args, { cwd: path.resolve(g.path), timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : (error.code === 'ENOENT' ? 127 : 1)) : 0,
          stdout: String(stdout || ''),
          stderr: error?.code === 'ENOENT' ? 'git was not found. Install Git to use Source Control.' : String(stderr || ''),
        });
      });
      if (typeof input === 'string') { child.stdin.end(input); }
    });
  });

  return {
    // For pty:spawn: an absolute working directory inside a folder this mod was granted.
    cwdFor(modId, id, rel) { return resolveIn(grantFor(modId, id), rel || ''); },
    stopAll() { for (const key of [...watchers.keys()]) { const [m, id] = key.split(':'); stopWatch(m, id); } },
  };
}

// "src/**/*.js, *.md" -> RegExp on relative paths (forward slashes). A pattern without a slash matches the
// file name anywhere; folder patterns match below them.
function globToRegExp(glob) {
  const parts = String(glob).split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const one = (p) => {
    let re = '';
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '*') {
        if (p[i + 1] === '*') { re += '.*'; i++; if (p[i + 1] === '/') i++; } else re += '[^/]*';
      } else if (c === '?') re += '[^/]';
      else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
      else re += c;
    }
    return p.includes('/') ? `^${re}(/.*)?$` : `(^|/)${re}(/.*)?$`;
  };
  return new RegExp(parts.map(one).join('|'), 'i');
}

module.exports = { createWorkspaceAccess, globToRegExp };
