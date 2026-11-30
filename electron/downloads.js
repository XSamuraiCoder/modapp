// Downloads started by web content (mod web views and their popups), the way a browser does it: saved
// straight into the Downloads folder under a free name, with progress, pause / resume / cancel, and a
// history kept in downloads.json. The app page is told about every change ("downloads:changed"); a mod with
// the "downloads" permission can list them and open / show / cancel them (see main.js).
'use strict';

const fs = require('fs');
const path = require('path');

const HISTORY_MAX = 200;

// allowDownload(webContents) -> true | false | Promise<boolean>: whether the site may start this download
// (site settings → Automatic downloads). A promise means a prompt is open; the download waits paused.
function createDownloads({ userDataDir, getMainWindow, app, shell, allowDownload = null }) {
  const historyPath = path.join(userDataDir, 'downloads.json');
  const entries = new Map(); // id -> entry (plain data)
  const items = new Map();   // id -> live DownloadItem (only while running)
  let nextId = 1;

  try {
    const saved = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    for (const e of Array.isArray(saved?.downloads) ? saved.downloads : []) {
      if (!e || typeof e.savePath !== 'string') continue;
      const entry = { ...e, id: nextId++, state: e.state === 'progressing' ? 'interrupted' : e.state, paused: false };
      entries.set(entry.id, entry);
    }
  } catch { /* first run */ }

  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const finished = [...entries.values()].filter((e) => e.state !== 'progressing').slice(-HISTORY_MAX);
      try {
        const temp = `${historyPath}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({ version: 1, downloads: finished }, null, 2));
        fs.renameSync(temp, historyPath);
      } catch (error) { console.warn('[downloads] could not save history:', error.message); }
    }, 300);
  }

  function list() {
    return [...entries.values()]
      .map((e) => ({ ...e, exists: e.state === 'completed' ? fs.existsSync(e.savePath) : undefined }))
      .sort((a, b) => b.startTime - a.startTime);
  }

  let emitTimer = null;
  function emit(now = false) {
    const fire = () => {
      emitTimer = null;
      const win = getMainWindow();
      if (win && !win.isDestroyed()) win.webContents.send('downloads:changed', list());
    };
    if (now) { clearTimeout(emitTimer); fire(); return; }
    if (!emitTimer) emitTimer = setTimeout(fire, 250); // progress updates are frequent
  }

  // A free file name in the folder: "name.ext", then "name (1).ext", "name (2).ext", ...
  function freePath(dir, name) {
    const clean = (name || 'download').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'download';
    const ext = path.extname(clean);
    const stem = clean.slice(0, clean.length - ext.length);
    const taken = (p) => fs.existsSync(p) || [...entries.values()].some((e) => e.state === 'progressing' && e.savePath === p);
    let candidate = path.join(dir, clean);
    for (let i = 1; taken(candidate); i++) candidate = path.join(dir, `${stem} (${i})${ext}`);
    return candidate;
  }

  const attachedSessions = new WeakSet();
  function attachSession(ses) {
    if (attachedSessions.has(ses)) return;
    attachedSessions.add(ses);
    ses.on('will-download', (_event, item, webContents) => {
      let verdict = true;
      try { verdict = allowDownload ? allowDownload(webContents) : true; } catch (error) { console.warn('[downloads]', error.message); }
      if (verdict === false) { item.cancel(); return; }
      const dir = app.getPath('downloads');
      const savePath = freePath(dir, item.getFilename());
      item.setSavePath(savePath);
      const id = nextId++;
      let pageUrl = '';
      try { pageUrl = webContents && !webContents.isDestroyed() ? webContents.getURL() : ''; } catch { /* gone */ }
      const entry = {
        id,
        url: item.getURL(),
        pageUrl,
        filename: path.basename(savePath),
        savePath,
        mimeType: item.getMimeType(),
        total: item.getTotalBytes(),
        received: 0,
        state: 'progressing',
        paused: false,
        startTime: Date.now(),
        endTime: 0,
      };
      entries.set(id, entry);
      items.set(id, item);
      emit(true);
      if (verdict && typeof verdict.then === 'function') {
        item.pause();
        verdict.then((ok) => { if (item.getState() === 'progressing') { if (ok) item.resume(); else item.cancel(); } }, () => item.cancel());
      }

      item.on('updated', (_e, state) => {
        entry.received = item.getReceivedBytes();
        entry.total = item.getTotalBytes();
        entry.paused = item.isPaused();
        entry.state = state === 'interrupted' ? 'interrupted' : 'progressing';
        emit();
      });
      item.once('done', (_e, state) => {
        entry.received = item.getReceivedBytes();
        entry.state = state; // completed | cancelled | interrupted
        entry.paused = false;
        entry.endTime = Date.now();
        items.delete(id);
        save();
        emit(true);
      });
    });
  }

  const get = (id) => {
    const entry = entries.get(Number(id));
    if (!entry) throw new Error('no such download');
    return entry;
  };

  return {
    attach(contents) { attachSession(contents.session); },
    list,
    async open(id) {
      const entry = get(id);
      if (entry.state !== 'completed') throw new Error('the download has not finished');
      const error = await shell.openPath(entry.savePath);
      if (error) throw new Error(error);
      return true;
    },
    show(id) {
      const entry = get(id);
      if (fs.existsSync(entry.savePath)) shell.showItemInFolder(entry.savePath);
      else shell.openPath(path.dirname(entry.savePath));
      return true;
    },
    cancel(id) { items.get(get(id).id)?.cancel(); return true; },
    pause(id) { const item = items.get(get(id).id); if (item && !item.isPaused()) item.pause(); emit(true); return true; },
    resume(id) { const item = items.get(get(id).id); if (item?.canResume()) item.resume(); emit(true); return true; },
    remove(id) {
      const entry = get(id);
      items.get(entry.id)?.cancel();
      entries.delete(entry.id);
      save();
      emit(true);
      return true;
    },
    clear() {
      for (const [id, entry] of entries) if (entry.state !== 'progressing') entries.delete(id);
      save();
      emit(true);
      return true;
    },
  };
}

module.exports = { createDownloads };
