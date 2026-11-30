// Music — modapp's music tab.
//
//   Library    local tracks (mod-data/music/library) and playlists (playlists.json)
//   Download   Spotify links -> spotDL, other links -> yt-dlp -> library, optionally saved as a playlist
//   Streaming  Spotify / Apple Music / YouTube Music / Amazon Music, signed in with the Browser's session
//
// Playback goes through navigator.mediaSession, which Chromium/Electron exposes to the OS:
// MPRIS on Linux, the media flyout (SMTC) on Windows, Now Playing on macOS. Media keys
// arrive through the same handlers.
//
// Like every mod script this is a classic <script> sharing one global scope, so it all
// lives inside a function.
(function () {
'use strict';

const TAB_ID = 'music';
const LIBRARY_DIR = 'library';
const PLAYLISTS_FILE = 'playlists.json';
const META_FILE = 'tracks.json';
const CONFIG_FILE = 'config.json';
const M3U_FILE = 'spotdl-last.m3u8';
// Spotify sign-in for spotDL (--user-auth). Public links don't need it; private playlists and Liked Songs do.
// spotDL's OAuth token is kept in this mod's data folder, so "signed in" = this file exists.
const SPOTIFY_TOKEN_FILE = 'spotify-token.json';
const SPOTIFY_REDIRECT_URI = 'http://127.0.0.1:9900/'; // fixed in spotDL; a custom Spotify app must list it
const SIGN_IN_PROBE = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC'; // any track: makes spotDL log in
const SIGN_IN_TIMEOUT_MS = 3 * 60 * 1000;
const SPOTDL_CLIENT_ID = '5f573c9620494bae87890c0f08a60293'; // spotDL's shared Spotify app (its default)
// The address spotDL's sign-in opens (spotipy's authorize URL for spotDL's scopes; no state parameter).
function spotifyAuthorizeUrl(clientId) {
  const params = new URLSearchParams({
    client_id: clientId || SPOTDL_CLIENT_ID,
    response_type: 'code',
    redirect_uri: SPOTIFY_REDIRECT_URI,
    scope: 'playlist-read-private user-follow-read user-library-read',
  });
  return `https://accounts.spotify.com/authorize?${params}`;
}
// Playlists Spotify makes itself (Discover Weekly, Daily Mix, editorial lists) have ids starting with this.
const SPOTIFY_MADE_PLAYLIST = /\/playlist\/37i9dQZ/;
// Cover-art thumbnails for the track list, one small JPEG per song (art/<hash>.jpg), made by the scanner
// from the art embedded in the file. Bump ART_VERSION to make every song be scanned for art again.
const ART_DIR = 'art';
const ART_PX = 96;          // square thumbnail size (shown at 36-40 px, so sharp on 2x screens)
const ART_VERSION = 1;

// Data of the mods this one replaced (folders next to ours in mod-data). Copied in once, on first run;
// anything that already exists here is kept.
const LEGACY_DATA = [
  { dir: 'music-plus', library: 'library', files: ['playlists.json', 'tracks.json', 'config.json'] },
  { dir: 'music-player', library: 'music-uploads', files: [] },
];

// Pressing Previous more than this many seconds into a song restarts it; pressing it
// earlier goes to the previous track. (Spotify's rule.)
const RESTART_THRESHOLD_SECONDS = 3;
// What was playing (list, queue, song, position, shuffle, repeat) is kept here and restored, paused,
// when the Music mod loads again (app restart, live reload), the way Spotify reopens where you left off.
const SESSION_FILE = 'session.json';
const HEARD_MAX = 100; // songs remembered for Previous when Shuffle is turned on mid-list

const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wav', 'weba'];
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'mkv'];
const MIME = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg',
  opus: 'audio/ogg', wav: 'audio/wav', weba: 'audio/webm',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
};
const FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'ogg', 'wav'];

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const $ = (root, sel) => root.querySelector(sel);
const icon = (name, extra = '') => `<span class="material-symbols-outlined${extra ? ` ${extra}` : ''}">${name}</span>`;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const extOf = (name) => String(name).toLowerCase().split('.').pop();
const kindOf = (name) => (AUDIO_EXT.includes(extOf(name)) ? 'audio' : VIDEO_EXT.includes(extOf(name)) ? 'video' : null);
const baseName = (p) => String(p).split(/[\\/]/).pop();
const stripExt = (name) => String(name).replace(/\.[^.]+$/, '');

// "Artist - Title.mp3" (spotDL's default naming) -> { artist, title }
function guessFromFileName(file) {
  const stem = stripExt(file);
  const split = stem.indexOf(' - ');
  if (split > 0) return { artist: stem.slice(0, split).trim(), title: stem.slice(split + 3).trim() };
  return { artist: '', title: stem };
}

function randomId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function shuffled(list) {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function bytesToDataUrl(bytes, mimeType) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mimeType};base64,${btoa(binary)}`;
}

// Stable short name for a song's thumbnail file (FNV-1a of the library file name).
function artKey(file) {
  let h = 0x811c9dc5;
  for (let i = 0; i < file.length; i++) { h ^= file.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Centre-cropped square JPEG of embedded cover art, at most ART_PX on a side.
async function makeArtThumbnail(bytes, mimeType) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType || 'image/jpeg' }));
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) return null;
    const size = Math.min(ART_PX, side);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } finally {
    bitmap.close();
  }
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

// Every native call has to start from code in this file (native-api.js works out the calling
// mod from the stack), so these are thin wrappers, not cached function references.
async function native() {
  if (window.nativeAPIReady) await window.nativeAPIReady;
  const api = window.ModAPI.native || window.nativeAPI;
  if (!api?.fs) throw new Error('Native APIs are only available in the desktop app.');
  return api;
}

async function readJson(path, fallback) {
  try { return JSON.parse(await (await native()).fs.readFile(path)); }
  catch { return fallback; }
}

// Written to a temp file and moved into place, so a crash mid-write can't leave half a JSON file.
async function writeJson(path, value) {
  const api = await native();
  const temp = `${path}.tmp`;
  await api.fs.writeFile(temp, JSON.stringify(value, null, 2));
  await api.fs.move(temp, path);
}

// ---------------------------------------------------------------------------
// shell / terminal
// ---------------------------------------------------------------------------

let shellInfo = null; // { windows, shellId, chain(cmd) }

async function getShellInfo() {
  if (shellInfo) return shellInfo;
  const shells = await (await native()).pty.shells();
  const ids = shells.map((s) => s.id);
  const windows = ids.includes('cmd') || ids.includes('powershell') || ids.includes('pwsh');
  if (windows && ids.includes('cmd')) {
    shellInfo = { windows, shellId: 'cmd', line: (cmd) => `${cmd} & exit\r` };
  } else if (windows) {
    const id = ids.includes('pwsh') ? 'pwsh' : 'powershell';
    shellInfo = { windows, shellId: id, line: (cmd) => `& ${cmd}; exit\r` };
  } else {
    shellInfo = { windows: false, shellId: null, line: (cmd) => `${cmd}; exit\r` };
  }
  return shellInfo;
}

// Values that end up inside a shell line. Anything that could break out of quotes or
// expand a variable is refused rather than escaped.
function quoteArg(value, windows) {
  const text = String(value);
  if (/[\r\n\0]/.test(text)) throw new Error('Line breaks are not allowed here.');
  if (windows) {
    if (/["%]/.test(text)) throw new Error('Quotes and % signs are not allowed here.');
    return `"${text}"`;
  }
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;

// Runs one command line in a hidden terminal (no 30 s limit, unlike shell.run) and reports
// complete output lines. Resolves when the shell exits. `controller.cancel()` kills it.
function runInTerminal(commandLine, { onLine, onPrompt, controller } = {}) {
  return new Promise((resolve, reject) => {
    (async () => {
      const api = await native();
      const info = await getShellInfo();
      let pending = '';
      let finished = false;
      let handle = null;

      const flush = (text) => {
        pending += text.replace(ANSI, '');
        // A bare \r means "redraw this line": keep only what came after it.
        const parts = pending.split(/\r?\n/);
        pending = parts.pop();
        for (const raw of parts) {
          const line = raw.split('\r').filter(Boolean).pop() || '';
          if (line.trim()) onLine?.(line);
        }
        const tail = pending.split('\r').pop();
        if (onPrompt && /\((?:y\/n|Y\/n|y\/N)\)\s*:?\s*$/.test(tail)) {
          const answer = onPrompt(tail);
          if (answer != null) { pending = ''; api.pty.write(handle.session, `${answer}\r`).catch(() => {}); }
        }
      };

      handle = await api.pty.open({
        shell: info.shellId,
        cols: 240,
        rows: 40,
        onData: (data) => flush(String(data)),
        onExit: (code) => {
          if (finished) return;
          finished = true;
          if (pending.trim()) onLine?.(pending.split('\r').pop());
          handle?.close().catch(() => {});
          resolve({ code, cancelled: !!controller?.cancelled });
        },
      });
      if (controller) {
        controller.cancel = () => {
          controller.cancelled = true;
          handle.close().catch(() => {});
          if (!finished) { finished = true; resolve({ code: -1, cancelled: true }); }
        };
      }
      await api.pty.write(handle.session, info.line(commandLine));
    })().catch(reject);
  });
}

// Short, bounded commands (≤ 30 s) through shell.run.
async function runShort(command) {
  const api = await native();
  return api.shell.run(command);
}

// ---------------------------------------------------------------------------
// store: library, metadata cache, playlists, config
// ---------------------------------------------------------------------------

const store = {
  tracks: [],                 // [{ file, path, kind }], sorted
  byFile: new Map(),
  meta: {},                   // file -> { title, artist, album, year, genre, duration, scanned }
  playlists: [],              // [{ id, name, tracks: [file], createdAt }]
  config: { command: '', format: 'mp3', target: 'auto' },
  listeners: new Set(),

  emit(what) { for (const fn of this.listeners) { try { fn(what); } catch (e) { console.error(e); } } },

  // Loads once; everything that touches playlists/config waits for this first, so a download
  // started from a browser page before the Music tab was ever opened can't overwrite playlists.json.
  ready() {
    if (!this.loading) this.loading = this.load().catch((e) => { this.loading = null; throw e; });
    return this.loading;
  },

  async load() {
    const api = await native();
    await api.fs.ensureDir(LIBRARY_DIR);
    await api.fs.ensureDir(ART_DIR);
    // Thumbnails are shown straight from disk: <img src="file:///…/art/<hash>.jpg">.
    try { this.artBase = await api.fs.toFileUrl(ART_DIR); } catch { this.artBase = ''; }
    const firstConfig = await readJson(CONFIG_FILE, {});
    if (!firstConfig?.importedLegacy) {
      try { await importLegacyData(); } catch (e) { console.warn('[music] importing old music data failed', e); }
    }
    const [meta, playlists, config] = await Promise.all([
      readJson(META_FILE, {}),
      readJson(PLAYLISTS_FILE, { version: 1, playlists: [] }),
      readJson(CONFIG_FILE, {}),
    ]);
    this.meta = meta && typeof meta === 'object' ? meta : {};
    this.playlists = Array.isArray(playlists?.playlists) ? playlists.playlists.filter((p) => p && p.id && Array.isArray(p.tracks)) : [];
    this.config = { ...this.config, ...(config && typeof config === 'object' ? config : {}) };
    if (Number.isFinite(this.config.volume)) player.setVolume(this.config.volume, { save: false });
    if (Number.isFinite(this.config.volumeBeforeMute) && this.config.volumeBeforeMute > 0) player.volumeBeforeMute = this.config.volumeBeforeMute;
    if (!this.config.importedLegacy) {
      this.config.importedLegacy = true;
      await this.saveConfig();
    }
    await this.scan();
    // Reopen where you left off (paused), now that the library is known.
    try { await restoreSession(); } catch (e) { console.warn('[music] restoring the last session failed', e); }
  },

  async scan() {
    const api = await native();
    let names = [];
    try { names = await api.fs.readDir(LIBRARY_DIR); } catch { names = []; }
    this.tracks = names
      .filter((name) => kindOf(name))
      .map((file) => ({ file, path: `${LIBRARY_DIR}/${file}`, kind: kindOf(file) }))
      .sort((a, b) => this.display(a.file).title.localeCompare(this.display(b.file).title, undefined, { sensitivity: 'base' }));
    this.byFile = new Map(this.tracks.map((t) => [t.file, t]));
    this.emit('library');
    scanner.kick();
  },

  display(file) {
    const meta = this.meta[file] || {};
    const guess = guessFromFileName(file);
    return {
      title: meta.title || guess.title,
      artist: meta.artist || guess.artist || 'Unknown artist',
      album: meta.album || '',
      duration: meta.duration,
    };
  },

  // file:// URL of a song's cover thumbnail, or '' when it has none (or hasn't been scanned yet).
  artUrl(file) {
    const meta = this.meta[file];
    if (!meta?.art || !this.artBase) return '';
    return `${this.artBase}/${meta.art.slice(ART_DIR.length + 1)}?v=${meta.artAt || 0}`;
  },

  saveMeta: debounce(() => writeJson(META_FILE, store.meta).catch((e) => console.warn('[music] meta save failed', e)), 1500),
  async savePlaylists() { await writeJson(PLAYLISTS_FILE, { version: 1, playlists: this.playlists }); this.emit('playlists'); },
  async saveConfig() { await writeJson(CONFIG_FILE, this.config); this.emit('config'); },

  playlist(id) { return this.playlists.find((p) => p.id === id) || null; },

  async createPlaylist(name, tracks = []) {
    const playlist = { id: randomId(), name: name.trim() || 'New playlist', tracks: [...new Set(tracks)], createdAt: Date.now() };
    this.playlists.push(playlist);
    await this.savePlaylists();
    return playlist;
  },

  async renamePlaylist(id, name) {
    const p = this.playlist(id);
    if (!p || !name.trim()) return;
    p.name = name.trim();
    await this.savePlaylists();
  },

  async deletePlaylist(id) {
    this.playlists = this.playlists.filter((p) => p.id !== id);
    await this.savePlaylists();
  },

  async addToPlaylist(id, files) {
    const p = this.playlist(id);
    if (!p) return 0;
    const before = p.tracks.length;
    for (const f of files) if (!p.tracks.includes(f)) p.tracks.push(f);
    await this.savePlaylists();
    return p.tracks.length - before;
  },

  async removeFromPlaylist(id, files) {
    const p = this.playlist(id);
    if (!p) return;
    const drop = new Set(files);
    p.tracks = p.tracks.filter((f) => !drop.has(f));
    await this.savePlaylists();
  },

  async movePlaylistTrack(id, file, toIndex) {
    const p = this.playlist(id);
    if (!p) return;
    const from = p.tracks.indexOf(file);
    if (from < 0) return;
    p.tracks.splice(from, 1);
    p.tracks.splice(Math.max(0, Math.min(toIndex, p.tracks.length)), 0, file);
    await this.savePlaylists();
  },

  async deleteTracks(files) {
    const api = await native();
    for (const file of files) {
      try { await api.fs.removeFile(`${LIBRARY_DIR}/${file}`); } catch (e) { console.warn('[music] delete failed', file, e); }
      if (this.meta[file]?.art) { try { await api.fs.removeFile(this.meta[file].art); } catch { /* already gone */ } }
      delete this.meta[file];
    }
    const drop = new Set(files);
    for (const p of this.playlists) p.tracks = p.tracks.filter((f) => !drop.has(f));
    this.saveMeta();
    await this.savePlaylists();
    await this.scan();
  },

  // Free name inside library/ for an imported file.
  uniqueName(name) {
    const clean = String(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'track';
    if (!this.byFile.has(clean)) return clean;
    const stem = stripExt(clean);
    const ext = clean.slice(stem.length);
    for (let i = 2; ; i++) {
      const candidate = `${stem} (${i})${ext}`;
      if (!this.byFile.has(candidate)) return candidate;
    }
  },
};

// Background tag + duration + cover-art reader. One file at a time, results cached in tracks.json so it
// only ever happens once per file. Songs in the list on screen (the open playlist) go first.
const scanner = {
  running: false,
  priority: [],             // files to scan before the rest of the library

  needsScan(file) {
    const meta = store.meta[file];
    return !meta?.scanned || meta.artV !== ART_VERSION;
  },

  // Called by the view with the songs it is showing.
  prioritize(files) {
    this.priority = files;
    if (files.some((f) => this.needsScan(f))) this.kick();
  },

  // Forget the art of these songs and scan them again (the playlist menu's "Rescan artwork").
  rescanArt(files) {
    for (const f of files) if (store.meta[f]) store.meta[f].artV = 0;
    this.kick();
  },

  next() {
    const first = this.priority.find((f) => store.byFile.has(f) && this.needsScan(f));
    if (first) return store.byFile.get(first);
    return store.tracks.find((t) => this.needsScan(t.file));
  },

  async kick() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.next();
        if (!next) break;
        await this.scanOne(next);
        await new Promise((r) => setTimeout(r, 30));
      }
    } finally {
      this.running = false;
    }
  },
  async scanOne(track) {
    const entry = store.meta[track.file] || {};
    const api = await native();
    try {
      const url = await api.fs.toFileUrl(track.path);
      const tags = await window.ModAPI.musicMod.readTags({ name: track.file, url });
      if (!entry.scanned) {
        for (const key of ['title', 'artist', 'album', 'year', 'genre']) {
          if (tags?.[key] && typeof tags[key] === 'string') entry[key] = tags[key].trim();
        }
        if (!entry.duration) entry.duration = await probeDuration(url, track.kind);
      }
      await this.saveArt(api, track, entry, tags?.artwork);
    } catch (e) {
      console.warn('[music] scan failed', track.file, e);
    }
    entry.scanned = true;
    entry.artV = ART_VERSION; // set even after a failure, so a broken file isn't retried forever
    store.meta[track.file] = entry;
    store.saveMeta();
    store.emit('meta');
  },

  async saveArt(api, track, entry, art) {
    const bytes = art?.data?.length ? (art.data instanceof Uint8Array ? art.data : new Uint8Array(art.data)) : null;
    let thumb = null;
    if (bytes) {
      try { thumb = await makeArtThumbnail(bytes, art.mimeType); } catch (e) { console.warn('[music] cover art unreadable', track.file, e); }
    }
    if (!thumb) {
      if (entry.art) { try { await api.fs.removeFile(entry.art); } catch { /* already gone */ } }
      entry.art = '';
      return;
    }
    const artPath = `${ART_DIR}/${artKey(track.file)}.jpg`;
    await api.fs.writeBytes(artPath, thumb);
    entry.art = artPath;
    entry.artAt = Date.now();
  },
};

function probeDuration(url, kind) {
  return new Promise((resolve) => {
    const el = document.createElement(kind === 'video' ? 'video' : 'audio');
    const done = (value) => { clearTimeout(timer); el.removeAttribute('src'); el.load(); resolve(value); };
    const timer = setTimeout(() => done(undefined), 8000);
    el.preload = 'metadata';
    el.addEventListener('loadedmetadata', () => done(Number.isFinite(el.duration) ? el.duration : undefined), { once: true });
    el.addEventListener('error', () => done(undefined), { once: true });
    el.src = url;
  });
}

// ---------------------------------------------------------------------------
// player: queue, playback, media session
// ---------------------------------------------------------------------------

const player = {
  audio: new Audio(),
  video: null,               // <video>, created by the view
  current: null,             // track file
  queue: [],                 // files in play order
  source: [],                // the list playback started from, in its own order
  sourceLabel: '',
  pos: -1,
  shuffle: false,
  repeat: 'none',            // none | all | one
  volume: 1,
  artworkUrl: null,          // blob: for the UI
  artworkDataUrl: null,      // data: for the OS (MPRIS / SMTC fetch it themselves)
  error: '',
  listeners: new Set(),
  emit(what) { for (const fn of this.listeners) { try { fn(what); } catch (e) { console.error(e); } } },

  el() { return store.byFile.get(this.current)?.kind === 'video' && this.video ? this.video : this.audio; },
  isPlaying() { const el = this.el(); return !!this.current && !el.paused && !el.ended; },

  // The queue works like a music app's:
  //   queue[0 .. pos-1]            already played this lap (Previous walks back through these)
  //   queue[pos]                   the current song
  //   queue[pos+1 .. pos+manual]   "Next in queue": songs you added with Play next / Add to queue
  //   the rest                     "Next from <list>": the list you started, in list or shuffled order
  // Shuffle is decided once, as an order: every song in the list plays once before any repeats, and
  // turning shuffle on or off only reorders what hasn't played yet.
  // Behaves like Spotify:
  //   - The end of the list: with Repeat on, it plays on from the first song; with Repeat off, playback
  //     stops on the last song (Next is greyed out there). Pressing Play then starts a fresh pass from
  //     the top: the list again, or a new shuffled order when Shuffle is on.
  //   - Previous restarts the song after RESTART_THRESHOLD_SECONDS; otherwise it goes to the previous
  //     song (with Repeat on, from the first song round to the last).
  //   - Skipping (Next/Previous) while Repeat one is on switches it to Repeat all.
  //   - Turning Shuffle on keeps what you heard, so Previous still goes back to it.
  // The loop runs from `ringStart` to the end of the queue. Anything before ringStart is history from
  // before Shuffle was turned on: Previous can reach it, the loop doesn't repeat it.
  manual: 0,
  ringStart: 0,
  heard: [],                 // songs actually played, oldest first (for Previous after Shuffle on)
  finished: false,           // the list ran out with Repeat off; Play starts a fresh pass

  // Start playing `files` (a list's tracks in display order) at `startFile`.
  // In list order the queue is the whole list, so the songs above `startFile` are what Previous goes
  // back to and the loop wraps to the list's first song. With shuffle, it's `startFile` followed by the
  // rest of the list in a shuffled order.
  playList(files, startFile, label = '') {
    const kept = this.manualItems().filter((f) => f !== startFile); // your own queue survives a new list
    this.source = files.slice();
    this.sourceLabel = label;
    const { queue, pos } = this.buildQueue(startFile, kept);
    this.queue = queue;
    this.ringStart = 0;
    this.manual = kept.length;
    this.playAt(pos);
    this.emit('queue');
  },

  // A whole queue around `current` (with your queued songs `mine` right after it) and its position.
  buildQueue(current, mine = []) {
    const skip = new Set([current, ...mine]);
    const at = this.source.indexOf(current);
    if (this.shuffle || at < 0) {
      const rest = this.shuffle ? shuffled(this.source.filter((f) => !skip.has(f))) : this.source.filter((f) => !skip.has(f));
      return { queue: [current, ...mine, ...rest], pos: 0 };
    }
    const before = this.source.slice(0, at).filter((f) => !skip.has(f));
    const after = this.source.slice(at + 1).filter((f) => !skip.has(f));
    return { queue: [...before, current, ...mine, ...after], pos: before.length };
  },

  // Go back to an earlier song in the queue (Previous, or a click in "Earlier in the queue"). Everything
  // after it plays again from there; songs in "Next in queue" stay ahead of the list.
  jumpBack(index) {
    if (index < 0 || index >= this.pos) return;
    if (this.manual) this.manual += this.pos - index;
    return this.playAt(index);
  },

  // Wrap around the loop: to the first song (Next at the end) or the last one (Previous at the start).
  // Your own queued songs have joined the loop by then, so "Next in queue" is empty after a wrap.
  wrapTo(position) {
    this.manual = 0;
    return this.playAt(position);
  },

  manualItems() { return this.pos < 0 ? [] : this.queue.slice(this.pos + 1, this.pos + 1 + this.manual); },
  upcoming() { return this.pos < 0 ? [] : this.queue.slice(this.pos + 1); },


  // Re-derive the "Next from <list>" part (shuffle toggled, list reordered). History, the current song and
  // your own queued songs stay as they are.
  // The queue again around the current song, keeping your own queued songs right after it:
  //   shuffle off      -> the whole list in its order (Previous = the song above, loop = list's first song)
  //   shuffle turned on (fresh) -> the current song, then everything else in a new shuffled order
  //   list changed while shuffled -> upcoming songs keep their order; new songs are shuffled in at the end
  rebuildQueue({ fresh = false } = {}) {
    if (this.pos < 0 || !this.current) { this.queue = []; this.manual = 0; this.emit('queue'); return; }
    const mine = this.manualItems();
    if (this.shuffle && fresh) {
      // Shuffle turned on: what you heard stays behind the current song (Previous goes back to it), then
      // everything else in the list, shuffled. The loop starts at the current song.
      const before = this.heard.slice(0, -1).filter((f) => f !== this.current && store.byFile.has(f)).slice(-HEARD_MAX);
      const { queue } = this.buildQueue(this.current, mine);
      this.queue = [...before, ...queue];
      this.pos = before.length;
      this.ringStart = before.length;
    } else if (!this.shuffle) {
      const { queue, pos } = this.buildQueue(this.current, mine);
      this.queue = queue;
      this.pos = pos;
      this.ringStart = 0;
    } else {
      const head = this.queue.slice(0, this.pos + 1 + this.manual);
      const inList = new Set(this.source);
      const upcoming = this.queue.slice(this.pos + 1 + this.manual).filter((f) => inList.has(f));
      const known = new Set([...head, ...upcoming]);
      this.queue = [...head, ...upcoming, ...shuffled(this.source.filter((f) => !known.has(f)))];
    }
    this.emit('queue');
  },

  setShuffle(on) { this.shuffle = on; this.rebuildQueue({ fresh: true }); this.emit('modes'); },

  // Shuffle the songs still to come from the list again (your own queued songs keep their order).
  reshuffleUpcoming() {
    const start = this.pos + 1 + this.manual;
    this.queue = [...this.queue.slice(0, start), ...shuffled(this.queue.slice(start))];
    this.emit('queue');
  },

  // ---- your own queue ----
  // Takes `file` out of what's still to come (so it's never queued twice), keeping `manual` right.
  dropUpcoming(file) {
    const at = this.queue.indexOf(file, this.pos + 1);
    if (at < 0) return;
    this.queue.splice(at, 1);
    if (at <= this.pos + this.manual) this.manual -= 1;
  },

  playNext(file) {
    if (!this.current) { this.playList([file], file, this.sourceLabel); return; }
    if (file === this.current) return;
    this.dropUpcoming(file);
    this.queue.splice(this.pos + 1, 0, file);
    this.manual += 1;
    this.emit('queue');
  },

  addToQueue(file) {
    if (!this.current) { this.playList([file], file, this.sourceLabel); return; }
    if (file === this.current) return;
    this.dropUpcoming(file);
    this.queue.splice(this.pos + 1 + this.manual, 0, file);
    this.manual += 1;
    this.emit('queue');
  },

  removeAt(index) {
    if (index <= this.pos || index >= this.queue.length) return;
    this.queue.splice(index, 1);
    if (index <= this.pos + this.manual) this.manual -= 1;
    this.emit('queue');
  },

  clearManual() {
    this.queue.splice(this.pos + 1, this.manual);
    this.manual = 0;
    this.emit('queue');
  },

  // Play a song further down the queue. Like other players, the songs it jumps over are dropped, except
  // that picking a song from the list keeps your own "Next in queue" songs: they play right after it.
  jumpTo(index) {
    if (index <= this.pos || index >= this.queue.length) return;
    const manualEnd = this.pos + this.manual; // last index of "Next in queue"
    if (index <= manualEnd) {
      // A song inside your own queue: the queued songs before it are dropped.
      const skipped = index - this.pos - 1;
      this.queue.splice(this.pos + 1, skipped);
      this.manual -= skipped;
      this.advanceTo(this.pos + 1);
      return;
    }
    // A song from the list: drop the list songs before it, move it to the front and play it.
    const file = this.queue[index];
    this.queue.splice(manualEnd + 1, index - manualEnd); // skipped list songs and the picked one
    this.queue.splice(this.pos + 1, 0, file);
    this.playAt(this.pos + 1);
  },

  // Moving forward one song uses up a "Next in queue" slot if that's where it came from.
  advanceTo(position) {
    if (position === this.pos + 1 && this.manual > 0) this.manual -= 1;
    else if (position !== this.pos + 1) this.manual = 0;
    return this.playAt(position);
  },
  cycleRepeat() {
    const modes = ['none', 'all', 'one'];
    this.repeat = modes[(modes.indexOf(this.repeat) + 1) % modes.length];
    this.emit('modes');
  },

  // `autoplay: false` loads the song paused (end of the list, restoring the last session); `startAt`
  // seeks once it has loaded.
  async playAt(position, { autoplay = true, startAt = 0 } = {}) {
    const file = this.queue[position];
    const track = store.byFile.get(file);
    if (!track) return;
    this.pos = position;
    if (this.current !== file && autoplay) {
      this.heard.push(file);
      if (this.heard.length > HEARD_MAX) this.heard.splice(0, this.heard.length - HEARD_MAX);
    }
    this.current = file;
    this.error = '';
    this.finished = false;
    this.emit('queue');

    // Only one element plays at a time.
    const el = track.kind === 'video' && this.video ? this.video : this.audio;
    const other = el === this.audio ? this.video : this.audio;
    if (other) { other.pause(); other.removeAttribute('src'); other.load(); }

    try {
      el.src = await (await native()).fs.toFileUrl(track.path);
      el.volume = this.volume;
      if (startAt > 0) {
        el.addEventListener('loadedmetadata', () => {
          if (this.current === file) el.currentTime = Math.min(startAt, Math.max(0, el.duration - 1));
        }, { once: true });
      }
      this.emit('track');
      this.loadArtwork(track);
      if (!autoplay) { this.emit('state'); return; }
      await el.play();
    } catch (e) {
      if (e?.name === 'AbortError') return; // a newer playAt replaced this one
      this.error = e?.message || 'Could not play this file.';
      console.error('[music] playback failed', file, e);
      this.emit('state');
    }
  },

  async loadArtwork(track) {
    const file = track.file;
    if (this.artworkUrl) URL.revokeObjectURL(this.artworkUrl);
    this.artworkUrl = null;
    this.artworkDataUrl = null;
    updateMediaSession();
    try {
      const url = await (await native()).fs.toFileUrl(track.path);
      const tags = await window.ModAPI.musicMod.readTags({ name: track.file, url });
      if (this.current !== file) return;
      const art = tags?.artwork;
      if (art?.data?.length) {
        const bytes = art.data instanceof Uint8Array ? art.data : new Uint8Array(art.data);
        const mime = art.mimeType || 'image/jpeg';
        this.artworkUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        if (bytes.length < 2 * 1024 * 1024) this.artworkDataUrl = bytesToDataUrl(bytes, mime);
      }
      // Tags read at play time are the freshest; keep them.
      const entry = store.meta[file] || {};
      for (const key of ['title', 'artist', 'album', 'year', 'genre']) {
        if (tags?.[key] && typeof tags[key] === 'string') entry[key] = tags[key].trim();
      }
      store.meta[file] = entry;
      store.saveMeta();
    } catch (e) {
      console.warn('[music] artwork failed', e);
    }
    if (this.current === file) { this.emit('artwork'); updateMediaSession(); }
  },

  toggle() {
    if (!this.current) {
      const files = store.tracks.map((t) => t.file);
      if (files.length) this.playList(files, this.shuffle ? shuffled(files)[0] : files[0], 'all');
      return;
    }
    if (this.finished) return this.startOver();
    const el = this.el();
    if (el.paused) el.play().catch((e) => { this.error = e.message; this.emit('state'); });
    else el.pause();
  },

  play() {
    if (!this.current) return this.toggle();
    if (this.finished) return this.startOver();
    const el = this.el();
    if (el.paused) el.play().catch(() => {});
  },
  pause() { if (this.current) this.el().pause(); },

  stop() {
    const el = this.el();
    el.pause();
    if (this.current) el.currentTime = 0;
    this.emit('state');
  },

  loops() { return this.repeat !== 'none'; },
  // Whether Next has anywhere to go: not on the last song unless Repeat loops back to the first.
  hasNext() { return this.queue.length > 0 && (this.pos + 1 < this.queue.length || this.loops()); },

  // Skipping while Repeat one is on turns it into Repeat all (Spotify does this).
  leaveRepeatOne() {
    if (this.repeat !== 'one') return;
    this.repeat = 'all';
    this.emit('modes');
  },

  // Repeat on, past the last song: round to the first song of the loop.
  toStart() {
    this.manual = 0;
    return this.playAt(this.ringStart);
  },

  // A fresh pass after the list ran out (Repeat off): the list again from the top, or a new shuffled
  // order that doesn't start with the song that just finished. What you heard stays for Previous.
  startOver() {
    const last = this.current;
    let order = this.shuffle ? shuffled(this.source) : this.source.slice();
    if (!order.length) order = this.queue.slice(this.ringStart);
    if (this.shuffle && order.length > 1 && order[0] === last) {
      const j = 1 + Math.floor(Math.random() * (order.length - 1));
      [order[0], order[j]] = [order[j], order[0]];
    }
    const before = this.queue.slice(Math.max(0, this.pos + 1 - HEARD_MAX), this.pos + 1);
    this.queue = [...before, ...order];
    this.ringStart = before.length;
    this.manual = 0;
    return this.playAt(before.length);
  },

  next() {
    if (!this.queue.length) return;
    this.leaveRepeatOne();
    if (this.pos + 1 < this.queue.length) return this.advanceTo(this.pos + 1);
    if (this.loops()) return this.toStart();
    // Repeat off on the last song: nothing after it (the button is greyed out).
  },

  // Manual "previous": restart the song if we're past the threshold, otherwise go back one.
  previous() {
    const el = this.el();
    if (!this.queue.length) return;
    if (this.current && el.currentTime > RESTART_THRESHOLD_SECONDS) {
      el.currentTime = 0;
      if (el.paused) el.play().catch(() => {});
      updatePositionState();
      return;
    }
    // Back through the queue; from the first song, round to the last one and on backwards from there.
    if (this.pos > 0) { this.leaveRepeatOne(); return this.jumpBack(this.pos - 1); }
    if (this.loops() && this.queue.length > 1) { this.leaveRepeatOne(); return this.wrapTo(this.queue.length - 1); }
    el.currentTime = 0; // first song (and Repeat off, or a one-song queue): just restart it
    if (el.paused) el.play().catch(() => {});
    updatePositionState();
  },

  // The track finished on its own.
  ended() {
    if (this.repeat === 'one') { const el = this.el(); el.currentTime = 0; el.play().catch(() => {}); return; }
    if (this.pos + 1 < this.queue.length) return this.advanceTo(this.pos + 1);
    if (this.loops()) return this.toStart();
    this.finished = true; // Repeat off: stop on the last song; Play starts a fresh pass
    this.emit('state');
  },

  seek(seconds) {
    const el = this.el();
    if (!this.current || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.max(0, Math.min(el.duration, seconds));
    updatePositionState();
  },

  // The volume is saved in config.json (a moment after you stop dragging), so reloads and restarts keep it.
  setVolume(value, { save = true } = {}) {
    this.volume = Math.max(0, Math.min(1, value));
    this.audio.volume = this.volume;
    if (this.video) this.video.volume = this.volume;
    this.emit('volume');
    if (save) saveVolumeSoon();
  },

  // Mute remembers the volume to go back to; that is saved too, so unmute works after a reload.
  toggleMute() {
    if (this.volume > 0) {
      this.volumeBeforeMute = this.volume;
      this.setVolume(0);
    } else {
      this.setVolume(this.volumeBeforeMute || 1);
    }
  },
  volumeBeforeMute: 1,

  // Library changed underneath us (delete, rescan): drop files that no longer exist.
  pruneMissing() {
    const keep = (f) => store.byFile.has(f);
    this.source = this.source.filter(keep);
    const currentGone = this.current && !keep(this.current);
    const manualLeft = this.manualItems().filter(keep).length;
    this.ringStart = this.queue.slice(0, this.ringStart).filter(keep).length;
    this.heard = this.heard.filter(keep);
    this.queue = this.queue.filter(keep);
    this.manual = currentGone ? 0 : manualLeft;
    this.emit('queue');
    if (currentGone) {
      const el = this.el();
      el.pause(); el.removeAttribute('src'); el.load();
      this.current = null; this.pos = -1;
      if (this.artworkUrl) URL.revokeObjectURL(this.artworkUrl);
      this.artworkUrl = null; this.artworkDataUrl = null;
      updateMediaSession();
      this.emit('track');
    } else {
      this.pos = this.queue.indexOf(this.current);
    }
  },
};

// Waits for config.json to be loaded first, so saving the volume early can't overwrite the other settings.
const saveVolumeSoon = debounce(() => {
  store.ready().then(() => {
    if (store.config.volume === player.volume && store.config.volumeBeforeMute === player.volumeBeforeMute) return;
    store.config.volume = player.volume;
    store.config.volumeBeforeMute = player.volumeBeforeMute;
    return store.saveConfig();
  }).catch((e) => console.warn('[music] saving the volume failed', e));
}, 400);

// ---- last session: saved as you listen, restored (paused) when the mod loads ----
let sessionLive = false; // false until restored, and again once the mod is unloading
let lastTimeSave = 0;

function sessionSnapshot() {
  const el = player.el();
  return {
    version: 1,
    source: player.source,
    sourceLabel: player.sourceLabel,
    queue: player.queue,
    pos: player.pos,
    manual: player.manual,
    ringStart: player.ringStart,
    heard: player.heard.slice(-HEARD_MAX),
    current: player.current,
    time: player.current && Number.isFinite(el.currentTime) ? el.currentTime : 0,
    shuffle: player.shuffle,
    repeat: player.repeat,
  };
}

const saveSessionSoon = debounce(() => {
  if (!sessionLive) return;
  writeJson(SESSION_FILE, sessionSnapshot()).catch((e) => console.warn('[music] saving the session failed', e));
}, 1000);

async function restoreSession() {
  const saved = await readJson(SESSION_FILE, null);
  sessionLive = true;
  if (!saved || saved.version !== 1 || player.current) return; // nothing saved, or something already playing
  const keep = (f) => typeof f === 'string' && store.byFile.has(f);
  const kept = (list, end) => (Array.isArray(list) ? list.slice(0, end).filter(keep) : []);
  player.shuffle = !!saved.shuffle;
  if (['none', 'all', 'one'].includes(saved.repeat)) player.repeat = saved.repeat;
  player.source = kept(saved.source);
  player.sourceLabel = typeof saved.sourceLabel === 'string' ? saved.sourceLabel : '';
  player.heard = kept(saved.heard);
  const queue = kept(saved.queue);
  if (keep(saved.current) && queue.length) {
    // Positions shift if songs were deleted since: count what's left before each saved index.
    let pos = kept(saved.queue, saved.pos).length;
    if (queue[pos] !== saved.current) pos = Math.max(0, queue.indexOf(saved.current));
    player.queue = queue;
    player.ringStart = Math.min(kept(saved.queue, saved.ringStart).length, pos);
    player.manual = Math.max(0, kept(saved.queue, (saved.pos || 0) + 1 + (saved.manual || 0)).length - pos - 1);
    player.playAt(pos, { autoplay: false, startAt: Number(saved.time) || 0 });
  }
  player.emit('modes');
  player.emit('queue');
}

player.listeners.add((what) => {
  if (what === 'time') {
    if (Date.now() - lastTimeSave < 10000) return; // the position is saved every 10 s while playing
    lastTimeSave = Date.now();
  }
  if (['queue', 'modes', 'state', 'track', 'time'].includes(what)) saveSessionSoon();
});

function bindMediaElement(el) {
  el.preload = 'auto';
  el.addEventListener('play', () => { player.emit('state'); setPlaybackState(); });
  el.addEventListener('playing', () => { player.emit('state'); setPlaybackState(); updatePositionState(); });
  el.addEventListener('pause', () => { player.emit('state'); setPlaybackState(); updatePositionState(); });
  el.addEventListener('ended', () => { if (el === player.el()) player.ended(); });
  el.addEventListener('timeupdate', () => { if (el === player.el()) player.emit('time'); });
  el.addEventListener('seeked', updatePositionState);
  el.addEventListener('ratechange', updatePositionState);
  el.addEventListener('loadedmetadata', () => {
    if (el !== player.el() || !player.current) return;
    const entry = store.meta[player.current] || (store.meta[player.current] = {});
    if (Number.isFinite(el.duration) && entry.duration !== el.duration) {
      entry.duration = el.duration;
      store.saveMeta();
      store.emit('meta');
    }
    player.emit('time');
    updatePositionState();
  });
  el.addEventListener('error', () => {
    if (el !== player.el() || !player.current || !el.getAttribute('src')) return;
    player.error = el.error?.message || 'This file could not be played.';
    player.emit('state');
  });
}
bindMediaElement(player.audio);

// ---- media session (MPRIS / SMTC / media keys) ----

const hasMediaSession = 'mediaSession' in navigator && typeof window.MediaMetadata === 'function';

function updateMediaSession() {
  if (!hasMediaSession) return;
  if (!player.current) { navigator.mediaSession.metadata = null; setPlaybackState(); return; }
  const info = store.display(player.current);
  const artwork = player.artworkDataUrl ? [{ src: player.artworkDataUrl, sizes: '512x512' }] : [];
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: info.title, artist: info.artist, album: info.album, artwork });
  } catch (e) {
    console.warn('[music] media session metadata failed', e);
  }
  setPlaybackState();
}

function setPlaybackState() {
  if (!hasMediaSession) return;
  navigator.mediaSession.playbackState = !player.current ? 'none' : player.isPlaying() ? 'playing' : 'paused';
}

function updatePositionState() {
  if (!hasMediaSession || typeof navigator.mediaSession.setPositionState !== 'function') return;
  const el = player.el();
  if (!player.current || !Number.isFinite(el.duration) || el.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: el.duration,
      playbackRate: el.playbackRate || 1,
      position: Math.min(el.currentTime, el.duration),
    });
  } catch { /* position briefly out of range while seeking */ }
}

const MEDIA_ACTIONS = {
  play: () => player.play(),
  pause: () => player.pause(),
  stop: () => player.stop(),
  previoustrack: () => player.previous(),
  nexttrack: () => player.next(),
  seekto: (details) => {
    const el = player.el();
    if (details.fastSeek && typeof el.fastSeek === 'function') el.fastSeek(details.seekTime);
    else player.seek(details.seekTime);
  },
  seekbackward: (details) => player.seek(player.el().currentTime - (details.seekOffset || 10)),
  seekforward: (details) => player.seek(player.el().currentTime + (details.seekOffset || 10)),
};

function installMediaSessionHandlers(install) {
  if (!hasMediaSession) return;
  for (const [action, handler] of Object.entries(MEDIA_ACTIONS)) {
    try { navigator.mediaSession.setActionHandler(action, install ? handler : null); }
    catch { /* action not supported on this platform */ }
  }
}
installMediaSessionHandlers(true);
player.listeners.add((what) => { if (what === 'track') updateMediaSession(); });
store.listeners.add((what) => { if (what === 'meta' && player.current) updateMediaSession(); });

// ---------------------------------------------------------------------------
// spotDL
// ---------------------------------------------------------------------------

const SPOTIFY_RE = /(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{10,40})/gi;
const SPOTIFY_URI_RE = /spotify:(track|album|playlist|artist):([A-Za-z0-9]{10,40})/gi;

// Links that aren't Spotify. Deezer and Apple Music are DRM-protected, so their track lists are read from
// public APIs and each song is found on YouTube Music (like spotDL does). Everything else goes straight to
// yt-dlp, which supports YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud, Audiomack and many more.
const DEEZER_RE = /^https?:\/\/(?:www\.)?deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist|artist)\/(\d{1,20})/i;
const APPLE_RE = /^https?:\/\/(?:music|itunes)\.apple\.com\/([a-z]{2})\/(album|playlist|song)\/(?:[^/?#]+\/)?((?:pl\.)?[A-Za-z0-9.-]{1,80})(?:[?#]|$)/i;
const DRM_ONLY = [
  [/(?:^|\.)tidal\.com$/i, 'TIDAL'],
  [/^music\.amazon\.[a-z.]+$/i, 'Amazon Music'],
];
const SHORT_LINKS = /(?:^|\.)(?:spotify\.link|spotify\.app\.link|deezer\.page\.link|link\.deezer\.com)$/i;
// What a link to these sites probably is, for the job's label before yt-dlp has said.
const YTDLP_LIST_HINT = /[?&]list=|\/playlist|\/sets\/|\/album\/|\/albums?\b|\/likes\b|\/tracks\b/i;

// One pasted link -> a job, or { error }.
function parseOtherLink(raw) {
  let url;
  try { url = new URL(raw); } catch { return { error: `"${raw.slice(0, 60)}" isn't a valid link.` }; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'Only http(s) links can be downloaded.' };
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (SHORT_LINKS.test(host)) {
    return { error: 'Short share links (spotify.link, deezer.page.link, link.deezer.com) aren\'t supported. Open it in a browser and copy the full address.' };
  }
  const drm = DRM_ONLY.find(([re]) => re.test(host));
  if (drm) return { error: `${drm[1]} links can't be downloaded (its music is DRM-protected and has no public track list). Find the same album or playlist on Spotify, Deezer, Apple Music or YouTube Music.` };
  let m;
  if ((m = DEEZER_RE.exec(url.href))) {
    const kind = m[1].toLowerCase();
    return { job: { source: 'deezer', kind, query: `https://www.deezer.com/${kind}/${m[2]}` } };
  }
  if ((m = APPLE_RE.exec(url.href))) {
    const country = m[1].toLowerCase();
    const songInAlbum = url.searchParams.get('i');
    if (m[2].toLowerCase() === 'album' && /^\d+$/.test(songInAlbum || '')) {
      return { job: { source: 'apple', kind: 'track', query: `https://music.apple.com/${country}/song/${songInAlbum}` } };
    }
    const kind = { album: 'album', playlist: 'playlist', song: 'track' }[m[2].toLowerCase()];
    const id = m[3];
    if (kind === 'playlist' ? !/^pl\.[A-Za-z0-9-]+$/.test(id) : !/^\d+$/.test(id)) return { error: 'That Apple Music link isn\'t a song, album or playlist.' };
    // Playlists are read from their web page, so the full address (with its name) is kept.
    const query = kind === 'playlist' ? `https://music.apple.com/${country}/playlist/${url.pathname.split('/').slice(-2, -1)[0] || 'playlist'}/${id}` : `https://music.apple.com/${country}/${kind === 'track' ? 'song' : 'album'}/${id}`;
    return { job: { source: 'apple', kind, query } };
  }
  url.hash = '';
  // A YouTube video opened from a playlist or mix (watch?v=…&list=…) means that one song; a mix would
  // otherwise download dozens of songs. Playlist links (playlist?list=…) download the whole list.
  if (/(?:^|\.)(?:youtube\.com|youtu\.be)$/.test(host) && (url.searchParams.has('v') || host === 'youtu.be')) {
    ['list', 'index', 'start_radio', 'pp'].forEach((k) => url.searchParams.delete(k));
  }
  // Everything else: yt-dlp decides whether it can handle it.
  return { job: { source: 'ytdlp', kind: YTDLP_LIST_HINT.test(url.pathname + url.search) ? 'playlist' : 'track', query: url.href } };
}

// Turns what was typed into download jobs: every link in the text, or one search.
// A job's source says which tool runs it: 'spotdl' (default), 'ytdlp', 'deezer' or 'apple'.
function parseDownloadInput(text) {
  const value = String(text || '').trim();
  if (!value) return { error: 'Paste a link first.' };
  // Liked Songs: its page link, or just typing "liked songs" / "saved". spotDL's query for it is "saved".
  if (/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?collection\/tracks/i.test(value) || /^(?:liked songs|saved)$/i.test(value)) {
    return { jobs: [{ kind: 'saved', query: 'saved' }] };
  }
  const found = [];
  for (const re of [SPOTIFY_RE, SPOTIFY_URI_RE]) {
    re.lastIndex = 0;
    for (const m of value.matchAll(re)) found.push({ kind: m[1].toLowerCase(), query: `https://open.spotify.com/${m[1].toLowerCase()}/${m[2]}` });
  }
  const errors = [];
  const others = value.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  for (const raw of others) {
    if (/^https?:\/\/open\.spotify\.com\//i.test(raw)) {
      if (!new RegExp(SPOTIFY_RE.source, 'i').test(raw)) errors.push('Only Spotify track, album, playlist and artist links are supported.');
      continue;
    }
    const parsed = parseOtherLink(raw.replace(/[),.;]+$/, ''));
    if (parsed.error) errors.push(parsed.error); else found.push(parsed.job);
  }
  if (found.length) return { jobs: [...new Map(found.map((j) => [j.query, j])).values()], warning: errors[0] || '' };
  if (errors.length) return { error: errors[0] };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[\w-]+(?:\.[\w-]+)+\//.test(value)) return { error: 'Paste the full link, starting with https://' };
  if (value.length > 200 || /["%\r\n`$\\]/.test(value)) return { error: 'That search has characters that can\'t be passed to spotDL.' };
  return { jobs: [{ kind: 'search', query: value }] };
}

const downloads = {
  jobs: [],          // { id, query, kind, format, target, status, total, done, skipped, failed, listName, log[], errors[], notes:Set, controller }
  running: false,
  listeners: new Set(),
  tool: null,        // { label, status, log } for ffmpeg / deno installs
  detecting: false,
  // Spotify sign-in. status: 'unknown' | 'signed-out' | 'signing-in' | 'signed-in'
  account: { status: 'unknown', message: '', log: [], controller: null },
  emit(what) { for (const fn of this.listeners) { try { fn(what); } catch (e) { console.error(e); } } },

  signedIn() { return this.account.status === 'signed-in'; },

  async checkAccount() {
    if (this.account.status === 'signing-in') return;
    let exists = false;
    try { exists = await (await native()).fs.exists(SPOTIFY_TOKEN_FILE); } catch { /* treat as signed out */ }
    this.account.status = exists ? 'signed-in' : 'signed-out';
    this.emit('account');
  },

  // Your own Spotify app, when spotDL's shared one is refused. Both or neither.
  clientArgs() {
    const { spotifyClientId: id, spotifyClientSecret: secret } = store.config;
    return id && secret ? ['--client-id', id, '--client-secret', secret] : [];
  },

  // The sign-in, for the runs that need it (Liked Songs, private playlists). Without it spotDL reads public
  // links without Spotify's official Web API, so they keep working while Spotify has the shared spotDL app
  // blocked (429 QUOTA_EXCEEDED for a day), which happens often.
  authArgs() {
    return this.signedIn() ? ['--user-auth', '--cache-path', SPOTIFY_TOKEN_FILE, ...this.clientArgs()] : [];
  },

  // Runs spotDL with --user-auth on a throwaway lookup. spotDL (spotipy) starts a small server on
  // 127.0.0.1:9900, hands Spotify's sign-in address to a browser, and saves the token once Spotify
  // redirects back there. Finishes as soon as the token file appears.
  //
  // Handing the address to the system browser from a hidden terminal is unreliable (nothing opens, or
  // the browser starts with the app's environment and crashes), and that browser isn't signed in to
  // Spotify anyway. So on Linux/macOS BROWSER=echo makes Python print the address instead; we pick it up
  // (account.authUrl) and the Music tab opens it in a window that uses the Browser's session. On Windows
  // there is no harmless BROWSER command, so the system browser opens as before and the in-app window
  // can still be opened from the account section.
  async signIn() {
    if (this.account.status === 'signing-in') return;
    await store.ready();
    if (!store.config.command) {
      this.account = { status: 'signed-out', message: 'Set up spotDL first.', log: [], controller: null };
      this.emit('account');
      return;
    }
    const api = await native();
    const info = await getShellInfo();
    try { await api.fs.removeFile(SPOTIFY_TOKEN_FILE); } catch { /* not there */ }
    const controller = {};
    const account = { status: 'signing-in', message: '', log: [], controller, authUrl: info.windows ? spotifyAuthorizeUrl(this.clientArgs()[1]) : '' };
    this.account = account;
    this.emit('account');

    let problem = '';
    const onLine = (line) => {
      account.log.push(line);
      if (account.log.length > 200) account.log.shift();
      const url = /https:\/\/accounts\.spotify\.com\/authorize\?\S+/.exec(line);
      if (url) { account.authUrl = url[0]; account.printedUrl = true; }
      // (The sign-in address itself contains "redirect_uri", so only look for problems in other lines.)
      else if (/invalid_client|not registered|INVALID_REDIRECT|access_denied|Error|Exception|Traceback/i.test(line)) problem = line.trim();
      this.emit('account');
    };
    const args = ['url', SIGN_IN_PROBE, '--user-auth', '--cache-path', SPOTIFY_TOKEN_FILE, ...this.clientArgs()]
      .map((a) => quoteArg(a, info.windows));
    let exited = false;
    const browserEnv = info.windows ? '' : 'BROWSER=echo ';
    const run = runInTerminal(`${browserEnv}${store.config.command} ${args.join(' ')}`, { controller, onLine })
      .catch((e) => { problem = e?.message || String(e); })
      .finally(() => { exited = true; });

    const started = Date.now();
    let ok = false;
    while (!controller.cancelled) {
      await Promise.race([run, new Promise((r) => setTimeout(r, 1000))]);
      try { ok = await api.fs.exists(SPOTIFY_TOKEN_FILE); } catch { ok = false; }
      if (ok || exited || Date.now() - started > SIGN_IN_TIMEOUT_MS) break;
    }
    const cancelled = !!controller.cancelled;
    if (!exited) controller.cancel?.();
    if (this.account !== account) return;
    account.controller = null;
    account.status = ok ? 'signed-in' : 'signed-out';
    account.message = ok ? ''
      : cancelled ? 'Sign-in cancelled.'
      : /invalid_client|not registered/i.test(problem) ? 'Spotify refused spotDL\'s sign-in. Use your own Spotify app (below) and try again.'
      : /access_denied/i.test(problem) ? 'Sign-in was declined on Spotify\'s page.'
      : problem ? `Sign-in failed: ${problem.slice(0, 200)}`
      : 'Sign-in didn\'t finish. Log in on Spotify\'s page and press Agree, then try again.';
    this.emit('account');
  },

  cancelSignIn() { this.account.controller?.cancel?.(); },

  // Spotify tokens last an hour. spotDL refreshes its own when it runs, so to get a fresh one we run the
  // same throwaway lookup as sign-in (without deleting the token) and wait for the file to be rewritten.
  refreshToken(olderThan = 0) {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (!store.config.command) throw new Error('spotDL isn\'t set up.');
      const api = await native();
      const info = await getShellInfo();
      const controller = {};
      const args = ['url', SIGN_IN_PROBE, '--user-auth', '--cache-path', SPOTIFY_TOKEN_FILE, ...this.clientArgs()]
        .map((a) => quoteArg(a, info.windows));
      let exited = false;
      // BROWSER=echo: if the saved sign-in no longer works, don't pop a browser open in the background.
      const run = runInTerminal(`${info.windows ? '' : 'BROWSER=echo '}${store.config.command} ${args.join(' ')}`, { controller })
        .catch(() => {})
        .finally(() => { exited = true; });
      const started = Date.now();
      for (;;) {
        await Promise.race([run, new Promise((r) => setTimeout(r, 1000))]);
        const token = await readSpotifyToken();
        if (token && (token.expires_at || 0) > olderThan && token.expires_at * 1000 > Date.now() + 60000) break;
        if (exited || Date.now() - started > 60000) break;
      }
      if (!exited) controller.cancel?.();
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  },

  async signOut() {
    try { await (await native()).fs.removeFile(SPOTIFY_TOKEN_FILE); } catch { /* already gone */ }
    await spotifyLibrary.clear(); // the cached playlists belong to that account
    this.account = { status: 'signed-out', message: '', log: [], controller: null };
    this.emit('account');
  },

  add(parsed, format, target, origin = null) {
    for (const job of parsed) {
      this.jobs.push({
        id: randomId(), query: job.query, kind: job.kind, source: job.source || 'spotdl', format, target, origin,
        status: 'queued', total: job.kind === 'track' || job.kind === 'search' ? 1 : 0, done: 0, skipped: 0,
        listName: job.kind === 'saved' ? 'Liked Songs' : '', log: [], errors: [], notes: new Set(), controller: {},
      });
    }
    this.emit('jobs');
    this.pump();
  },

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (job.status === 'queued') { job.status = 'cancelled'; this.emit('jobs'); }
    else if (job.status === 'running') job.controller.cancel?.();
  },

  clearFinished() {
    this.jobs = this.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    this.emit('jobs');
  },

  async pump() {
    if (this.running) return;
    const job = this.jobs.find((j) => j.status === 'queued');
    if (!job) return;
    this.running = true;
    try { await this.run(job); }
    catch (e) {
      job.status = 'failed';
      job.errors.push(e?.message || String(e));
      console.error('[music] download failed', e);
    } finally {
      this.running = false;
      if (job.origin) pageButtons.notifyJob(job);
      this.emit('jobs');
      this.pump();
    }
  },

  async run(job) {
    if (job.source !== 'spotdl') return this.runYtdlp(job);
    await store.ready();
    if (!store.config.command) throw new Error('spotDL isn\'t set up yet. Use "Find spotDL" or "Choose file…" below.');
    if (this.account.status === 'unknown') await this.checkAccount();
    if (job.kind === 'saved' && !this.signedIn()) {
      job.notes.add('needs-sign-in');
      throw new Error('Liked Songs needs you to sign in to Spotify first (Download setup → Spotify account).');
    }
    const api = await native();
    const info = await getShellInfo();
    job.status = 'running';
    this.emit('jobs');

    const before = new Set(store.tracks.map((t) => t.file));
    await api.fs.ensureDir(LIBRARY_DIR);

    // Liked Songs always needs the sign-in. A playlist is tried without it first (public ones work even
    // while the shared app is blocked) and again with it if that found nothing, since it may be private.
    let useAuth = job.kind === 'saved';
    let result;
    let files;
    for (;;) {
      try { await api.fs.removeFile(M3U_FILE); } catch { /* not there */ }
      const args = [
        'download', job.query,
        '--output', `${LIBRARY_DIR}/{artists} - {title}.{output-ext}`,
        '--format', job.format,
        '--m3u', M3U_FILE,
        '--simple-tui',
        '--print-errors',
        ...(useAuth ? this.authArgs() : []),
      ].map((a) => quoteArg(a, info.windows));
      job.usedAuth = useAuth && this.signedIn();
      result = await runInTerminal(`${store.config.command} ${args.join(' ')}`, {
        controller: job.controller,
        onLine: (text) => this.parseLine(job, text),
        onPrompt: () => 'n',
      });
      await store.scan();
      files = await this.collectFiles(before);
      const retry = !useAuth && job.kind === 'playlist' && this.signedIn() && !files.length
        && !result.cancelled && !job.notes.has('ffmpeg') && !SPOTIFY_MADE_PLAYLIST.test(job.query);
      if (!retry) break;
      useAuth = true;
      job.log.push('Nothing found without signing in; trying again with your Spotify sign-in (the playlist may be private)…');
      Object.assign(job, { errors: [], done: 0, skipped: 0, total: 0, sawFound: false, controller: {} });
      job.notes.delete('private');
      this.emit('jobs');
    }

    if (job.quotaStopped) {
      job.status = 'failed';
      job.notes.delete('ratelimit');
    } else if (result.cancelled) job.status = 'cancelled';
    else if (job.notes.has('ffmpeg')) job.status = 'failed';
    else if (!files.length && (job.errors.length || job.done === 0)) job.status = 'failed';
    else job.status = 'done';

    if (files.length) await this.fileIntoPlaylist(job, files);
    job.files = files;
    player.pruneMissing();
  },

  // ---- yt-dlp: every link that isn't Spotify ----
  // YouTube, SoundCloud, Bandcamp and the rest are handed to yt-dlp as is. Deezer and Apple Music links
  // are turned into a track list first (public APIs), and each song is downloaded from a YouTube Music
  // search. The options go into a config file rather than the command line, so titles, paths and
  // yt-dlp's %(...)s templates never pass through a shell.
  async runYtdlp(job) {
    await store.ready();
    if (!store.config.ytdlpCommand) await this.detectYtdlp();
    if (!store.config.ytdlpCommand) {
      job.notes.add('no-ytdlp');
      throw new Error('yt-dlp isn\'t set up. Use "Find yt-dlp" in Download setup below.');
    }
    const api = await native();
    const info = await getShellInfo();
    job.status = 'running';
    // Until the terminal starts, Cancel only has to stop the track-list lookup.
    job.controller.cancel = () => { job.controller.cancelled = true; };
    this.emit('jobs');

    let urls = [job.query];
    const searched = job.source === 'deezer' || job.source === 'apple';
    if (searched) {
      const from = job.source === 'deezer' ? 'Deezer' : 'Apple Music';
      job.log.push(`Reading the track list from ${from}…`);
      this.emitProgress();
      const list = await (job.source === 'deezer' ? resolveDeezer(job.query) : resolveApple(job.query));
      if (job.controller.cancelled) { job.status = 'cancelled'; return; }
      const tracks = list.tracks.filter((t) => t.artist && t.title);
      if (!tracks.length) throw new Error(`${from} didn't list any songs for that link.`);
      if (list.name) job.listName = list.name;
      job.total = tracks.length;
      job.log.push(`Found ${tracks.length} song${tracks.length === 1 ? '' : 's'}. Finding each one on YouTube Music…`);
      urls = tracks.map(youtubeMusicSearchUrl);
    }

    const tools = await findSpotdlTools();
    await api.fs.ensureDir(LIBRARY_DIR);
    await api.fs.writeFile(YTDLP_BATCH_FILE, `${urls.join('\n')}\n`);
    await api.fs.writeFile(YTDLP_CONFIG_FILE, ytdlpConfig(job.format, tools, searched));
    const before = new Set(store.tracks.map((t) => t.file));
    job.ytFiles = [];

    const result = await runInTerminal(
      `${store.config.ytdlpCommand} --ignore-config --config-locations ${quoteArg(YTDLP_CONFIG_FILE, info.windows)}`,
      { controller: job.controller, onLine: (text) => this.parseYtdlpLine(job, text, searched), onPrompt: () => 'n' },
    );

    await store.scan();
    let files = [...new Set(job.ytFiles.map(baseName))].filter((f) => store.byFile.has(f));
    if (!files.length) files = store.tracks.map((t) => t.file).filter((f) => !before.has(f));
    job.missing = job.total > files.length ? job.total - files.length : 0;

    if (result.cancelled) job.status = 'cancelled';
    else if (!files.length) {
      job.status = 'failed';
      if (!job.errors.length) job.errors.push(searched ? 'None of the songs were found on YouTube Music.' : 'yt-dlp didn\'t save any audio from that link.');
    } else job.status = 'done';

    if (files.length) await this.fileIntoPlaylist(job, files);
    job.files = files;
    player.pruneMissing();
  },

  parseYtdlpLine(job, text, searched) {
    const line = text.trimEnd();
    job.log.push(line);
    if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
    let m;
    if ((m = /^MXFILE (.+)$/.exec(line.trim()))) {
      job.ytFiles.push(m[1].trim());
      job.done += 1;
    } else if (!searched && (m = /\[download\] Downloading playlist: (.+)$/.exec(line))) {
      if (!job.listName) job.listName = m[1].trim();
    } else if (!searched && (m = /\[download\] Downloading item \d+ of (\d+)/.exec(line))) {
      job.total = Number(m[1]);
      if (job.total > 1 && job.kind === 'track') job.kind = 'playlist';
    } else if (/has already been downloaded/.test(line)) {
      job.skipped += 1;
    } else if (/ffprobe and ffmpeg not found|ffmpeg not found|ffmpeg-location/i.test(line)) {
      if (!job.notes.has('ffmpeg')) job.errors.push('FFmpeg is missing. Install it (Download setup → Install FFmpeg), then try again.');
      job.notes.add('ffmpeg');
    } else if (/No supported JavaScript runtime/i.test(line)) {
      job.notes.add('deno');
    } else if (/Sign in to confirm|not a bot|HTTP Error 429/i.test(line)) {
      job.notes.add('ytblock');
      job.errors.push(line.trim());
    } else if (/Unsupported URL/i.test(line)) {
      job.errors.push('yt-dlp doesn\'t support that site or page.');
    } else if (/\bDRM\b/.test(line)) {
      job.errors.push('That page is DRM-protected, so it can\'t be downloaded.');
    } else if (/^ERROR:/.test(line.trim())) {
      job.errors.push(line.trim());
      if (job.errors.length > 30) job.errors.shift();
    } else if (/is not recognized as an internal or external command|command not found|No module named yt_dlp/i.test(line)) {
      job.errors.push('yt-dlp could not be started with the configured command.');
    }
    this.emitProgress();
  },

  // Looks for yt-dlp: on PATH, next to spotDL (pip installs it with spotDL), or as a Python module.
  async detectYtdlp() {
    if (this.detectingYtdlp) return this.detectingYtdlp;
    this.detectingYtdlp = (async () => {
      this.emit('config');
      const info = await getShellInfo();
      const candidates = [];
      const spot = store.config.command || '';
      const module = /^(.+?)\s+-m\s+spotdl\s*$/i.exec(spot);
      try {
        if (info.windows) {
          const where = await runShort('where yt-dlp 2>nul');
          for (const p of where.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) candidates.push(`"${p}"`);
          const exes = await runShort('for %f in ("%USERPROFILE%\\Downloads\\yt-dlp*.exe") do @echo %~ff');
          exes.stdout.split(/\r?\n/).map((s) => s.trim()).filter((p) => /\.exe$/i.test(p)).forEach((p) => candidates.push(`"${p}"`));
          if (module) candidates.push(`${module[1]} -m yt_dlp`);
          candidates.push('py -m yt_dlp', 'python -m yt_dlp');
        } else {
          const which = await runShort('command -v yt-dlp 2>/dev/null');
          if (which.stdout.trim()) candidates.push(quoteArg(which.stdout.trim().split('\n')[0], false));
          const sibling = /^(["']?)(\/.+)\/spotdl\1$/.exec(spot.trim());
          if (sibling) candidates.push(quoteArg(`${sibling[2]}/yt-dlp`, false));
          if (module) candidates.push(`${module[1]} -m yt_dlp`);
          candidates.push('python3 -m yt_dlp');
        }
        for (const command of [...new Set(candidates)]) {
          if (/[%\r\n]/.test(command)) continue;
          const result = await runShort(`${command} --version`);
          const version = /(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d+)?)/.exec(`${result.stdout}\n${result.stderr}`);
          if (result.code === 0 && version) {
            store.config.ytdlpCommand = command;
            store.config.ytdlpVersion = version[1];
            break;
          }
        }
        store.config.ytdlpDetectFailed = !store.config.ytdlpCommand;
        await store.saveConfig();
      } catch (e) {
        console.warn('[music] yt-dlp detection failed', e);
        store.config.ytdlpDetectFailed = true;
      }
    })().finally(() => { this.detectingYtdlp = null; this.emit('config'); });
    return this.detectingYtdlp;
  },

  async setYtdlpCommand(command) {
    const clean = String(command || '').replace(/[\r\n]/g, ' ').trim();
    if (!clean) { store.config.ytdlpCommand = ''; store.config.ytdlpVersion = ''; await store.saveConfig(); return { ok: true }; }
    if (/%/.test(clean)) return { ok: false, message: 'The command can\'t contain % signs.' };
    const result = await runShort(`${clean} --version`);
    const version = /(\d{4}\.\d{1,2}\.\d{1,2}(?:\.\d+)?)/.exec(`${result.stdout}\n${result.stderr}`);
    if (result.code !== 0 || !version) {
      return { ok: false, message: `That didn't run: ${(result.stderr || result.stdout || `exit code ${result.code}`).trim().slice(0, 200)}` };
    }
    store.config.ytdlpCommand = clean;
    store.config.ytdlpVersion = version[1];
    store.config.ytdlpDetectFailed = false;
    await store.saveConfig();
    return { ok: true };
  },

  // Which library files this job produced (including ones that already existed).
  async collectFiles(before) {
    const api = await native();
    let fromM3u = [];
    try {
      const text = await api.fs.readFile(M3U_FILE);
      fromM3u = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map(baseName);
    } catch { /* spotDL didn't write one (e.g. it failed early) */ }
    const present = fromM3u.filter((f) => store.byFile.has(f));
    if (present.length) return [...new Set(present)];
    return store.tracks.map((t) => t.file).filter((f) => !before.has(f));
  },

  async fileIntoPlaylist(job, files) {
    const target = job.target;
    if (target === 'none') return;
    if (target === 'auto') {
      if (!['album', 'playlist', 'artist', 'saved'].includes(job.kind) || !job.listName) return;
      const existing = store.playlists.find((p) => p.name.toLowerCase() === job.listName.toLowerCase());
      if (existing) await store.addToPlaylist(existing.id, files);
      else await store.createPlaylist(job.listName, files);
      return;
    }
    if (store.playlist(target)) await store.addToPlaylist(target, files);
  },

  parseLine(job, text) {
    const line = text.trimEnd();
    job.log.push(line);
    if (job.log.length > 400) job.log.splice(0, job.log.length - 400);
    let m;
    if ((m = /Found (\d+) songs? in (.+) \((\w+)\)/.exec(line))) {
      if (!job.sawFound) { job.total = 0; job.sawFound = true; }
      job.total += Number(m[1]);
      if (!job.listName) job.listName = m[2].trim();
    } else if (/Downloaded "/.test(line)) {
      job.done += 1;
    } else if (/Skipping .+\((?:file already exists|skip file found)\)/.test(line)) {
      job.done += 1; job.skipped += 1;
    } else if (/FFmpeg is not installed/i.test(line)) {
      job.notes.add('ffmpeg');
      job.errors.push('FFmpeg is missing. Use "Install FFmpeg" below, then try again.');
    } else if (/require Deno/i.test(line)) {
      job.notes.add('deno');
    } else if (/blocked by YouTube Music/i.test(line)) {
      job.notes.add('ytmusic');
    } else if ((m = /Retry will occur after:?\s*(\d+)/i.exec(line)) && Number(m[1]) > 300) {
      // spotDL would sleep for the whole block (often 86400 s), so stop it and say why.
      job.notes.add('quota');
      job.errors.push(`Spotify has blocked ${store.config.spotifyClientId ? 'your Spotify app' : 'spotDL\'s shared Spotify app'} for about ${Math.ceil(Number(m[1]) / 3600)} h (too many requests).`);
      job.quotaStopped = true;
      job.controller.cancel?.();
    } else if (/rate.?limit|rate\/request limit|429|Retry after|Retry will occur|QUOTA_EXCEEDED/i.test(line)) {
      job.notes.add('ratelimit');
    } else if (/invalid_client|INVALID_CLIENT|not registered in the developer dashboard/i.test(line)) {
      job.notes.add('auth-refused');
      job.errors.push(line.trim());
    } else if (job.kind === 'playlist' && /\b404\b|Resource not found|Not found|Invalid playlist/i.test(line)) {
      // Spotify answers 404 both for private playlists it isn't allowed to read and for its own playlists.
      job.notes.add(SPOTIFY_MADE_PLAYLIST.test(job.query) ? 'spotify-made' : 'private');
      job.errors.push(line.trim());
    } else if (/(?:LookupError|AudioProviderError|DownloaderError|SpotifyError|FFmpegError|Error:|Exception)/.test(line)) {
      job.errors.push(line.trim());
      if (job.errors.length > 30) job.errors.shift();
    } else if (/is not recognized as an internal or external command|command not found|No module named spotdl/i.test(line)) {
      job.errors.push('spotDL could not be started with the configured command.');
    }
    this.emitProgress();
  },

  emitProgress: debounce(() => downloads.emit('progress'), 80),

  async runTool(label, flag) {
    if (this.tool?.status === 'running') return;
    if (!store.config.command) { this.tool = { label, status: 'failed', log: ['Set up spotDL first.'] }; this.emit('tool'); return; }
    const info = await getShellInfo();
    this.tool = { label, status: 'running', log: [] };
    this.emit('tool');
    try {
      await runInTerminal(`${store.config.command} ${quoteArg(flag, info.windows)}`, {
        onLine: (l) => { this.tool.log.push(l); if (this.tool.log.length > 200) this.tool.log.shift(); this.emit('tool'); },
        onPrompt: () => 'n', // "already installed, overwrite?" -> no
      });
      this.tool.status = 'done';
    } catch (e) {
      this.tool.status = 'failed';
      this.tool.log.push(e?.message || String(e));
    }
    this.emit('tool');
  },

  // Looks for a working spotDL: on PATH, the prebuilt exe in Downloads, or the Python module.
  async detect() {
    if (this.detecting) return;
    this.detecting = true;
    this.emit('config');
    const info = await getShellInfo();
    const candidates = [];
    try {
      if (info.windows) {
        const where = await runShort('where spotdl 2>nul');
        for (const p of where.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) candidates.push(`"${p}"`);
        const exes = await runShort('for %f in ("%USERPROFILE%\\Downloads\\spotdl*.exe") do @echo %~ff');
        exes.stdout.split(/\r?\n/).map((s) => s.trim()).filter((p) => /\.exe$/i.test(p))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          .forEach((p) => candidates.push(`"${p}"`));
        candidates.push('py -m spotdl', 'python -m spotdl');
      } else {
        const which = await runShort('command -v spotdl 2>/dev/null');
        const p = which.stdout.trim();
        if (p) candidates.push(quoteArg(p, false));
        candidates.push('python3 -m spotdl');
      }
      for (const command of [...new Set(candidates)]) {
        if (/[%\r\n]/.test(command)) continue;
        const result = await runShort(`${command} --version`);
        const version = /(\d+\.\d+\.\d+)/.exec(`${result.stdout}\n${result.stderr}`);
        if (result.code === 0 && version) {
          store.config.command = command;
          store.config.version = version[1];
          await store.saveConfig();
          break;
        }
      }
      if (!store.config.command) store.config.detectFailed = true;
    } catch (e) {
      console.warn('[music] spotDL detection failed', e);
      store.config.detectFailed = true;
    } finally {
      this.detecting = false;
      this.emit('config');
    }
    // yt-dlp usually sits next to spotDL, so look for it once spotDL is known.
    if (!store.config.ytdlpCommand && !store.config.ytdlpDetectFailed) await this.detectYtdlp();
  },

  async setCommand(command, verify = true) {
    const clean = String(command || '').replace(/[\r\n]/g, ' ').trim();
    if (!clean) { store.config.command = ''; store.config.version = ''; await store.saveConfig(); return { ok: true }; }
    if (/%/.test(clean)) return { ok: false, message: 'The command can\'t contain % signs.' };
    if (verify) {
      const result = await runShort(`${clean} --version`);
      const version = /(\d+\.\d+\.\d+)/.exec(`${result.stdout}\n${result.stderr}`);
      if (result.code !== 0 || !version) {
        return { ok: false, message: `That didn't run: ${(result.stderr || result.stdout || `exit code ${result.code}`).trim().slice(0, 200)}` };
      }
      store.config.version = version[1];
    }
    store.config.command = clean;
    store.config.detectFailed = false;
    await store.saveConfig();
    return { ok: true };
  },
};

// ---------------------------------------------------------------------------
// yt-dlp helpers, and track lists from Deezer / Apple Music
// ---------------------------------------------------------------------------

const YTDLP_CONFIG_FILE = 'ytdlp-job.conf';
const YTDLP_BATCH_FILE = 'ytdlp-urls.txt';
const MAX_LIST_TRACKS = 2000;

// Quoting for yt-dlp's config file, which is read with Python's shlex (POSIX rules on every OS).
const confQuote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;

// YouTube Music's song search. yt-dlp names the result list after the query ("Artist - Title - songs"),
// which is how each file gets the artist and title we asked for, not YouTube's spelling.
function youtubeMusicSearchUrl({ artist, title }) {
  const query = `${artist} - ${title}`.replace(/[\r\n]+/g, ' ');
  return `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;
}

function ytdlpConfig(format, tools, searched) {
  const audioFormat = format === 'ogg' ? 'vorbis' : format;
  const opts = [
    ['--no-quiet'], ['--no-progress'], ['--no-colors'], ['--ignore-errors'],
    ['-x'], ['--audio-format', audioFormat], ['--audio-quality', '0'], ['--no-post-overwrites'],
    ['--embed-metadata'], ['--trim-filenames', '180'],
  ];
  // yt-dlp embeds cover art in these with FFmpeg alone; the others need extra Python packages.
  if (format === 'mp3' || format === 'm4a') opts.push(['--embed-thumbnail'], ['--convert-thumbnails', 'jpg']);
  if (tools.ffmpeg) opts.push(['--ffmpeg-location', tools.ffmpeg]);
  if (tools.deno) opts.push(['--js-runtimes', `deno:${tools.deno}`]);
  if (searched) {
    opts.push(
      ['--playlist-items', '1'],
      ['--parse-metadata', 'playlist_title:^(?P<artist>.+?) - (?P<title>.+) - songs$'],
      ['-o', `${LIBRARY_DIR}/%(artist,uploader)s - %(title)s.%(ext)s`],
    );
  } else {
    opts.push(['-o', `${LIBRARY_DIR}/%(artist,creator,uploader,channel)s - %(track,title)s.%(ext)s`]);
  }
  opts.push(['--print', 'after_move:MXFILE %(filepath)s'], ['--batch-file', YTDLP_BATCH_FILE]);
  return `${opts.map(([flag, value]) => (value === undefined ? flag : `${flag} ${confQuote(value)}`)).join('\n')}\n`;
}

// FFmpeg and Deno that spotDL downloaded (Install FFmpeg / Install Deno), so yt-dlp can use them too.
async function findSpotdlTools() {
  const info = await getShellInfo();
  const found = {};
  try {
    const result = info.windows
      ? await runShort('for %t in (ffmpeg deno) do @if exist "%USERPROFILE%\\.spotdl\\%t.exe" echo %t=%USERPROFILE%\\.spotdl\\%t.exe')
      : await runShort('for d in "$HOME/.config/spotdl" "$HOME/.spotdl"; do for t in ffmpeg deno; do [ -x "$d/$t" ] && echo "$t=$d/$t"; done; done; true');
    for (const line of result.stdout.split(/\r?\n/)) {
      const m = /^(ffmpeg|deno)=(.+)$/.exec(line.trim());
      if (m && !found[m[1]]) found[m[1]] = m[2];
    }
  } catch { /* use whatever is on PATH */ }
  return found;
}

async function fetchJson(url, what) {
  const result = await (await native()).net.fetch(url);
  if (result.code) throw new Error(`${what} answered ${result.code}${result.stderr ? ` (${result.stderr})` : ''}.`);
  try { return JSON.parse(result.stdout); } catch { throw new Error(`${what} sent something that isn't JSON.`); }
}

// https://www.deezer.com/<kind>/<id> -> { name, tracks: [{ artist, title, album }] }
async function resolveDeezer(link) {
  const [, kind, id] = /\/(track|album|playlist|artist)\/(\d+)/.exec(link);
  const get = async (path) => {
    const data = await fetchJson(`https://api.deezer.com/${path}`, 'Deezer');
    if (data?.error) {
      const msg = data.error.message || data.error.type || 'unknown error';
      throw new Error(kind === 'playlist' && /no data|not found|permission/i.test(msg)
        ? 'Deezer couldn\'t open this playlist. Private playlists can\'t be read; make it public on Deezer and try again.'
        : `Deezer: ${msg}`);
    }
    return data;
  };
  const toTrack = (t, album = '') => ({ artist: t.artist?.name || '', title: t.title || '', album: t.album?.title || album });
  // Album and playlist answers include the first tracks; the rest come in pages.
  const allTracks = async (base, first, total) => {
    const list = [...(first || [])];
    while (list.length < Math.min(total || 0, MAX_LIST_TRACKS)) {
      const page = await get(`${base}/tracks?index=${list.length}&limit=100`);
      if (!page.data?.length) break;
      list.push(...page.data);
    }
    return list;
  };
  if (kind === 'track') return { name: '', tracks: [toTrack(await get(`track/${id}`))] };
  if (kind === 'album') {
    const album = await get(`album/${id}`);
    const tracks = await allTracks(`album/${id}`, album.tracks?.data, album.nb_tracks);
    return { name: album.title || '', tracks: tracks.map((t) => toTrack(t, album.title)) };
  }
  if (kind === 'playlist') {
    const playlist = await get(`playlist/${id}`);
    const tracks = await allTracks(`playlist/${id}`, playlist.tracks?.data, playlist.nb_tracks);
    return { name: playlist.title || '', tracks: tracks.map((t) => toTrack(t)) };
  }
  const artist = await get(`artist/${id}`);
  const top = await get(`artist/${id}/top?limit=50`);
  return { name: artist.name ? `${artist.name} (top songs)` : '', tracks: (top.data || []).map((t) => toTrack(t)) };
}

// https://music.apple.com/<cc>/(song|album)/<id> or .../playlist/<name>/pl.<id>
// Songs and albums come from the iTunes lookup API. Playlists aren't in it, so their songs are read from
// the playlist's web page (its schema.org data lists every song's link) and then looked up.
async function resolveApple(link) {
  const m = /music\.apple\.com\/([a-z]{2})\/(song|album|playlist)\/(?:[^/]+\/)?([^/?#]+)$/.exec(link);
  if (!m) throw new Error('That Apple Music link isn\'t a song, album or playlist.');
  const [, country, kind, id] = m;
  const lookup = async (ids, songsOfAlbum = false) => {
    const data = await fetchJson(`https://itunes.apple.com/lookup?id=${ids}&country=${country}${songsOfAlbum ? '&entity=song&limit=300' : ''}`, 'Apple Music');
    return Array.isArray(data?.results) ? data.results : [];
  };
  const toTrack = (r) => ({ artist: r.artistName || '', title: r.trackName || '', album: r.collectionName || '' });
  const songs = (results) => results.filter((r) => r.wrapperType === 'track' && r.kind === 'song');
  if (kind === 'song') return { name: '', tracks: songs(await lookup(id)).map(toTrack) };
  if (kind === 'album') {
    const results = await lookup(id, true);
    const album = results.find((r) => r.wrapperType === 'collection');
    const tracks = songs(results).sort((a, b) => (a.discNumber - b.discNumber) || (a.trackNumber - b.trackNumber));
    return { name: album?.collectionName || '', tracks: tracks.map(toTrack) };
  }
  let page;
  try {
    page = await (await native()).net.fetch(link);
  } catch (e) {
    throw new Error(/too large/i.test(e?.message || '') ? 'That Apple Music playlist is too big to read.' : `Couldn't open the Apple Music page: ${e?.message || e}`);
  }
  if (page.code) throw new Error(`Apple Music answered ${page.code}. Check that the playlist is public.`);
  let info = null;
  for (const block of page.stdout.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(block[1]);
      if (data && Array.isArray(data.track)) { info = data; break; }
    } catch { /* not that one */ }
  }
  if (!info) throw new Error('Couldn\'t read the songs from Apple Music\'s playlist page.');
  const ids = info.track
    .map((t) => /[?&]i=(\d+)/.exec(t.url || '')?.[1] || /\/song\/(?:[^/]+\/)?(\d+)/.exec(t.url || '')?.[1])
    .filter(Boolean)
    .slice(0, MAX_LIST_TRACKS);
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 150) {
    for (const r of songs(await lookup(ids.slice(i, i + 150).join(',')))) byId.set(String(r.trackId), r);
  }
  const tracks = ids.map((tid) => byId.get(tid)).filter(Boolean).map(toTrack);
  return { name: String(info.name || '').trim(), tracks };
}

// ---------------------------------------------------------------------------
// your Spotify playlists (read with spotDL's sign-in token)
// ---------------------------------------------------------------------------

async function readSpotifyToken() {
  try { return JSON.parse(await (await native()).fs.readFile(SPOTIFY_TOKEN_FILE)); } catch { return null; }
}

class SpotifyApiError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}

// Your playlists and their songs are kept in spotify-cache.json (this mod's data folder), so the list
// shows up instantly, works while Spotify is rate-limiting, and a playlist's songs are only fetched
// again when Spotify says the playlist changed (its snapshot id). Signing out deletes the cache.
const SPOTIFY_CACHE_FILE = 'spotify-cache.json';
const SPOTIFY_CACHE_VERSION = 1;
const SPOTIFY_REFRESH_AFTER_MS = 15 * 60 * 1000; // re-check Spotify when the view opens after this long
const SPOTIFY_MAX_TRACKS = 10000;                // per list, a safety cap

const spotifyLibrary = {
  status: 'idle',            // idle | loading (nothing cached yet) | ready | error (nothing cached)
  refreshing: false,         // talking to Spotify while showing the cached copy
  playlists: [],             // [{ id, name, url, snapshotId, isPrivate, collaborative, owner, ownedByMe, total, image }]
  likedTotal: null,
  likedFirstAddedAt: '',     // newest Liked Songs entry, to tell whether Liked Songs changed
  me: null,
  updatedAt: 0,              // when the playlist list last came from Spotify
  contents: {},              // playlist id (or 'saved') -> { snapshotId, fetchedAt, tracks: [...] }
  contentErrors: {},         // playlist id -> message, for this session only
  error: '',
  errorKind: '',             // 'quota' | 'ratelimit' | 'auth' | ''
  cacheLoaded: false,
  listeners: new Set(),
  emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { console.error(e); } } },

  // ---- cache ----
  async loadCache() {
    if (this.cacheLoaded) return;
    this.cacheLoaded = true;
    const cache = await readJson(SPOTIFY_CACHE_FILE, null);
    if (!cache || cache.version !== SPOTIFY_CACHE_VERSION || !Array.isArray(cache.playlists)) return;
    Object.assign(this, {
      playlists: cache.playlists,
      likedTotal: cache.likedTotal ?? null,
      likedFirstAddedAt: cache.likedFirstAddedAt || '',
      me: cache.me || null,
      updatedAt: cache.updatedAt || 0,
      contents: cache.contents && typeof cache.contents === 'object' ? cache.contents : {},
    });
    if (this.status === 'idle' || this.status === 'loading') this.status = 'ready';
    this.emit();
  },

  saveCache: debounce(() => spotifyLibrary.writeCache().catch((e) => console.warn('[music] saving the Spotify cache failed', e)), 800),

  async writeCache() {
    if (!this.me) return;
    const api = await native();
    const temp = `${SPOTIFY_CACHE_FILE}.tmp`;
    await api.fs.writeFile(temp, JSON.stringify({
      version: SPOTIFY_CACHE_VERSION,
      me: this.me,
      updatedAt: this.updatedAt,
      likedTotal: this.likedTotal,
      likedFirstAddedAt: this.likedFirstAddedAt,
      playlists: this.playlists,
      contents: this.contents,
    }));
    await api.fs.move(temp, SPOTIFY_CACHE_FILE);
  },

  // Signing out (or a different account) forgets everything, including the file on disk.
  async clear() {
    this.stopSync = true;
    Object.assign(this, {
      status: 'idle', refreshing: false, playlists: [], likedTotal: null, likedFirstAddedAt: '', me: null,
      updatedAt: 0, contents: {}, contentErrors: {}, error: '', errorKind: '', cacheLoaded: true,
    });
    try { await (await native()).fs.removeFile(SPOTIFY_CACHE_FILE); } catch { /* not there */ }
    this.emit();
  },

  hasData() { return !!this.me; },
  isStale() { return Date.now() - this.updatedAt > SPOTIFY_REFRESH_AFTER_MS; },

  // ---- Spotify Web API ----
  async accessToken({ force = false } = {}) {
    let token = await readSpotifyToken();
    if (!token?.access_token) throw new SpotifyApiError('Sign in to Spotify first.', 'auth');
    if (!force && (token.expires_at || 0) * 1000 > Date.now() + 60000) return token.access_token;
    await downloads.refreshToken(token.expires_at || 0);
    token = await readSpotifyToken();
    if (!token?.access_token || (token.expires_at || 0) * 1000 <= Date.now()) {
      throw new SpotifyApiError('Your Spotify sign-in expired and couldn\'t be renewed. Sign in again.', 'auth');
    }
    return token.access_token;
  },

  async get(path) {
    const url = path.startsWith('https://') ? path : `https://api.spotify.com/v1${path}`;
    if (!url.startsWith('https://api.spotify.com/v1/')) throw new Error('unexpected Spotify address');
    let response = await fetch(url, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
    if (response.status === 401) {
      response = await fetch(url, { headers: { Authorization: `Bearer ${await this.accessToken({ force: true })}` } });
    }
    if (response.ok) return response.json();
    let reason = '';
    try { const body = await response.json(); reason = body?.error?.reason || body?.error?.message || ''; } catch { /* not JSON */ }
    if (response.status === 429) {
      const wait = Number(response.headers.get('retry-after')) || 0;
      if (reason === 'QUOTA_EXCEEDED' || wait > 3600) {
        throw new SpotifyApiError(`Spotify has blocked the shared spotDL app for everyone${wait ? ` for about ${Math.ceil(wait / 3600)} h` : ''} (too many requests).`, 'quota');
      }
      throw new SpotifyApiError(`Spotify is rate-limiting requests. Try again in ${wait || 30} s.`, 'ratelimit');
    }
    if (response.status === 401 || response.status === 403) {
      throw new SpotifyApiError(`Spotify refused the request (${response.status}${reason ? `: ${reason}` : ''}). Sign in again.`, 'auth');
    }
    const error = new SpotifyApiError(`Spotify answered ${response.status}${reason ? `: ${reason}` : ''}.`, '');
    error.status = response.status;
    throw error;
  },

  // Every page of a paged list (playlists, playlist items, liked songs).
  async getAll(first, max = SPOTIFY_MAX_TRACKS) {
    const items = [];
    let next = first;
    while (next && items.length < max) {
      const page = await this.get(next);
      items.push(...(page.items || []).filter(Boolean));
      next = page.next || null;
    }
    return items;
  },

  // ---- the playlist list ----
  async load() {
    if (this.refreshing) return;
    this.refreshing = true;
    await this.loadCache();
    this.stopSync = false;
    if (!this.hasData()) this.status = 'loading';
    this.error = '';
    this.errorKind = '';
    this.emit();
    try {
      const me = await this.get('/me');
      if (this.me && this.me.id !== me.id) { this.contents = {}; } // a different account: old songs don't apply
      const items = await this.getAll('/me/playlists?limit=50', 2000);
      let likedTotal = null;
      let likedFirstAddedAt = '';
      try {
        const liked = await this.get('/me/tracks?limit=1');
        likedTotal = liked.total ?? null;
        likedFirstAddedAt = liked.items?.[0]?.added_at || '';
      } catch { /* the list is still useful */ }
      const pickImage = (images) => {
        const list = (images || []).filter((i) => i?.url);
        const small = list.filter((i) => !i.width || i.width >= 60).sort((a, b) => (a.width || 0) - (b.width || 0));
        return (small[0] || list[0])?.url || '';
      };
      this.me = { id: me.id, name: me.display_name || me.id };
      this.likedTotal = likedTotal;
      this.likedFirstAddedAt = likedFirstAddedAt;
      // Spotify's own playlists (Discover Weekly, Daily Mix, editorial) can't be read by spotDL, so skip them.
      this.playlists = items.filter((p) => p.id && !/^37i9dQZ/.test(p.id)).map((p) => ({
        id: p.id,
        name: p.name || 'Untitled playlist',
        url: `https://open.spotify.com/playlist/${p.id}`,
        snapshotId: p.snapshot_id || '',
        isPrivate: p.public === false,
        collaborative: !!p.collaborative,
        owner: p.owner?.display_name || p.owner?.id || '',
        ownedByMe: p.owner?.id === me.id,
        total: p.tracks?.total ?? p.items?.total ?? null,
        image: pickImage(p.images),
      }));
      // Drop songs of playlists that are gone.
      const keep = new Set([...this.playlists.map((p) => p.id), 'saved']);
      for (const id of Object.keys(this.contents)) if (!keep.has(id)) delete this.contents[id];
      this.updatedAt = Date.now();
      this.status = 'ready';
      this.saveCache();
    } catch (e) {
      console.warn('[music] loading Spotify playlists failed', e);
      this.error = e instanceof TypeError ? `Couldn't reach Spotify (${e.message}).` : (e?.message || String(e));
      this.errorKind = e?.kind || '';
      if (!this.hasData()) this.status = 'error';
    }
    this.refreshing = false;
    this.emit();
    if (this.status === 'ready' && !this.error) this.syncContents();
  },

  // ---- songs of each playlist ----
  // Which cached lists are out of date: playlists whose snapshot changed, Liked Songs when its count or
  // newest entry changed. Private playlists and Liked Songs are kept in the cache; others on demand.
  needsContents(id) {
    const cached = this.contents[id];
    if (!cached) return true;
    if (id === 'saved') return cached.total !== this.likedTotal || cached.firstAddedAt !== this.likedFirstAddedAt;
    const p = this.playlists.find((x) => x.id === id);
    return !!p && cached.snapshotId !== p.snapshotId;
  },

  async syncContents() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const wanted = [
        ...(this.likedTotal != null ? ['saved'] : []),
        ...this.playlists.filter((p) => p.isPrivate).map((p) => p.id),
        // playlists that were opened once stay fresh too
        ...this.playlists.filter((p) => !p.isPrivate && this.contents[p.id]).map((p) => p.id),
      ];
      for (const id of wanted) {
        if (this.stopSync) break;
        if (!this.needsContents(id)) continue;
        const ok = await this.fetchContents(id);
        if (!ok && (this.errorKind === 'quota' || this.errorKind === 'ratelimit' || this.errorKind === 'auth')) break;
        await new Promise((r) => setTimeout(r, 250)); // be gentle with Spotify's rate limit
      }
    } finally {
      this.syncing = false;
    }
  },

  fetching: new Set(),

  // Fetches one list's songs into the cache. Returns false on failure.
  async fetchContents(id) {
    if (this.fetching.has(id)) return true;
    this.fetching.add(id);
    delete this.contentErrors[id];
    this.emit();
    try {
      let raw;
      if (id === 'saved') {
        raw = await this.getAll('/me/tracks?limit=50');
      } else {
        const fields = 'next,items(added_at,is_local,track(id,name,type,duration_ms,artists(name),album(name,images)),item(id,name,type,duration_ms,artists(name),album(name,images)))';
        try {
          raw = await this.getAll(`/playlists/${encodeURIComponent(id)}/tracks?limit=100&fields=${encodeURIComponent(fields)}`);
        } catch (e) {
          // Newer API versions name it /items; try that before giving up.
          if (e?.status !== 404 && e?.status !== 410) throw e;
          raw = await this.getAll(`/playlists/${encodeURIComponent(id)}/items?limit=100&fields=${encodeURIComponent(fields)}`);
        }
      }
      const tracks = raw
        .map((entry) => ({ entry, t: entry.track || entry.item }))
        .filter(({ t }) => t && t.name && (t.type === undefined || t.type === 'track'))
        .map(({ entry, t }) => ({
          id: t.id || '',
          name: t.name,
          artists: (t.artists || []).map((a) => a?.name).filter(Boolean).join(', '),
          album: t.album?.name || '',
          durationMs: t.duration_ms || 0,
          url: t.id ? `https://open.spotify.com/track/${t.id}` : '',
          local: !!entry.is_local,
          addedAt: entry.added_at || '',
        }));
      const p = this.playlists.find((x) => x.id === id);
      this.contents[id] = id === 'saved'
        ? { fetchedAt: Date.now(), total: this.likedTotal, firstAddedAt: this.likedFirstAddedAt, tracks }
        : { fetchedAt: Date.now(), snapshotId: p?.snapshotId || '', tracks };
      this.saveCache();
      return true;
    } catch (e) {
      console.warn('[music] loading playlist songs failed', id, e);
      this.contentErrors[id] = e?.message || String(e);
      if (e?.kind) { this.error = e.message; this.errorKind = e.kind; }
      return false;
    } finally {
      this.fetching.delete(id);
      this.emit();
    }
  },
};

// ---------------------------------------------------------------------------
// importing files
// ---------------------------------------------------------------------------

async function importDroppedFiles(fileList) {
  const api = await native();
  await api.fs.ensureDir(LIBRARY_DIR);
  const added = [];
  for (const file of fileList) {
    if (!kindOf(file.name)) continue;
    const name = store.uniqueName(file.name);
    await api.fs.writeBytes(`${LIBRARY_DIR}/${name}`, new Uint8Array(await file.arrayBuffer()));
    store.byFile.set(name, { file: name }); // reserve the name for the next file in this batch
    added.push(name);
  }
  await store.scan();
  return added;
}

// Copies files picked in the native dialog. Uses the shell so big files never pass through the renderer.
async function importPickedFiles() {
  const api = await native();
  const info = await getShellInfo();
  const paths = await api.dialog.pickFiles({ title: 'Add music to your library', multiple: true });
  if (!paths?.length) return [];
  await api.fs.ensureDir(LIBRARY_DIR);
  const added = [];
  const commands = [];
  for (const source of paths) {
    const name = baseName(source);
    if (!kindOf(name)) continue;
    const target = store.uniqueName(name);
    store.byFile.set(target, { file: target });
    try {
      commands.push(info.windows
        ? `copy /Y ${quoteArg(source, true)} ${quoteArg(`${LIBRARY_DIR}\\${target}`, true)} >nul`
        : `cp -f ${quoteArg(source, false)} ${quoteArg(`${LIBRARY_DIR}/${target}`, false)}`);
      added.push(target);
    } catch (e) {
      console.warn('[music] skipped', source, e.message);
    }
  }
  if (commands.length) {
    const line = commands.join(info.windows ? ' & ' : ' ; ');
    await runInTerminal(line);
  }
  await store.scan();
  return added.filter((f) => store.byFile.has(f));
}

// Copies the libraries (plus playlists and settings, where there are any) of the mods this one
// replaced. Runs in the terminal so a big library can't hit shell.run's time limit.
async function importLegacyData() {
  const info = await getShellInfo();
  const commands = [];
  for (const legacy of LEGACY_DATA) {
    if (info.windows) {
      const flags = '/XC /XN /XO /NFL /NDL /NJH /NJS /NP >nul';
      if (legacy.files.length) commands.push(`robocopy "..\\${legacy.dir}" "." ${legacy.files.join(' ')} ${flags}`);
      commands.push(`robocopy "..\\${legacy.dir}\\${legacy.library}" "${LIBRARY_DIR}" /E ${flags}`);
    } else {
      for (const file of legacy.files) commands.push(`[ -f ../${legacy.dir}/${file} ] && cp -n ../${legacy.dir}/${file} ./`);
      commands.push(`[ -d ../${legacy.dir}/${legacy.library} ] && cp -rn ../${legacy.dir}/${legacy.library}/. ${LIBRARY_DIR}/`);
    }
  }
  await runInTerminal(commands.join(info.windows ? ' & ' : ' ; '));
}

// ---------------------------------------------------------------------------
// view
// ---------------------------------------------------------------------------

function render(container) {
  container.classList.add('mx-root');
  container.innerHTML = `
    <nav class="mx-tabs" role="tablist">
      <button class="mx-tab active" data-view="library">${icon('library_music')}Library</button>
      <button class="mx-tab" data-view="download">${icon('download')}Download<span class="mx-tab-badge" hidden></span></button>
      <button class="mx-tab" data-view="streaming">${icon('cast')}Streaming</button>
    </nav>

    <div class="mx-views">
      <section class="mx-view mx-library" data-view="library">
        <aside class="mx-sidebar">
          <div class="mx-side-heading">Library</div>
          <button class="mx-side-item" data-list="all">${icon('queue_music')}<span class="mx-side-name">All tracks</span><span class="mx-side-count" data-count="all"></span></button>
          <div class="mx-side-heading">
            <span>Playlists</span>
            <button class="mx-icon-btn" data-action="new-playlist" title="New playlist">${icon('add')}</button>
          </div>
          <div class="mx-playlists"></div>
          <div class="mx-side-footer">
            <button class="mx-btn mx-btn-ghost" data-action="add-files">${icon('upload_file')}Add files…</button>
          </div>
        </aside>

        <div class="mx-main">
          <header class="mx-list-header">
            <div class="mx-list-titles">
              <div class="mx-eyebrow"></div>
              <h2 class="mx-list-title"></h2>
              <div class="mx-list-sub"></div>
            </div>
            <div class="mx-list-actions">
              <button class="mx-btn mx-btn-primary" data-action="play-list">${icon('play_arrow')}Play</button>
              <button class="mx-btn" data-action="shuffle-list">${icon('shuffle')}Shuffle</button>
              <button class="mx-icon-btn" data-action="list-menu" title="Playlist options">${icon('more_horiz')}</button>
            </div>
          </header>
          <div class="mx-filter-row">
            ${icon('search')}
            <input class="mx-filter" type="search" placeholder="Filter by title, artist or album">
          </div>
          <div class="mx-video-mount" hidden></div>
          <div class="mx-tracklist" tabindex="-1"></div>
          <div class="mx-drop-overlay" hidden>${icon('upload')}<div>Drop to add to your library</div></div>
        </div>
      </section>

      <section class="mx-view mx-download" data-view="download" hidden></section>
      <section class="mx-view mx-streaming" data-view="streaming" hidden></section>
    </div>

    <footer class="mx-player">
      <div class="mx-np">
        <div class="mx-np-art">${icon('music_note')}</div>
        <div class="mx-np-text">
          <div class="mx-np-title">Nothing playing</div>
          <div class="mx-np-artist">Pick a track to start</div>
        </div>
      </div>
      <div class="mx-transport">
        <div class="mx-controls">
          <button class="mx-ctl" data-action="shuffle" title="Shuffle">${icon('shuffle')}</button>
          <button class="mx-ctl" data-action="prev" title="Previous (restarts the song after ${RESTART_THRESHOLD_SECONDS}s)">${icon('skip_previous')}</button>
          <button class="mx-ctl mx-ctl-play" data-action="toggle" title="Play / pause">${icon('play_arrow')}</button>
          <button class="mx-ctl" data-action="next" title="Next">${icon('skip_next')}</button>
          <button class="mx-ctl" data-action="repeat" title="Repeat">${icon('repeat')}</button>
        </div>
        <div class="mx-seek-row">
          <span class="mx-time mx-time-current">0:00</span>
          <input class="mx-range mx-seek" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek">
          <span class="mx-time mx-time-total">0:00</span>
        </div>
      </div>
      <div class="mx-volume">
        <button class="mx-ctl mx-ctl-small" data-action="queue" title="Queue" aria-expanded="false">${icon('queue_music')}</button>
        <button class="mx-ctl mx-ctl-small" data-action="mute" title="Mute">${icon('volume_up')}</button>
        <input class="mx-range mx-volume-range" type="range" min="0" max="1" step="0.01" value="1" aria-label="Volume">
      </div>
    </footer>
    <aside class="mx-queue" hidden aria-label="Queue"></aside>
    <input type="file" class="mx-file-input" accept="audio/*,video/*" multiple hidden>
  `;

  const libraryView = $(container, '.mx-library');
  const downloadView = $(container, '.mx-download');
  const streamingView = $(container, '.mx-streaming');
  const playlistsEl = $(container, '.mx-playlists');
  const tracklist = $(container, '.mx-tracklist');
  const filterInput = $(container, '.mx-filter');
  const videoMount = $(container, '.mx-video-mount');
  const dropOverlay = $(container, '.mx-drop-overlay');
  const fileInput = $(container, '.mx-file-input');
  const seek = $(container, '.mx-seek');
  const volumeRange = $(container, '.mx-volume-range');
  const tabBadge = $(container, '.mx-tab-badge');

  let selected = 'all';          // 'all' | playlist id
  let renamingId = null;
  let creatingPlaylist = false;
  let seeking = false;
  let streamingHandle = null;
  let downloadRendered = false;
  let menuEl = null;

  // ---- video element lives in the library view ----
  const video = document.createElement('video');
  video.className = 'mx-video';
  video.playsInline = true;
  video.controls = false;
  video.addEventListener('click', () => player.toggle());
  videoMount.appendChild(video);
  player.video = video;
  bindMediaElement(video);

  // ---------------- tabs ----------------
  function showView(name) {
    container.querySelectorAll('.mx-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    container.querySelectorAll('.mx-view').forEach((v) => { v.hidden = v.dataset.view !== name; });
    // Streaming pages have their own player controls, so ours would just take up space.
    container.classList.toggle('mx-streaming-active', name === 'streaming');
    if (name === 'streaming') openQueue(false); // the player bar (and its queue) is hidden there
    if (name === 'download' && !downloadRendered) { downloadRendered = true; renderDownload(); }
    if (name === 'streaming' && !streamingHandle) {
      streamingHandle = window.ModAPI.musicMod.mountStreamingView(streamingView);
    } else {
      streamingHandle?.syncVisibility();
    }
  }
  container.querySelectorAll('.mx-tab').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

  // The streaming webview floats above the DOM, so tell it when the whole tab is hidden/shown
  // (site.js toggles an `is-active` class; older shells set style.display).
  new MutationObserver(() => streamingHandle?.syncVisibility())
    .observe(container, { attributes: true, attributeFilter: ['class', 'style'] });

  // ---------------- current list ----------------
  function currentFiles() {
    if (selected === 'all') return store.tracks.map((t) => t.file);
    const p = store.playlist(selected);
    return p ? p.tracks.filter((f) => store.byFile.has(f)) : [];
  }

  function visibleFiles() {
    const q = filterInput.value.trim().toLowerCase();
    const files = currentFiles();
    if (!q) return files;
    return files.filter((f) => {
      const d = store.display(f);
      return `${d.title} ${d.artist} ${d.album} ${f}`.toLowerCase().includes(q);
    });
  }

  function listLabel() {
    if (selected === 'all') return 'All tracks';
    return store.playlist(selected)?.name || 'Playlist';
  }

  // ---------------- sidebar ----------------
  function renderSidebar() {
    $(container, '[data-count="all"]').textContent = store.tracks.length || '';
    $(container, '[data-list="all"]').classList.toggle('active', selected === 'all');

    playlistsEl.innerHTML = '';
    for (const p of store.playlists) {
      const count = p.tracks.filter((f) => store.byFile.has(f)).length;
      const item = document.createElement('div');
      item.className = 'mx-side-item mx-playlist-item';
      item.classList.toggle('active', selected === p.id);
      item.dataset.list = p.id;
      item.tabIndex = 0;
      if (renamingId === p.id) {
        item.innerHTML = `${icon('playlist_play')}<input class="mx-inline-input" maxlength="80" value="${escapeHtml(p.name)}">`;
        const input = $(item, 'input');
        let done = false;
        const commit = async (save) => {
          if (done) return;
          done = true;
          renamingId = null;
          if (save) await store.renamePlaylist(p.id, input.value);
          renderAll();
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') commit(true);
          if (e.key === 'Escape') commit(false);
        });
        input.addEventListener('blur', () => commit(true));
        requestAnimationFrame(() => { input.focus(); input.select(); });
      } else {
        const playingHere = player.current && player.sourceLabel === `playlist:${p.id}`;
        item.innerHTML = `${icon(playingHere && player.isPlaying() ? 'graphic_eq' : 'playlist_play')}<span class="mx-side-name">${escapeHtml(p.name)}</span><span class="mx-side-count">${count || ''}</span>`;
        item.addEventListener('click', () => select(p.id));
        item.addEventListener('keydown', (e) => { if (e.key === 'Enter') select(p.id); });
        item.addEventListener('contextmenu', (e) => { e.preventDefault(); openPlaylistMenu(p, e.clientX, e.clientY); });
      }
      // drop tracks onto a playlist to add them
      item.addEventListener('dragover', (e) => {
        if (!e.dataTransfer.types.includes('application/x-mx-tracks')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        item.classList.add('drop-target');
      });
      item.addEventListener('dragleave', () => item.classList.remove('drop-target'));
      item.addEventListener('drop', async (e) => {
        item.classList.remove('drop-target');
        const raw = e.dataTransfer.getData('application/x-mx-tracks');
        if (!raw) return;
        e.preventDefault();
        e.stopPropagation();
        const added = await store.addToPlaylist(p.id, JSON.parse(raw));
        toast(added ? `Added ${added} to ${p.name}` : `Already in ${p.name}`);
      });
      playlistsEl.appendChild(item);
    }

    if (creatingPlaylist) {
      const row = document.createElement('div');
      row.className = 'mx-side-item mx-playlist-item';
      row.innerHTML = `${icon('playlist_add')}<input class="mx-inline-input" maxlength="80" placeholder="Playlist name">`;
      const input = $(row, 'input');
      let done = false;
      const commit = async (save) => {
        if (done) return;
        done = true;
        creatingPlaylist = false;
        if (save && input.value.trim()) {
          const p = await store.createPlaylist(input.value);
          selected = p.id;
        }
        renderAll();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit(true);
        if (e.key === 'Escape') commit(false);
      });
      input.addEventListener('blur', () => commit(true));
      playlistsEl.appendChild(row);
      requestAnimationFrame(() => input.focus());
    } else if (!store.playlists.length) {
      const empty = document.createElement('div');
      empty.className = 'mx-side-empty';
      empty.textContent = 'No playlists yet. Downloaded albums and playlists show up here.';
      playlistsEl.appendChild(empty);
    }
  }

  function select(id) {
    selected = id;
    filterInput.value = '';
    renderAll();
    tracklist.scrollTop = 0;
  }

  $(container, '[data-list="all"]').addEventListener('click', () => select('all'));
  $(container, '[data-action="new-playlist"]').addEventListener('click', () => { creatingPlaylist = true; renderSidebar(); });

  // ---------------- header ----------------
  function renderHeader() {
    const files = currentFiles();
    const total = files.reduce((sum, f) => sum + (store.meta[f]?.duration || 0), 0);
    $(container, '.mx-eyebrow').textContent = selected === 'all' ? 'Library' : 'Playlist';
    $(container, '.mx-list-title').textContent = listLabel();
    $(container, '.mx-list-sub').textContent = files.length
      ? `${files.length} track${files.length === 1 ? '' : 's'}${total ? ` · ${formatTime(total)}` : ''}`
      : '';
    $(container, '[data-action="list-menu"]').hidden = selected === 'all';
    $(container, '[data-action="play-list"]').disabled = !files.length;
    $(container, '[data-action="shuffle-list"]').disabled = !files.length;
  }

  function sourceKey() { return selected === 'all' ? 'all' : `playlist:${selected}`; }

  $(container, '[data-action="play-list"]').addEventListener('click', () => {
    const files = visibleFiles();
    if (!files.length) return;
    player.setShuffle(false);
    player.playList(files, files[0], sourceKey());
  });
  $(container, '[data-action="shuffle-list"]').addEventListener('click', () => {
    const files = visibleFiles();
    if (!files.length) return;
    player.shuffle = true;
    player.playList(files, files[Math.floor(Math.random() * files.length)], sourceKey());
    player.emit('modes');
  });
  $(container, '[data-action="list-menu"]').addEventListener('click', (e) => {
    const p = store.playlist(selected);
    if (!p) return;
    const r = e.currentTarget.getBoundingClientRect();
    openPlaylistMenu(p, r.right, r.bottom + 4, true);
  });

  function openPlaylistMenu(p, x, y, alignRight = false) {
    showMenu(x, y, [
      { label: 'Rename', icon: 'edit', run: () => { selected = p.id; renamingId = p.id; renderAll(); } },
      { label: 'Rescan artwork', icon: 'image_search', disabled: !p.tracks.length, run: () => {
        scanner.rescanArt(p.tracks.filter((f) => store.byFile.has(f)));
        renderTracks();
      } },
      { label: 'Delete playlist', icon: 'delete', danger: true, run: async () => {
        if (!window.confirm(`Delete the playlist "${p.name}"? The songs stay in your library.`)) return;
        await store.deletePlaylist(p.id);
        if (selected === p.id) selected = 'all';
        renderAll();
      } },
    ], alignRight);
  }

  // ---------------- tracklist ----------------
  function renderTracks() {
    const files = visibleFiles();
    const inPlaylist = selected !== 'all';
    const canReorder = inPlaylist && !filterInput.value.trim();
    tracklist.innerHTML = '';

    if (!files.length) {
      const empty = document.createElement('div');
      empty.className = 'mx-empty';
      if (filterInput.value.trim()) empty.innerHTML = `${icon('search_off')}<div>No tracks match your filter.</div>`;
      else if (inPlaylist) empty.innerHTML = `${icon('playlist_add')}<div>This playlist is empty.</div><div class="mx-empty-hint">Drag tracks from All tracks onto it in the sidebar, or use a track's ${icon('more_horiz', 'mx-inline-icon')} menu.</div>`;
      else empty.innerHTML = `${icon('library_music')}<div>Your library is empty.</div><div class="mx-empty-hint">Drop audio files here, use <b>Add files…</b>, or grab something from the <b>Download</b> tab.</div>`;
      tracklist.appendChild(empty);
      return;
    }

    const head = document.createElement('div');
    head.className = 'mx-row mx-row-head';
    head.innerHTML = '<span class="mx-col-num">#</span><span class="mx-col-title">Title</span><span class="mx-col-album">Album</span><span class="mx-col-dur">' + icon('schedule') + '</span><span class="mx-col-act"></span>';
    tracklist.appendChild(head);

    const frag = document.createDocumentFragment();
    files.forEach((file, index) => {
      const d = store.display(file);
      const track = store.byFile.get(file);
      const isCurrent = file === player.current;
      const row = document.createElement('div');
      row.className = 'mx-row';
      row.classList.toggle('playing', isCurrent);
      row.dataset.file = file;
      row.draggable = true;
      row.tabIndex = 0;
      row.dataset.index = index + 1;
      row.innerHTML = `
        <span class="mx-col-num">${numCell(file, index + 1)}</span>
        <span class="mx-col-title">
          ${artCell(file, track)}
          <span class="mx-ta">
            <span class="mx-t">${escapeHtml(d.title)}${track?.kind === 'video' ? ` ${icon('movie', 'mx-inline-icon')}` : ''}</span>
            <span class="mx-a">${escapeHtml(d.artist)}</span>
          </span>
        </span>
        <span class="mx-col-album">${escapeHtml(d.album)}</span>
        <span class="mx-col-dur">${d.duration ? formatTime(d.duration) : ''}</span>
        <span class="mx-col-act"><button class="mx-icon-btn mx-row-menu" title="More">${icon('more_horiz')}</button></span>
      `;

      const start = () => {
        if (file === player.current) { player.toggle(); return; }
        player.playList(files, file, sourceKey());
      };
      row.addEventListener('dblclick', start);
      row.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
      $(row, '.mx-col-num').addEventListener('click', (e) => { if (!e.target.closest('.mx-row-play')) return; e.stopPropagation(); start(); });
      $(row, '.mx-row-menu').addEventListener('click', (e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        openTrackMenu(file, r.right, r.bottom + 4, true);
      });
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); openTrackMenu(file, e.clientX, e.clientY); });

      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/x-mx-tracks', JSON.stringify([file]));
        if (canReorder) e.dataTransfer.setData('application/x-mx-reorder', file);
        e.dataTransfer.effectAllowed = canReorder ? 'copyMove' : 'copy';
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      if (canReorder) {
        row.addEventListener('dragover', (e) => {
          if (!e.dataTransfer.types.includes('application/x-mx-reorder')) return;
          e.preventDefault();
          const r = row.getBoundingClientRect();
          const after = e.clientY > r.top + r.height / 2;
          row.classList.toggle('drop-before', !after);
          row.classList.toggle('drop-after', after);
        });
        row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after'));
        row.addEventListener('drop', async (e) => {
          const moving = e.dataTransfer.getData('application/x-mx-reorder');
          const after = row.classList.contains('drop-after');
          row.classList.remove('drop-before', 'drop-after');
          if (!moving || moving === file) return;
          e.preventDefault();
          e.stopPropagation();
          const p = store.playlist(selected);
          const order = p.tracks.filter((f) => f !== moving);
          const target = order.indexOf(file) + (after ? 1 : 0);
          await store.movePlaylistTrack(selected, moving, target);
          if (player.sourceLabel === sourceKey()) { player.source = currentFiles(); player.rebuildQueue(); }
          renderTracks();
        });
      }
      frag.appendChild(row);
    });
    tracklist.appendChild(frag);
    // Scan the songs on screen (this playlist) for cover art before the rest of the library.
    scanner.prioritize(files);
  }

  // Cover thumbnail for a row; a note (or film) icon until the scan finds art, or when there is none.
  function artCell(file, track) {
    const url = store.artUrl(file);
    if (url) return `<span class="mx-art"><img src="${escapeHtml(url)}" alt="" loading="lazy" decoding="async" draggable="false"></span>`;
    const pending = scanner.needsScan(file);
    return `<span class="mx-art mx-art-empty${pending ? ' mx-art-pending' : ''}">${icon(track?.kind === 'video' ? 'movie' : 'music_note')}</span>`;
  }

  function numCell(file, number) {
    const isCurrent = file === player.current;
    const playing = isCurrent && player.isPlaying();
    return `${playing ? icon('graphic_eq', 'mx-eq') : `<span class="mx-num">${number}</span>`}<button class="mx-row-play" title="${playing ? 'Pause' : 'Play'}">${icon(playing ? 'pause' : 'play_arrow')}</button>`;
  }

  // Play/pause only changes the playing row, so don't rebuild the whole list for it.
  function updatePlayingRows() {
    for (const row of tracklist.querySelectorAll('.mx-row[data-file]')) {
      const isCurrent = row.dataset.file === player.current;
      row.classList.toggle('playing', isCurrent);
      const cell = row.querySelector('.mx-col-num');
      const html = numCell(row.dataset.file, row.dataset.index);
      if (cell.innerHTML !== html) cell.innerHTML = html;
    }
  }

  function openTrackMenu(file, x, y, alignRight = false) {
    const d = store.display(file);
    const items = [
      { label: file === player.current ? (player.isPlaying() ? 'Pause' : 'Resume') : 'Play', icon: 'play_arrow', run: () => {
        if (file === player.current) player.toggle(); else player.playList(visibleFiles(), file, sourceKey());
      } },
      { label: 'Play next', icon: 'queue_play_next', disabled: file === player.current, run: () => {
        const wasPlaying = !!player.current;
        player.playNext(file);
        if (wasPlaying) toast(`"${d.title}" plays next`);
      } },
      { label: 'Add to queue', icon: 'add_to_queue', disabled: file === player.current, run: () => {
        const wasPlaying = !!player.current;
        player.addToQueue(file);
        if (wasPlaying) toast(`Added "${d.title}" to the queue`);
      } },
      { separator: true },
      { label: 'Add to playlist', icon: 'playlist_add', header: true },
      ...store.playlists.filter((p) => p.id !== selected).map((p) => ({
        label: p.name, icon: 'playlist_play', indent: true,
        run: async () => { const n = await store.addToPlaylist(p.id, [file]); toast(n ? `Added to ${p.name}` : `Already in ${p.name}`); },
      })),
      { label: 'New playlist…', icon: 'add', indent: true, run: async () => {
        const p = await store.createPlaylist(d.album || 'New playlist', [file]);
        selected = p.id; renamingId = p.id; renderAll();
      } },
      { separator: true },
    ];
    if (selected !== 'all') {
      items.push({ label: 'Remove from this playlist', icon: 'playlist_remove', run: async () => {
        await store.removeFromPlaylist(selected, [file]);
        renderAll();
      } });
    }
    items.push({ label: 'Delete from library', icon: 'delete', danger: true, run: async () => {
      if (!window.confirm(`Delete "${d.title}" from your library? The file is removed from disk and from every playlist.`)) return;
      await store.deleteTracks([file]);
      player.pruneMissing();
    } });
    showMenu(x, y, items, alignRight);
  }

  filterInput.addEventListener('input', () => renderTracks());

  // ---------------- popup menu ----------------
  function closeMenu() { menuEl?.remove(); menuEl = null; }
  function showMenu(x, y, items, alignRight = false) {
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'mx-menu';
    for (const item of items) {
      if (item.separator) { menuEl.appendChild(Object.assign(document.createElement('div'), { className: 'mx-menu-sep' })); continue; }
      if (item.header) { menuEl.insertAdjacentHTML('beforeend', `<div class="mx-menu-header">${icon(item.icon)}${escapeHtml(item.label)}</div>`); continue; }
      const btn = document.createElement('button');
      btn.className = 'mx-menu-item';
      btn.classList.toggle('danger', !!item.danger);
      btn.classList.toggle('indent', !!item.indent);
      btn.disabled = !!item.disabled;
      btn.innerHTML = `${icon(item.icon || 'chevron_right')}<span>${escapeHtml(item.label)}</span>`;
      btn.addEventListener('click', () => { closeMenu(); Promise.resolve(item.run?.()).catch((e) => toast(e.message || String(e), true)); });
      menuEl.appendChild(btn);
    }
    document.body.appendChild(menuEl);
    const r = menuEl.getBoundingClientRect();
    const left = Math.max(8, Math.min(alignRight ? x - r.width : x, window.innerWidth - r.width - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8));
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
    menuEl.querySelector('.mx-menu-item:not([disabled])')?.focus();
  }
  const onDocPointer = (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); };
  const onDocKey = (e) => { if (e.key === 'Escape') closeMenu(); };
  document.addEventListener('pointerdown', onDocPointer, true);
  document.addEventListener('keydown', onDocKey);
  window.addEventListener('blur', closeMenu);

  // ---------------- toast ----------------
  let toastTimer = null;
  function toast(text, isError = false) {
    let el = $(container, '.mx-toast');
    if (!el) { el = document.createElement('div'); el.className = 'mx-toast'; container.appendChild(el); }
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ---------------- import ----------------
  $(container, '[data-action="add-files"]').addEventListener('click', async () => {
    try {
      const added = await importPickedFiles();
      if (added.length) toast(`Added ${added.length} file${added.length === 1 ? '' : 's'}`);
    } catch (e) {
      // No dialog permission / not desktop: fall back to the browser file picker.
      console.warn('[music] native picker failed, using file input', e);
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    if (!files.length) return;
    toast(`Importing ${files.length} file${files.length === 1 ? '' : 's'}…`);
    try {
      const added = await importDroppedFiles(files);
      toast(`Added ${added.length} file${added.length === 1 ? '' : 's'}`);
    } catch (e) { toast(e.message || 'Import failed', true); }
  });

  // drag files from the OS onto the library
  const main = $(container, '.mx-main');
  let dragDepth = 0;
  const isOsFileDrag = (e) => e.dataTransfer?.types?.includes('Files') && !e.dataTransfer.types.includes('application/x-mx-tracks');
  main.addEventListener('dragenter', (e) => { if (!isOsFileDrag(e)) return; dragDepth++; dropOverlay.hidden = false; });
  main.addEventListener('dragleave', (e) => { if (!isOsFileDrag(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropOverlay.hidden = true; });
  main.addEventListener('dragover', (e) => { if (isOsFileDrag(e)) e.preventDefault(); });
  main.addEventListener('drop', async (e) => {
    if (!isOsFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dropOverlay.hidden = true;
    const files = Array.from(e.dataTransfer.files).filter((f) => kindOf(f.name));
    if (!files.length) { toast('Those aren\'t audio or video files', true); return; }
    toast(`Importing ${files.length} file${files.length === 1 ? '' : 's'}…`);
    try {
      const added = await importDroppedFiles(files);
      if (selected !== 'all' && added.length) await store.addToPlaylist(selected, added);
      toast(`Added ${added.length} file${added.length === 1 ? '' : 's'}`);
    } catch (err) { toast(err.message || 'Import failed', true); }
  });

  // ---------------- player bar ----------------
  const npArt = $(container, '.mx-np-art');
  const npTitle = $(container, '.mx-np-title');
  const npArtist = $(container, '.mx-np-artist');
  const timeCurrent = $(container, '.mx-time-current');
  const timeTotal = $(container, '.mx-time-total');

  function renderNowPlaying() {
    if (!player.current) {
      npTitle.textContent = 'Nothing playing';
      npArtist.textContent = store.tracks.length ? 'Pick a track to start' : 'Add or download some music';
      npArt.innerHTML = icon('music_note');
      videoMount.hidden = true;
      return;
    }
    const d = store.display(player.current);
    npTitle.textContent = d.title;
    npTitle.title = d.title;
    npArtist.textContent = player.error ? player.error : d.artist + (d.album ? ` · ${d.album}` : '');
    npArtist.classList.toggle('error', !!player.error);
    npArt.innerHTML = player.artworkUrl ? `<img src="${player.artworkUrl}" alt="">` : icon(store.byFile.get(player.current)?.kind === 'video' ? 'movie' : 'music_note');
    videoMount.hidden = store.byFile.get(player.current)?.kind !== 'video';
  }

  function renderState() {
    const playing = player.isPlaying();
    $(container, '[data-action="toggle"] .material-symbols-outlined').textContent = playing ? 'pause' : 'play_arrow';
    container.classList.toggle('mx-is-playing', playing);
    renderSkip();
  }

  // Next is off on the last song unless Repeat loops back to the first.
  function renderSkip() {
    const nextBtn = $(container, '[data-action="next"]');
    const canNext = !player.current || player.hasNext();
    nextBtn.disabled = !canNext;
    nextBtn.title = canNext ? 'Next' : 'Last song (turn on Repeat to loop back to the first, or press Play at the end to start over)';
  }

  function renderModes() {
    const shuffleBtn = $(container, '[data-action="shuffle"]');
    const repeatBtn = $(container, '[data-action="repeat"]');
    shuffleBtn.classList.toggle('on', player.shuffle);
    repeatBtn.classList.toggle('on', player.repeat !== 'none');
    $(repeatBtn, '.material-symbols-outlined').textContent = player.repeat === 'one' ? 'repeat_one' : 'repeat';
    repeatBtn.title = { none: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: this song' }[player.repeat];
    renderSkip();
    shuffleBtn.title = player.shuffle ? 'Shuffle: on (each song plays once, in a shuffled order)' : 'Shuffle: off';
  }

  // ---------------- queue panel ----------------
  const queuePanel = $(container, '.mx-queue');
  const queueBtn = $(container, '[data-action="queue"]');
  const QUEUE_SHOW = 100; // rows of "Next from" shown; the rest is summarised
  const QUEUE_HISTORY_SHOWN = 5; // "Previously played" rows shown until "Show all"
  let queueHistoryOpen = false;

  function sourceName() {
    const label = player.sourceLabel || '';
    if (label === 'all') return 'All tracks';
    if (label === 'download') return 'Downloads';
    if (label.startsWith('playlist:')) return store.playlist(label.slice(9))?.name || 'Playlist';
    return 'your library';
  }

  function queueRow(file, index, { current = false, past = false } = {}) {
    const d = store.display(file);
    const track = store.byFile.get(file);
    const art = store.artUrl(file);
    const end = current
      ? (player.isPlaying() ? icon('graphic_eq', 'mx-eq') : '')
      : past
        ? `<span class="mx-q-back" title="Go back to this song">${icon('replay')}</span>`
        : `<button class="mx-icon-btn mx-q-remove" data-q-remove="${index}" title="Remove from queue">${icon('close')}</button>`;
    return `
      <div class="mx-q-row ${current ? 'current' : ''} ${past ? 'past' : ''}" ${current ? '' : `data-q-index="${index}" title="${past ? 'Go back to this song' : 'Play now'}"`}>
        <span class="mx-art">${art ? `<img src="${escapeHtml(art)}" alt="" loading="lazy" draggable="false">` : icon(track?.kind === 'video' ? 'movie' : 'music_note')}</span>
        <span class="mx-ta">
          <span class="mx-t">${escapeHtml(d.title)}</span>
          <span class="mx-a">${escapeHtml(d.artist)}</span>
        </span>
        <span class="mx-q-dur">${d.duration ? formatTime(d.duration) : ''}</span>
        ${end}
      </div>`;
  }

  function renderQueue() {
    if (queuePanel.hidden) return;
    const start = player.pos + 1;
    const mine = player.manualItems();
    const fromList = player.queue.slice(start + mine.length);
    const shown = fromList.slice(0, QUEUE_SHOW);
    // Songs before the current one (already played, or above it in the list), in queue order;
    // Previous walks up this list, and from its top round to the last song in the queue.
    const played = player.pos > 0 ? player.queue.slice(0, player.pos) : [];
    const firstShown = queueHistoryOpen ? 0 : Math.max(0, played.length - QUEUE_HISTORY_SHOWN);
    const playedRows = played.slice(firstShown).map((f, i) => queueRow(f, firstShown + i, { past: true }));
    const lapNote = player.repeat === 'all'
      ? 'Repeat is on: after the last song it plays on from the first, in the same order, and Previous on the first song goes to the last.'
      : player.repeat === 'one'
        ? 'Repeat this song is on. Skipping with Next or Previous switches it to Repeat all.'
        : `Playback stops after the last song. Press Play then to start ${player.shuffle ? 'again in a new shuffled order' : 'the list again'}, or turn on Repeat to keep playing.`;
    queuePanel.innerHTML = `
      <div class="mx-q-head">
        <h3>Queue</h3>
        <span class="mx-q-mode ${player.shuffle ? 'on' : ''}">${icon(player.shuffle ? 'shuffle' : 'format_list_numbered')}${player.shuffle ? 'Shuffled' : 'In order'}</span>
        <span class="mx-setup-spacer"></span>
        ${player.shuffle && fromList.length > 1 ? `<button class="mx-btn mx-btn-ghost" data-q="reshuffle" title="Shuffle the songs still to come again">${icon('shuffle')}Reshuffle</button>` : ''}
        <button class="mx-icon-btn" data-q="close" title="Close">${icon('close')}</button>
      </div>
      <div class="mx-q-body">
        ${playedRows.length ? `
          <div class="mx-q-label">Earlier in the queue ${played.length > QUEUE_HISTORY_SHOWN ? `<button class="mx-link-btn" data-q="history">${queueHistoryOpen ? 'Show less' : `Show all ${played.length}`}</button>` : ''}</div>
          ${playedRows.join('')}` : ''}
        ${player.current ? `<div class="mx-q-label">Now playing</div>${queueRow(player.current, player.pos, { current: true })}` : `<div class="mx-muted mx-q-empty">Nothing playing. Play a song, or use a song's ${icon('more_horiz', 'mx-inline-icon')} menu → Add to queue.</div>`}
        ${mine.length ? `
          <div class="mx-q-label">Next in queue <button class="mx-link-btn" data-q="clear">Clear</button></div>
          ${mine.map((f, i) => queueRow(f, start + i)).join('')}` : ''}
        ${fromList.length ? `
          <div class="mx-q-label">Next from ${escapeHtml(sourceName())}${player.shuffle ? ' · shuffled' : ''}</div>
          ${shown.map((f, i) => queueRow(f, start + mine.length + i)).join('')}
          ${fromList.length > shown.length ? `<div class="mx-muted mx-q-more">…and ${fromList.length - shown.length} more</div>` : ''}` : ''}
        ${player.current ? `<div class="mx-muted mx-q-more">${escapeHtml(lapNote)}</div>` : ''}
      </div>`;
  }

  // Looks its elements up itself: showView() can call it while the view is still being set up.
  function openQueue(open) {
    const panel = $(container, '.mx-queue');
    const btn = $(container, '[data-action="queue"]');
    if (!panel || !btn) return;
    panel.hidden = !open;
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', String(open));
    if (open) renderQueue();
  }

  queueBtn.addEventListener('click', () => openQueue(queuePanel.hidden));
  queuePanel.addEventListener('click', (e) => {
    const action = e.target.closest('[data-q]')?.dataset.q;
    if (action === 'close') { openQueue(false); return; }
    if (action === 'clear') { player.clearManual(); return; }
    if (action === 'reshuffle') { player.reshuffleUpcoming(); return; }
    if (action === 'history') { queueHistoryOpen = !queueHistoryOpen; renderQueue(); return; }
    const remove = e.target.closest('[data-q-remove]');
    if (remove) { player.removeAt(Number(remove.dataset.qRemove)); return; }
    const row = e.target.closest('[data-q-index]');
    if (!row) return;
    const index = Number(row.dataset.qIndex);
    if (index < player.pos) player.jumpBack(index);
    else player.jumpTo(index);
  });
  const onQueueOutside = (e) => {
    if (queuePanel.hidden || queuePanel.contains(e.target) || queueBtn.contains(e.target) || menuEl?.contains(e.target)) return;
    openQueue(false);
  };
  const onQueueKey = (e) => { if (e.key === 'Escape' && !queuePanel.hidden && !menuEl) openQueue(false); };
  document.addEventListener('pointerdown', onQueueOutside, true);
  document.addEventListener('keydown', onQueueKey);
  cleanups.push(() => {
    document.removeEventListener('pointerdown', onQueueOutside, true);
    document.removeEventListener('keydown', onQueueKey);
  });

  function renderTime() {
    const el = player.el();
    const duration = player.current && Number.isFinite(el.duration) ? el.duration : 0;
    const current = player.current ? el.currentTime : 0;
    if (!seeking) {
      seek.value = duration ? Math.round((current / duration) * 1000) : 0;
      timeCurrent.textContent = formatTime(current);
    }
    timeTotal.textContent = duration ? formatTime(duration) : '0:00';
    seek.style.setProperty('--fill', `${seek.value / 10}%`);
  }

  function renderVolume() {
    volumeRange.value = player.volume;
    volumeRange.style.setProperty('--fill', `${player.volume * 100}%`);
    $(container, '[data-action="mute"] .material-symbols-outlined').textContent =
      player.volume === 0 ? 'volume_off' : player.volume < 0.5 ? 'volume_down' : 'volume_up';
  }

  $(container, '[data-action="toggle"]').addEventListener('click', () => player.toggle());
  $(container, '[data-action="prev"]').addEventListener('click', () => player.previous());
  $(container, '[data-action="next"]').addEventListener('click', () => player.next());
  $(container, '[data-action="shuffle"]').addEventListener('click', () => player.setShuffle(!player.shuffle));
  $(container, '[data-action="repeat"]').addEventListener('click', () => player.cycleRepeat());

  $(container, '[data-action="mute"]').addEventListener('click', () => player.toggleMute());
  volumeRange.addEventListener('input', () => player.setVolume(Number(volumeRange.value)));

  seek.addEventListener('input', () => {
    seeking = true;
    const el = player.el();
    if (Number.isFinite(el.duration)) timeCurrent.textContent = formatTime((seek.value / 1000) * el.duration);
    seek.style.setProperty('--fill', `${seek.value / 10}%`);
  });
  seek.addEventListener('change', () => {
    const el = player.el();
    seeking = false;
    if (Number.isFinite(el.duration)) player.seek((seek.value / 1000) * el.duration);
  });

  // Clicking the now-playing text jumps to where it's playing from.
  $(container, '.mx-np').addEventListener('click', () => {
    if (!player.current) return;
    const key = player.sourceLabel;
    if (key.startsWith('playlist:') && store.playlist(key.slice(9))) select(key.slice(9));
    else if (key === 'all') select('all');
    showView('library');
    requestAnimationFrame(() => tracklist.querySelector('.mx-row.playing')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  });

  // keyboard: only while this tab is visible and nothing is being typed
  const onKey = (e) => {
    if (container.offsetParent === null || menuEl) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); player.toggle(); }
    else if (e.code === 'ArrowLeft') player.previous();
    else if (e.code === 'ArrowRight') player.next();
  };
  document.addEventListener('keydown', onKey);

  // ---------------- download view ----------------
  function renderDownload() {
    downloadView.innerHTML = `
      <div class="mx-dl">
        <div class="mx-card">
          <h3>${icon('download')}Download music</h3>
          <p class="mx-muted">Paste a song, album or playlist link (several at once is fine), or type <b>liked songs</b> for your Spotify Liked Songs. Each song is saved to your library with its tags and cover art.</p>
          <div class="mx-dl-sources">
            <span class="mx-dl-source" title="Through spotDL">Spotify</span>
            <span class="mx-dl-source" title="Track list from Deezer, songs from YouTube Music (yt-dlp)">Deezer</span>
            <span class="mx-dl-source" title="Track list from Apple Music, songs from YouTube Music (yt-dlp)">Apple Music</span>
            <span class="mx-dl-source" title="Through yt-dlp">YouTube &amp; YouTube Music</span>
            <span class="mx-dl-source" title="Through yt-dlp">SoundCloud</span>
            <span class="mx-dl-source" title="Through yt-dlp">Bandcamp</span>
            <span class="mx-dl-source" title="Through yt-dlp: any site it supports">Mixcloud, Audiomack &amp; more</span>
          </div>
          <div class="mx-dl-form">
            <textarea class="mx-dl-input" rows="2" placeholder="https://open.spotify.com/playlist/…   https://music.youtube.com/playlist?list=…   https://soundcloud.com/…/sets/…"></textarea>
            <div class="mx-dl-options">
              <label>Format
                <select class="mx-dl-format">${FORMATS.map((f) => `<option value="${f}">${f.toUpperCase()}</option>`).join('')}</select>
              </label>
              <label>Save to
                <select class="mx-dl-target"></select>
              </label>
              <button class="mx-btn mx-btn-primary mx-dl-go">${icon('download')}Download</button>
            </div>
            <div class="mx-dl-error" hidden></div>
            <div class="mx-dl-hint"></div>
          </div>
        </div>

        <div class="mx-card mx-sp-card">
          <div class="mx-card-head">
            <h3>${icon('queue_music')}Your Spotify playlists</h3>
            <div class="mx-sp-head-actions"></div>
          </div>
          <div class="mx-sp-body"></div>
        </div>

        <div class="mx-card mx-jobs-card">
          <div class="mx-card-head">
            <h3>${icon('list')}Downloads</h3>
            <button class="mx-btn mx-btn-ghost mx-dl-clear" hidden>Clear finished</button>
          </div>
          <div class="mx-jobs"></div>
        </div>

        <div class="mx-card mx-setup">
          <div class="mx-card-head">
            <h3>${icon('build')}Download setup</h3>
            <span class="mx-setup-status"></span>
          </div>
          <div class="mx-setup-body"></div>
        </div>
      </div>
    `;

    const input = $(downloadView, '.mx-dl-input');
    const formatSel = $(downloadView, '.mx-dl-format');
    const targetSel = $(downloadView, '.mx-dl-target');
    const errorEl = $(downloadView, '.mx-dl-error');
    formatSel.value = FORMATS.includes(store.config.format) ? store.config.format : 'mp3';

    function renderTargets() {
      const current = targetSel.value || store.config.target || 'auto';
      targetSel.innerHTML = `
        <option value="auto">Album / playlist → new playlist</option>
        <option value="none">Library only</option>
        ${store.playlists.length ? `<optgroup label="Add to playlist">${store.playlists.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}</optgroup>` : ''}
      `;
      targetSel.value = [...targetSel.options].some((o) => o.value === current) ? current : 'auto';
    }
    renderTargets();

    const submit = () => {
      const parsed = parseDownloadInput(input.value);
      errorEl.hidden = !parsed.error;
      errorEl.textContent = parsed.error || '';
      if (parsed.error) return;
      store.config.format = formatSel.value;
      store.config.target = targetSel.value === 'auto' || targetSel.value === 'none' ? targetSel.value : store.config.target;
      store.saveConfig().catch(() => {});
      downloads.add(parsed.jobs, formatSel.value, targetSel.value);
      input.value = '';
    };
    $(downloadView, '.mx-dl-go').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    input.addEventListener('input', () => renderDownloadHint());
    renderDownloadHint();
    $(downloadView, '.mx-dl-clear').addEventListener('click', () => downloads.clearFinished());

    const targetsListener = (what) => { if (what === 'playlists') renderTargets(); };
    store.listeners.add(targetsListener);
    cleanups.push(() => store.listeners.delete(targetsListener));
    const spotifyListener = () => renderSpotifyPlaylists();
    spotifyLibrary.listeners.add(spotifyListener);
    cleanups.push(() => spotifyLibrary.listeners.delete(spotifyListener));

    renderJobs();
    renderSetup();
    renderSpotifyPlaylists();
    if (!store.config.command && !store.config.detectFailed) downloads.detect();
    else if (!store.config.ytdlpCommand && !store.config.ytdlpDetectFailed) downloads.detectYtdlp();
    downloads.checkAccount();
  }

  // ---------------- your Spotify playlists ----------------
  let spotifyFilter = 'private'; // 'private' | 'all'

  function queueSpotifyDownload(kind, query) {
    const format = $(downloadView, '.mx-dl-format').value;
    const target = $(downloadView, '.mx-dl-target').value;
    downloads.add([{ kind, query }], FORMATS.includes(format) ? format : 'mp3', target || 'auto');
  }

  // 'queued' | 'running' | 'done' | 'failed' | '' for the newest download of this link.
  function jobStateFor(query) {
    const job = [...downloads.jobs].reverse().find((j) => j.query === query);
    return job ? job.status : '';
  }

  function openOwnAppSetup() {
    const details = [...downloadView.querySelectorAll('.mx-account details')].find((d) => /own Spotify app/.test(d.querySelector('summary')?.textContent || ''));
    if (!details) return;
    details.open = true;
    details.scrollIntoView({ behavior: 'smooth', block: 'center' });
    details.querySelector('[data-account="client-id"]')?.focus({ preventScroll: true });
  }

  function timeAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  }

  // "title|first artist", loosely: lower case, no brackets or punctuation. Library files from spotDL carry
  // Spotify's own tags, so this matches them well enough to mark songs you already have.
  const looseKey = (title, artist) => {
    const clean = (v) => String(v || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const first = String(artist || '').split(/,|\/|&|;| feat\.? | ft\.? /i)[0];
    return `${clean(title)}|${clean(first)}`;
  };
  function libraryKeys() {
    const keys = new Set();
    for (const t of store.tracks) { const d = store.display(t.file); keys.add(looseKey(d.title, d.artist)); }
    return keys;
  }

  const expandedLists = new Set(); // playlist ids (or 'saved') whose songs are shown

  function renderSpotifyPlaylists() {
    if (!downloadRendered) return;
    const body = $(downloadView, '.mx-sp-body');
    const head = $(downloadView, '.mx-sp-head-actions');
    const lib = spotifyLibrary;
    const account = downloads.account.status;
    head.innerHTML = '';

    if (account !== 'signed-in') {
      body.innerHTML = account === 'unknown' || account === 'signing-in'
        ? `<div class="mx-muted mx-sp-empty">${icon('progress_activity', 'mx-spin')}${account === 'signing-in' ? 'Waiting for the Spotify sign-in…' : 'Checking your Spotify sign-in…'}</div>`
        : `<div class="mx-sp-empty">
             <span class="mx-muted">Sign in to Spotify to see your private playlists and Liked Songs here, each with a Download button.</span>
             <button class="mx-btn mx-btn-primary" data-sp="signin" ${store.config.command ? '' : 'disabled'}>${icon('login')}Sign in to Spotify</button>
           </div>`;
      body.querySelector('[data-sp="signin"]')?.addEventListener('click', () => downloads.signIn());
      return;
    }
    // First time this session: show the saved copy right away, then check Spotify if it's old.
    if (lib.status === 'idle' && !lib.refreshing) {
      body.innerHTML = `<div class="mx-muted mx-sp-empty">${icon('progress_activity', 'mx-spin')}Loading your playlists…</div>`;
      lib.loadCache().then(() => {
        if (!lib.hasData() || lib.isStale()) lib.load();
        else lib.syncContents();
      });
      return;
    }
    if (lib.status === 'loading' || (lib.status === 'idle' && lib.refreshing)) {
      body.innerHTML = `<div class="mx-muted mx-sp-empty">${icon('progress_activity', 'mx-spin')}Loading your playlists…</div>`;
      return;
    }

    const customApp = !!(store.config.spotifyClientId && store.config.spotifyClientSecret);
    const errorBlock = () => {
      if (!lib.error) return '';
      const quota = lib.errorKind === 'quota' && !customApp;
      return `
        <div class="mx-sp-error">
          <div class="mx-setup-msg error">${icon('error', 'mx-inline-icon')} ${escapeHtml(lib.error)}</div>
          ${quota ? `<p class="mx-muted mx-small">spotDL's built-in Spotify app is shared by everyone who uses spotDL, so Spotify regularly blocks it for a day at a time. Your sign-in is fine, but while the block lasts this list, Liked Songs and private playlists can't be read. Public links (pasted above) still download. Your own free Spotify app gets its own limit and fixes this: it takes about two minutes, then sign in again.</p>` : ''}
          ${lib.hasData() ? `<p class="mx-muted mx-small">Showing your saved copy from ${escapeHtml(timeAgo(lib.updatedAt))}.</p>` : ''}
          <div class="mx-setup-row">
            ${quota ? `<button class="mx-btn mx-btn-primary" data-sp="own-app">${icon('key')}Use my own Spotify app</button>` : ''}
            ${lib.errorKind === 'auth' ? `<button class="mx-btn mx-btn-primary" data-sp="signin">${icon('login')}Sign in again</button>` : ''}
            <button class="mx-btn" data-sp="retry" ${lib.refreshing ? 'disabled' : ''}>${icon('refresh')}Try again</button>
          </div>
        </div>`;
    };
    const wireErrorBlock = () => {
      body.querySelector('[data-sp="own-app"]')?.addEventListener('click', openOwnAppSetup);
      body.querySelector('[data-sp="signin"]')?.addEventListener('click', () => downloads.signIn());
      body.querySelector('[data-sp="retry"]')?.addEventListener('click', () => lib.load());
    };

    if (lib.status === 'error') {
      body.innerHTML = errorBlock();
      wireErrorBlock();
      return;
    }

    // ready (from Spotify, or from the saved copy)
    const privateLists = lib.playlists.filter((p) => p.isPrivate);
    const shown = spotifyFilter === 'private' ? privateLists : lib.playlists;
    const pendingPrivate = privateLists.filter((p) => !['queued', 'running'].includes(jobStateFor(p.url)));
    head.innerHTML = `
      <div class="mx-chips" role="tablist">
        <button class="mx-chip ${spotifyFilter === 'private' ? 'active' : ''}" data-sp-filter="private">${icon('lock')}Private <span>${privateLists.length}</span></button>
        <button class="mx-chip ${spotifyFilter === 'all' ? 'active' : ''}" data-sp-filter="all">All <span>${lib.playlists.length}</span></button>
      </div>
      <button class="mx-icon-btn" data-sp="refresh" title="Check Spotify for changes" ${lib.refreshing ? 'disabled' : ''}>${icon(lib.refreshing ? 'progress_activity' : 'refresh', lib.refreshing ? 'mx-spin' : '')}</button>`;
    head.querySelectorAll('[data-sp-filter]').forEach((b) => b.addEventListener('click', () => { spotifyFilter = b.dataset.spFilter; renderSpotifyPlaylists(); }));
    head.querySelector('[data-sp="refresh"]').addEventListener('click', () => lib.load());

    const owned = libraryKeys();
    const rowState = (query) => {
      const state = jobStateFor(query);
      if (state === 'queued' || state === 'running') return `<span class="mx-sp-state">${icon('progress_activity', 'mx-spin')}${state === 'queued' ? 'Queued' : 'Downloading'}</span>`;
      const label = state === 'done' ? 'Again' : 'Download';
      return `${state === 'done' ? `<span class="mx-sp-state ok">${icon('check_circle')}Done</span>` : ''}<button class="mx-btn mx-btn-ghost" data-sp-dl>${icon('download')}${label}</button>`;
    };
    const countText = (n) => (n == null ? '' : `${n} song${n === 1 ? '' : 's'}`);
    const haveText = (id) => {
      const tracks = lib.contents[id]?.tracks;
      if (!tracks?.length) return '';
      const have = tracks.filter((t) => owned.has(looseKey(t.name, t.artists))).length;
      return have ? `${have} in your library` : '';
    };

    const songsBlock = (id) => {
      if (!expandedLists.has(id)) return '';
      const cached = lib.contents[id];
      const loading = lib.fetching.has(id);
      if (!cached) {
        if (lib.contentErrors[id]) return `<div class="mx-sp-songs"><div class="mx-setup-msg error">${escapeHtml(lib.contentErrors[id])}</div></div>`;
        return `<div class="mx-sp-songs"><div class="mx-muted mx-sp-empty">${icon('progress_activity', 'mx-spin')}Loading songs…</div></div>`;
      }
      const songs = cached.tracks.map((t, i) => {
        const have = owned.has(looseKey(t.name, t.artists));
        return `
          <div class="mx-sp-song ${have ? 'have' : ''}" ${have ? 'title="Already in your library"' : ''}>
            <span class="mx-sp-song-num">${i + 1}</span>
            <span class="mx-sp-song-text"><span class="mx-sp-song-title">${escapeHtml(t.name)}</span><span class="mx-sp-song-artist">${escapeHtml(t.artists)}${t.local ? ' · local file' : ''}</span></span>
            <span class="mx-sp-song-dur">${t.durationMs ? formatTime(t.durationMs / 1000) : ''}</span>
            <span class="mx-sp-song-have">${have ? icon('check_circle') : ''}</span>
          </div>`;
      }).join('');
      const note = `${loading ? `${icon('progress_activity', 'mx-spin')}Updating · ` : ''}Saved ${escapeHtml(timeAgo(cached.fetchedAt))}${lib.contentErrors[id] ? ` · couldn't update: ${escapeHtml(lib.contentErrors[id])}` : ''}`;
      return `<div class="mx-sp-songs">${songs || '<div class="mx-muted mx-sp-empty">No songs.</div>'}<div class="mx-sp-songs-note">${note}</div></div>`;
    };

    const listRow = ({ id, kind, query, art, name, isPrivate, sub }) => `
      <div class="mx-sp-row ${expandedLists.has(id) ? 'open' : ''}" data-id="${escapeHtml(id)}" data-kind="${kind}" data-query="${escapeHtml(query)}">
        <button class="mx-icon-btn mx-sp-toggle" data-sp-toggle title="${expandedLists.has(id) ? 'Hide songs' : 'Show songs'}">${icon('chevron_right')}</button>
        ${art}
        <div class="mx-sp-text" data-sp-toggle>
          <div class="mx-sp-name">${escapeHtml(name)}${isPrivate ? ` ${icon('lock', 'mx-inline-icon')}` : ''}</div>
          <div class="mx-sp-sub">${escapeHtml(sub.filter(Boolean).join(' · '))}</div>
        </div>
        <div class="mx-sp-actions">${rowState(query)}</div>
      </div>
      ${songsBlock(id)}`;

    const rows = [];
    if (lib.likedTotal != null) {
      rows.push(listRow({
        id: 'saved', kind: 'saved', query: 'saved', name: 'Liked Songs', isPrivate: true,
        art: `<span class="mx-sp-art mx-sp-liked">${icon('favorite')}</span>`,
        sub: [countText(lib.likedTotal), haveText('saved')],
      }));
    }
    for (const p of shown) {
      rows.push(listRow({
        id: p.id, kind: 'playlist', query: p.url, name: p.name, isPrivate: p.isPrivate,
        art: `<span class="mx-sp-art">${p.image ? `<img src="${escapeHtml(p.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : icon('queue_music')}</span>`,
        sub: [p.ownedByMe ? 'Yours' : `by ${p.owner}`, p.collaborative ? 'Collaborative' : '', countText(p.total), haveText(p.id)],
      }));
    }

    const status = lib.refreshing
      ? `${icon('progress_activity', 'mx-spin')}Checking Spotify for changes…`
      : `Updated ${escapeHtml(timeAgo(lib.updatedAt))}`;
    body.innerHTML = `
      ${errorBlock()}
      <p class="mx-muted mx-small mx-sp-who">${lib.me ? `Signed in as <b>${escapeHtml(lib.me.name)}</b> · ` : ''}${status}. Private playlists and their songs are saved on this computer, so they show up even when Spotify is unavailable.</p>
      ${rows.length ? `<div class="mx-sp-list">${rows.join('')}</div>` : ''}
      ${!shown.length ? `<div class="mx-muted mx-sp-empty">${spotifyFilter === 'private' ? 'You have no private playlists.' : 'You have no playlists.'}</div>` : ''}
      ${spotifyFilter === 'private' && pendingPrivate.length > 1 ? `<div class="mx-setup-row"><button class="mx-btn" data-sp="all-private">${icon('download')}Download all ${pendingPrivate.length} private playlists</button></div>` : ''}
      <p class="mx-muted mx-small">Downloads use the format and "Save to" choice above. Playlists made by Spotify (Discover Weekly, Daily Mix) are left out: Spotify doesn't let spotDL read them.</p>`;
    wireErrorBlock();

    // Keep the scroll position of the list across re-renders (progress updates re-render often).
    const list = body.querySelector('.mx-sp-list');
    if (list) list.scrollTop = renderSpotifyPlaylists.scroll || 0;
    list?.addEventListener('scroll', () => { renderSpotifyPlaylists.scroll = list.scrollTop; });

    body.querySelectorAll('[data-sp-toggle]').forEach((el) => el.addEventListener('click', () => {
      const id = el.closest('.mx-sp-row').dataset.id;
      if (expandedLists.has(id)) expandedLists.delete(id);
      else {
        expandedLists.add(id);
        if (!lib.contents[id] || lib.needsContents(id)) lib.fetchContents(id);
      }
      renderSpotifyPlaylists();
    }));
    body.querySelectorAll('[data-sp-dl]').forEach((b) => b.addEventListener('click', () => {
      const row = b.closest('.mx-sp-row');
      queueSpotifyDownload(row.dataset.kind, row.dataset.query);
    }));
    body.querySelector('[data-sp="all-private"]')?.addEventListener('click', () => {
      if (!window.confirm(`Download all ${pendingPrivate.length} private playlists? Each one becomes a playlist in your library.`)) return;
      for (const p of pendingPrivate) queueSpotifyDownload('playlist', p.url);
    });
  }

  // What the pasted links need: the sign-in state, and a warning for playlists Spotify won't hand out.
  function renderDownloadHint() {
    if (!downloadRendered) return;
    const hint = $(downloadView, '.mx-dl-hint');
    const parsed = parseDownloadInput($(downloadView, '.mx-dl-input').value);
    const jobs = parsed.jobs || [];
    const signedIn = downloads.signedIn();
    const lines = [];
    if (jobs.some((j) => j.kind === 'saved')) {
      lines.push(signedIn
        ? { ok: true, text: 'Liked Songs will be downloaded from your signed-in Spotify account.' }
        : { ok: false, text: 'Liked Songs needs you to sign in to Spotify (Download setup → Spotify account, below).' });
    }
    if (jobs.some((j) => j.kind === 'playlist' && SPOTIFY_MADE_PLAYLIST.test(j.query))) {
      lines.push({ ok: false, text: 'This looks like a playlist made by Spotify (Discover Weekly, Daily Mix, editorial lists). Spotify usually won\'t let spotDL read these, even when signed in. Copy the songs into your own playlist and download that instead.' });
    } else if (jobs.some((j) => j.kind === 'playlist')) {
      lines.push(signedIn
        ? { ok: true, text: 'Signed in to Spotify: private playlists you own or follow will work too.' }
        : { ok: null, text: 'Public playlists work as is. If this one is private, sign in to Spotify in Download setup below first.' });
    }
    if (jobs.some((j) => j.source && j.source !== 'spotdl') && !store.config.ytdlpCommand) {
      lines.push({ ok: false, text: 'Links other than Spotify need yt-dlp. Set it up in Download setup below.' });
    }
    if (jobs.some((j) => j.source === 'deezer' || j.source === 'apple')) {
      lines.push({ ok: null, text: 'Deezer and Apple Music are DRM-protected: their track list is read, and each song is downloaded from YouTube Music.' });
    }
    if (parsed.warning) lines.push({ ok: false, text: `Skipped a link: ${parsed.warning}` });
    hint.hidden = !lines.length;
    hint.innerHTML = lines.map((l) => `<div class="mx-dl-hint-line ${l.ok === true ? 'ok' : l.ok === false ? 'warn' : ''}">${icon(l.ok === true ? 'lock_open' : l.ok === false ? 'warning' : 'lock')}<span>${escapeHtml(l.text)}</span></div>`).join('');
  }

  const openLogs = new Set();
  function renderJobs() {
    if (!downloadRendered) return;
    const list = $(downloadView, '.mx-jobs');
    const finished = downloads.jobs.some((j) => !['queued', 'running'].includes(j.status));
    $(downloadView, '.mx-dl-clear').hidden = !finished;
    if (!downloads.jobs.length) {
      list.innerHTML = '<div class="mx-muted mx-jobs-empty">Nothing downloaded yet this session.</div>';
      return;
    }
    list.innerHTML = '';
    for (const job of [...downloads.jobs].reverse()) {
      const pct = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : (job.status === 'done' ? 100 : 0);
      const label = job.listName || (job.kind === 'search' ? `“${job.query}”` : job.query.replace(/^https?:\/\/(?:www\.)?/, '').replace(/^open\.spotify\.com\//, ''));
      const via = { spotdl: '', ytdlp: '', deezer: 'Deezer', apple: 'Apple Music' }[job.source] || '';
      const lockIcon = job.usedAuth ? ` ${icon('lock', 'mx-inline-icon')}` : '';
      const statusText = {
        queued: 'Waiting…',
        running: job.total ? `Downloading ${job.done} of ${job.total}` : 'Looking up songs…',
        done: `${job.files?.length || job.done} song${(job.files?.length || job.done) === 1 ? '' : 's'}${job.skipped ? ` · ${job.skipped} already in library` : ''}${job.missing ? ` · ${job.missing} not found` : ''}`,
        failed: 'Failed',
        cancelled: 'Cancelled',
      }[job.status];
      const notes = [];
      if (job.notes.has('ffmpeg')) notes.push('FFmpeg is missing — install it in Download setup below, then retry.');
      if (job.notes.has('deno')) notes.push('Some YouTube downloads need Deno — install it in Download setup below if songs fail.');
      if (job.notes.has('ytmusic')) notes.push('YouTube Music may be blocking requests. A VPN can help.');
      if (job.notes.has('ratelimit')) {
        notes.push(store.config.spotifyClientId
          ? 'Spotify is rate-limiting your Spotify app. Wait a while and try again.'
          : 'Spotify is rate-limiting spotDL\'s shared app, sometimes for a whole day. Using your own Spotify app (Download setup → Spotify account) avoids this.');
      }
      if (job.notes.has('quota')) {
        notes.push(job.kind === 'saved' || job.usedAuth
          ? (store.config.spotifyClientId
            ? 'Liked Songs and private playlists go through Spotify\'s Web API, and Spotify has blocked your app for now. Try again after the block ends.'
            : 'Liked Songs and private playlists go through Spotify\'s Web API with spotDL\'s shared app, which Spotify blocks for a day at a time. Set up your own free Spotify app (Download setup → Spotify account → Use my own Spotify app); public links still download without it.')
          : 'Spotify has blocked the app this download used. Try again later.');
      }
      if (job.notes.has('needs-sign-in')) notes.push('Sign in to Spotify in Download setup below, then retry.');
      if (job.notes.has('private')) {
        notes.push(job.usedAuth
          ? 'Spotify couldn\'t open this playlist. Check that the signed-in account owns or follows it.'
          : 'Spotify couldn\'t open this playlist. If it\'s private, sign in to Spotify in Download setup below and retry.');
      }
      if (job.notes.has('spotify-made')) notes.push('This is a playlist made by Spotify (Discover Weekly, Daily Mix, editorial lists). Spotify doesn\'t let apps like spotDL read these, even when signed in. Add the songs to a playlist of your own and download that.');
      if (job.notes.has('no-ytdlp')) notes.push('Links other than Spotify are downloaded with yt-dlp. Install it (pip install yt-dlp, or the yt-dlp.exe from GitHub) and press Find yt-dlp in Download setup below.');
      if (job.notes.has('ytblock')) notes.push('YouTube is blocking requests from this connection for now. Wait a while, or try another network or a VPN.');
      if (job.notes.has('auth-refused')) notes.push('Spotify refused spotDL\'s sign-in. Set up your own Spotify app in Download setup → Spotify account, then sign in again.');

      const el = document.createElement('div');
      el.className = `mx-job mx-job-${job.status}`;
      el.innerHTML = `
        <div class="mx-job-top">
          <span class="mx-job-icon">${icon({ queued: 'schedule', running: 'downloading', done: 'check_circle', failed: 'error', cancelled: 'block' }[job.status])}</span>
          <div class="mx-job-text">
            <div class="mx-job-title" ${job.usedAuth ? 'title="Downloaded with your Spotify sign-in"' : ''}>${escapeHtml(label)}${lockIcon}</div>
            <div class="mx-job-status">${escapeHtml(statusText)} · ${escapeHtml(job.format.toUpperCase())}${via ? ` · from ${escapeHtml(via)} via YouTube Music` : ''}</div>
          </div>
          <div class="mx-job-actions">
            ${job.status === 'done' && job.files?.length ? `<button class="mx-btn mx-btn-ghost" data-job="play">${icon('play_arrow')}Play</button>` : ''}
            ${job.status === 'failed' || job.status === 'cancelled' ? `<button class="mx-btn mx-btn-ghost" data-job="retry">${icon('refresh')}Retry</button>` : ''}
            ${job.status === 'queued' || job.status === 'running' ? `<button class="mx-btn mx-btn-ghost" data-job="cancel">${icon('close')}Cancel</button>` : ''}
            <button class="mx-icon-btn" data-job="log" title="Show output">${icon('terminal')}</button>
          </div>
        </div>
        ${job.status === 'running' ? `<div class="mx-progress"><div style="width:${pct}%"></div></div>` : ''}
        ${notes.map((n) => `<div class="mx-job-note">${icon('info')}${escapeHtml(n)}</div>`).join('')}
        ${job.status === 'failed' && job.errors.length ? `<div class="mx-job-error">${escapeHtml(job.errors[job.errors.length - 1])}</div>` : ''}
        <pre class="mx-log" ${openLogs.has(job.id) ? '' : 'hidden'}>${escapeHtml(job.log.slice(-120).join('\n') || 'No output yet.')}</pre>
      `;
      el.querySelector('[data-job="cancel"]')?.addEventListener('click', () => downloads.cancel(job.id));
      el.querySelector('[data-job="retry"]')?.addEventListener('click', () => {
        downloads.jobs = downloads.jobs.filter((j) => j !== job);
        downloads.add([{ kind: job.kind, query: job.query, source: job.source }], job.format, job.target);
      });
      el.querySelector('[data-job="play"]')?.addEventListener('click', () => {
        const files = job.files.filter((f) => store.byFile.has(f));
        if (files.length) player.playList(files, files[0], 'download');
      });
      el.querySelector('[data-job="log"]').addEventListener('click', () => {
        if (openLogs.has(job.id)) openLogs.delete(job.id); else openLogs.add(job.id);
        renderJobs();
      });
      list.appendChild(el);
      const log = el.querySelector('.mx-log');
      if (!log.hidden) log.scrollTop = log.scrollHeight;
    }
  }

  function renderSetup() {
    if (!downloadRendered) return;
    const statusEl = $(downloadView, '.mx-setup-status');
    const body = $(downloadView, '.mx-setup-body');
    const c = store.config;
    statusEl.className = `mx-setup-status ${c.command ? 'ok' : 'missing'}`;
    statusEl.innerHTML = downloads.detecting
      ? `${icon('progress_activity', 'mx-spin')}Looking for spotDL…`
      : c.command ? `${icon('check_circle')}spotDL ${escapeHtml(c.version || '')}` : `${icon('error')}Not set up`;
    const tool = downloads.tool;
    body.innerHTML = `
      <p class="mx-muted">${c.command
        ? 'Spotify links are downloaded with spotDL, using this command:'
        : c.detectFailed
          ? 'spotDL wasn\'t found. Choose the spotDL .exe you downloaded from GitHub, or install it with <code>pip install spotdl</code> and press Find again.'
          : 'Looking for spotDL on your PATH, in Downloads, and as a Python module…'}</p>
      ${c.command ? `<code class="mx-cmd">${escapeHtml(c.command)}</code>` : ''}
      <div class="mx-setup-row">
        <button class="mx-btn" data-setup="detect" ${downloads.detecting ? 'disabled' : ''}>${icon('search')}Find spotDL</button>
        <button class="mx-btn" data-setup="pick">${icon('folder_open')}Choose file…</button>
        <span class="mx-setup-spacer"></span>
        <button class="mx-btn mx-btn-ghost" data-setup="ffmpeg" ${!c.command || tool?.status === 'running' ? 'disabled' : ''}>${icon('graphic_eq')}Install FFmpeg</button>
        <button class="mx-btn mx-btn-ghost" data-setup="deno" ${!c.command || tool?.status === 'running' ? 'disabled' : ''}>${icon('javascript')}Install Deno</button>
      </div>
      <label class="mx-check">
        <input type="checkbox" data-setup="page-button" ${c.pageButton !== false ? 'checked' : ''}>
        <span>Show a <b>Download</b> button on Spotify pages in the Browser and Streaming tabs</span>
      </label>
      ${renderAccountSection(c)}
      <details class="mx-advanced">
        <summary>Custom command</summary>
        <div class="mx-setup-row">
          <input class="mx-cmd-input" type="text" spellcheck="false" placeholder='e.g. py -m spotdl   or   "C:\\Tools\\spotdl.exe"' value="${escapeHtml(c.command || '')}">
          <button class="mx-btn" data-setup="save">Save</button>
        </div>
        <p class="mx-muted mx-small">The command is run from this mod's data folder; downloads go to <code>library\\</code> inside it.</p>
      </details>
      ${renderYtdlpSection(c)}
      <div class="mx-setup-msg" hidden></div>
      ${tool ? `<div class="mx-tool"><div class="mx-tool-head">${icon(tool.status === 'running' ? 'progress_activity' : tool.status === 'done' ? 'check_circle' : 'error', tool.status === 'running' ? 'mx-spin' : '')}${escapeHtml(tool.label)} — ${escapeHtml(tool.status)}</div><pre class="mx-log">${escapeHtml(tool.log.slice(-60).join('\n'))}</pre></div>` : ''}
    `;
    const msg = $(body, '.mx-setup-msg');
    const say = (text, bad) => { msg.hidden = false; msg.textContent = text; msg.classList.toggle('error', !!bad); };

    $(body, '[data-setup="detect"]').addEventListener('click', () => { store.config.command = ''; store.config.detectFailed = false; downloads.detect(); });
    $(body, '[data-setup="pick"]').addEventListener('click', async () => {
      try {
        const api = await native();
        const [path] = await api.dialog.pickFiles({ title: 'Choose spotDL (spotdl-*.exe or spotdl)' });
        if (!path) return;
        if (/["%]/.test(path)) { say('That path contains a quote or % sign, which can\'t be used.', true); return; }
        say('Checking…');
        const result = await downloads.setCommand(`"${path}"`);
        if (result.ok) renderSetup(); else say(result.message, true);
      } catch (e) { say(e.message || String(e), true); }
    });
    $(body, '[data-setup="save"]').addEventListener('click', async () => {
      say('Checking…');
      const result = await downloads.setCommand($(body, '.mx-cmd-input').value);
      if (result.ok) renderSetup(); else say(result.message, true);
    });
    $(body, '[data-setup="page-button"]').addEventListener('change', async (e) => {
      store.config.pageButton = e.target.checked;
      await store.saveConfig();
      pageButtons.refreshAll();
    });
    wireAccountSection(body);
    wireYtdlpSection(body, say);
    $(body, '[data-setup="ffmpeg"]').addEventListener('click', () => downloads.runTool('Installing FFmpeg', '--download-ffmpeg'));
    $(body, '[data-setup="deno"]').addEventListener('click', () => downloads.runTool('Installing Deno', '--download-deno'));
    const toolLog = $(body, '.mx-tool .mx-log');
    if (toolLog) toolLog.scrollTop = toolLog.scrollHeight;
  }

  // ---------------- Spotify sign-in window ----------------
  // Spotify's sign-in page in a web view on the Browser's session, so if you're signed in to Spotify in a
  // Browser tab you only press Agree. Spotify then redirects to spotDL's server on 127.0.0.1:9900, the
  // token file appears, and the window closes when the account turns signed-in.
  let signInWindow = null; // { el, account }

  function closeSignInWindow() {
    signInWindow?.el.remove();
    signInWindow = null;
  }

  function syncSignInWindow() {
    const a = downloads.account;
    const wanted = a.status === 'signing-in' && a.authUrl && (a.printedUrl || a.showWindow);
    if (!wanted) { closeSignInWindow(); return; }
    if (signInWindow?.account === a) return;
    openSignInWindow(a);
  }

  async function openSignInWindow(account) {
    closeSignInWindow();
    const el = document.createElement('div');
    el.className = 'mx-signin-overlay';
    el.innerHTML = `
      <div class="mx-signin-dialog" role="dialog" aria-label="Sign in to Spotify">
        <div class="mx-signin-head">
          <span class="mx-account-icon">${icon('lock')}</span>
          <div class="mx-account-text">
            <div class="mx-account-title">Sign in to Spotify for spotDL</div>
            <div class="mx-muted mx-small">Log in if asked, then press <b>Agree</b>. This closes on its own. It shares the Browser tab's Spotify sign-in.</div>
          </div>
          <button class="mx-icon-btn" data-si="close" title="Cancel sign-in">${icon('close')}</button>
        </div>
        <div class="mx-signin-body"><div class="mx-muted mx-sp-empty">${icon('progress_activity', 'mx-spin')}Opening Spotify…</div></div>
      </div>
    `;
    container.appendChild(el);
    const mine = { el, account };
    signInWindow = mine;
    el.querySelector('[data-si="close"]').addEventListener('click', () => downloads.cancelSignIn());
    el.addEventListener('pointerdown', (e) => { if (e.target === el) downloads.cancelSignIn(); });
    const body = el.querySelector('.mx-signin-body');
    const webviewAPI = window.ModAPI?.native?.webview;
    try {
      if (!webviewAPI?.authorize) throw new Error('web views need the desktop app');
      await webviewAPI.authorize('music-spotify-signin', account.authUrl, { partition: 'persist:browser' });
    } catch (e) {
      if (signInWindow !== mine) return;
      body.innerHTML = `<div class="mx-muted mx-sp-empty">${icon('error')}Couldn't open the sign-in page here (${escapeHtml(e?.message || String(e))}). Open this address in your browser instead:<code class="mx-cmd">${escapeHtml(account.authUrl)}</code></div>`;
      return;
    }
    if (signInWindow !== mine) return;
    body.replaceChildren();
    const view = document.createElement('webview');
    view.className = 'mx-signin-webview';
    view.setAttribute('partition', 'persist:browser');
    view.setAttribute('allowpopups', ''); // "Continue with Google/Apple/Facebook" popups
    view.setAttribute('src', account.authUrl);
    body.appendChild(view);
  }

  // ---------------- yt-dlp (all other sites) ----------------
  function renderYtdlpSection(c) {
    const detecting = !!downloads.detectingYtdlp;
    const badge = detecting
      ? `${icon('progress_activity', 'mx-spin')}Looking…`
      : c.ytdlpCommand ? `${icon('check_circle')}yt-dlp ${escapeHtml(c.ytdlpVersion || '')}` : `${icon('error')}Not set up`;
    return `
      <div class="mx-account mx-ytdlp ${c.ytdlpCommand ? 'mx-account-signed-in' : 'mx-account-signed-out'}">
        <div class="mx-account-head">
          <span class="mx-account-icon">${icon('travel_explore')}</span>
          <div class="mx-account-text">
            <div class="mx-account-title">yt-dlp</div>
            <div class="mx-muted mx-small">Downloads everything that isn't Spotify: YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud and more, plus the songs of Deezer and Apple Music links. It uses spotDL's FFmpeg and Deno when you've installed them above.</div>
          </div>
          <span class="mx-account-status">${badge}</span>
        </div>
        ${c.ytdlpCommand ? `<code class="mx-cmd">${escapeHtml(c.ytdlpCommand)}</code>` : c.ytdlpDetectFailed && !detecting
          ? '<p class="mx-muted mx-small">yt-dlp wasn\'t found. Install it with <code>pip install yt-dlp</code> (it comes with spotDL\'s pip install), or download <code>yt-dlp.exe</code> from GitHub, then press Find yt-dlp.</p>' : ''}
        <div class="mx-setup-row">
          <button class="mx-btn" data-yt="detect" ${detecting ? 'disabled' : ''}>${icon('search')}Find yt-dlp</button>
          <button class="mx-btn" data-yt="pick">${icon('folder_open')}Choose file…</button>
        </div>
        <details class="mx-advanced">
          <summary>Custom yt-dlp command</summary>
          <div class="mx-setup-row">
            <input class="mx-cmd-input" data-yt="command" type="text" spellcheck="false" placeholder='e.g. python3 -m yt_dlp   or   "C:\\Tools\\yt-dlp.exe"' value="${escapeHtml(c.ytdlpCommand || '')}">
            <button class="mx-btn" data-yt="save">Save</button>
          </div>
        </details>
      </div>
    `;
  }

  function wireYtdlpSection(body, say) {
    body.querySelector('[data-yt="detect"]')?.addEventListener('click', () => {
      store.config.ytdlpCommand = '';
      store.config.ytdlpDetectFailed = false;
      downloads.detectYtdlp();
    });
    body.querySelector('[data-yt="pick"]')?.addEventListener('click', async () => {
      try {
        const api = await native();
        const [path] = await api.dialog.pickFiles({ title: 'Choose yt-dlp (yt-dlp.exe or yt-dlp)' });
        if (!path) return;
        if (/["%]/.test(path)) { say('That path contains a quote or % sign, which can\'t be used.', true); return; }
        say('Checking…');
        const result = await downloads.setYtdlpCommand(`"${path}"`);
        if (result.ok) renderSetup(); else say(result.message, true);
      } catch (e) { say(e.message || String(e), true); }
    });
    body.querySelector('[data-yt="save"]')?.addEventListener('click', async () => {
      say('Checking…');
      const result = await downloads.setYtdlpCommand(body.querySelector('[data-yt="command"]').value);
      if (result.ok) renderSetup(); else say(result.message, true);
    });
  }

  // ---------------- Spotify account (spotDL --user-auth) ----------------
  function renderAccountSection(c) {
    const account = downloads.account;
    const status = account.status;
    const customApp = !!(c.spotifyClientId && c.spotifyClientSecret);
    const badge = {
      unknown: `${icon('progress_activity', 'mx-spin')}Checking…`,
      'signed-out': `${icon('lock')}Not signed in`,
      'signing-in': `${icon('progress_activity', 'mx-spin')}Waiting for you to sign in…`,
      'signed-in': `${icon('check_circle')}Signed in`,
    }[status];
    const buttons = status === 'signed-in'
      ? `<button class="mx-btn" data-account="signin">${icon('sync')}Sign in again</button>
         <button class="mx-btn mx-btn-ghost" data-account="signout">${icon('logout')}Sign out</button>`
      : status === 'signing-in'
        ? `${account.authUrl ? `<button class="mx-btn" data-account="window">${icon('open_in_new')}${account.printedUrl ? 'Show sign-in page' : 'Sign in here instead'}</button>` : ''}
           <button class="mx-btn mx-btn-ghost" data-account="cancel">${icon('close')}Cancel</button>`
        : `<button class="mx-btn mx-btn-primary" data-account="signin" ${!c.command || status === 'unknown' ? 'disabled' : ''}>${icon('login')}Sign in to Spotify</button>`;
    const failedLog = status === 'signed-out' && account.message && account.log.length;
    return `
      <div class="mx-account mx-account-${status}">
        <div class="mx-account-head">
          <span class="mx-account-icon">${icon('account_circle')}</span>
          <div class="mx-account-text">
            <div class="mx-account-title">Spotify account</div>
            <div class="mx-muted mx-small">Only needed for <b>private playlists</b> and your <b>Liked Songs</b>. Public tracks, albums, playlists and artists download without it.</div>
          </div>
          <span class="mx-account-status">${badge}</span>
        </div>
        ${status === 'signing-in' ? `<p class="mx-muted mx-small">${account.printedUrl
          ? 'Log in on Spotify\'s page and press <b>Agree</b>; this finishes on its own.'
          : account.authUrl ? 'A Spotify page should have opened in your browser. Log in and press <b>Agree</b>, or sign in here instead.' : 'Starting spotDL…'} spotDL only asks to read your playlists, Liked Songs and followed artists.</p>` : ''}
        ${status === 'signed-in' ? `<p class="mx-muted mx-small">Downloads now use your sign-in${customApp ? ' through your own Spotify app' : ''}, so private playlists you own or follow work. Playlists made by Spotify (Discover Weekly, Daily Mix) still can't be read.</p>` : ''}
        <div class="mx-setup-row">${buttons}</div>
        ${account.message ? `<div class="mx-setup-msg ${status === 'signed-out' ? 'error' : ''}">${escapeHtml(account.message)}</div>` : ''}
        ${failedLog ? `<details class="mx-advanced"><summary>Sign-in output</summary><pre class="mx-log">${escapeHtml(account.log.slice(-40).join('\n'))}</pre></details>` : ''}
        <details class="mx-advanced" ${customApp || /refused/.test(account.message) ? 'open' : ''}>
          <summary>Use my own Spotify app${customApp ? ' (set)' : ''}</summary>
          <p class="mx-muted mx-small">spotDL signs in through its own shared Spotify app, which Spotify sometimes refuses (<code>INVALID_CLIENT</code>, "user not registered"). If that happens, make your own:</p>
          <ol class="mx-steps mx-small">
            <li>Go to <code>developer.spotify.com/dashboard</code> and create an app.</li>
            <li>Add the redirect URI <code>${SPOTIFY_REDIRECT_URI}</code> exactly, and tick <b>Web API</b>.</li>
            <li>While the app is in development mode, add your Spotify account's email under <b>User Management</b>.</li>
            <li>Paste the app's Client ID and Client secret here, save, then sign in again.</li>
          </ol>
          <div class="mx-setup-row">
            <input class="mx-cmd-input" data-account="client-id" type="text" spellcheck="false" autocomplete="off" placeholder="Client ID" value="${escapeHtml(c.spotifyClientId || '')}">
            <input class="mx-cmd-input" data-account="client-secret" type="password" spellcheck="false" autocomplete="off" placeholder="Client secret" value="${escapeHtml(c.spotifyClientSecret || '')}">
          </div>
          <div class="mx-setup-row">
            <button class="mx-btn" data-account="save-app">Save</button>
            ${customApp ? `<button class="mx-btn mx-btn-ghost" data-account="clear-app">Use spotDL's app</button>` : ''}
            <span class="mx-account-app-msg mx-small"></span>
          </div>
        </details>
      </div>
    `;
  }

  function wireAccountSection(body) {
    const on = (name, fn) => body.querySelector(`[data-account="${name}"]`)?.addEventListener('click', fn);
    on('signin', () => downloads.signIn());
    on('cancel', () => downloads.cancelSignIn());
    on('window', () => {
      downloads.account.showWindow = true;
      if (signInWindow?.account === downloads.account) signInWindow.el.querySelector('webview')?.reload?.();
      else syncSignInWindow();
    });
    on('signout', () => downloads.signOut());
    const appMsg = (text, bad) => {
      const el = body.querySelector('.mx-account-app-msg');
      if (el) { el.textContent = text; el.classList.toggle('error', !!bad); }
    };
    const saveApp = async (id, secret) => {
      store.config.spotifyClientId = id;
      store.config.spotifyClientSecret = secret;
      // A token belongs to the app that issued it, so changing apps means signing in again.
      if (downloads.signedIn()) await downloads.signOut();
      await store.saveConfig();
    };
    on('save-app', async () => {
      const id = body.querySelector('[data-account="client-id"]').value.trim();
      const secret = body.querySelector('[data-account="client-secret"]').value.trim();
      if (!/^[0-9a-f]{32}$/i.test(id) || !/^[0-9a-f]{32}$/i.test(secret)) {
        appMsg('The Client ID and secret are each 32 letters and digits (0-9, a-f), shown on the app\'s Settings page.', true);
        return;
      }
      await saveApp(id, secret);
    });
    on('clear-app', () => saveApp('', ''));
  }

  function renderBadge() {
    const active = downloads.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;
    tabBadge.hidden = !active;
    tabBadge.textContent = active;
  }

  // ---------------- wiring to the shared state ----------------
  function renderAll() {
    renderSidebar();
    renderHeader();
    renderTracks();
    renderNowPlaying();
    renderState();
    renderModes();
    renderTime();
    renderVolume();
  }

  const rerenderTracksSoon = debounce(() => { renderHeader(); renderTracks(); renderSidebar(); }, 250);

  const storeListener = (what) => {
    if (what === 'library') { renderAll(); renderSpotifyPlaylists(); } // "N in your library" counts
    else if (what === 'meta') { rerenderTracksSoon(); renderNowPlaying(); renderQueue(); }
    else if (what === 'playlists') { renderSidebar(); renderHeader(); renderTracks(); }
    else if (what === 'config') renderSetup();
  };
  const playerListener = (what) => {
    if (what === 'time') renderTime();
    else if (what === 'volume') renderVolume();
    else if (what === 'modes') { renderModes(); renderQueue(); }
    else if (what === 'queue') { renderQueue(); renderSkip(); }
    else if (what === 'artwork') renderNowPlaying();
    else { renderNowPlaying(); renderState(); updatePlayingRows(); renderSidebar(); renderTime(); renderQueue(); }
  };
  const downloadListener = (what) => {
    renderBadge();
    if (what === 'config') renderSetup();
    else if (what === 'tool') renderSetup();
    else if (what === 'account') {
      if (downloads.account.status === 'signed-out' && (spotifyLibrary.hasData() || spotifyLibrary.status !== 'idle')) spotifyLibrary.clear();
      syncSignInWindow();
      renderSetup();
      renderDownloadHint();
      renderSpotifyPlaylists();
    } else {
      renderJobs();
      if (what === 'jobs') renderSpotifyPlaylists();
    }
  };
  store.listeners.add(storeListener);
  player.listeners.add(playerListener);
  downloads.listeners.add(downloadListener);

  cleanups.push(() => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('pointerdown', onDocPointer, true);
    document.removeEventListener('keydown', onDocKey);
    window.removeEventListener('blur', closeMenu);
    store.listeners.delete(storeListener);
    player.listeners.delete(playerListener);
    downloads.listeners.delete(downloadListener);
    closeMenu();
    closeSignInWindow();
    streamingHandle?.destroyWebview?.();
  });

  renderAll();
  tracklist.innerHTML = '<div class="mx-empty">' + icon('progress_activity', 'mx-spin') + '<div>Loading library…</div></div>';
  return store.ready()
    .then(() => renderAll())
    .catch((e) => {
      console.error('[music] load failed', e);
      tracklist.innerHTML = `<div class="mx-empty">${icon('error')}<div>Couldn't load your library.</div><div class="mx-empty-hint">${escapeHtml(e.message || String(e))}</div></div>`;
    });
}

// ---------------------------------------------------------------------------
// "Download" button inside web pages
// ---------------------------------------------------------------------------
// Every <webview> in the app (Browser tabs, the Streaming view, any other mod's) gets a small
// script injected on Spotify pages. It shows a floating Download button. Clicking it logs a tagged
// message; we pick that up from the webview's console-message event (webviews have no preload, so
// the console is the one channel back out) and queue the download here.
//
// The tag includes a random per-session token that only exists in the injected script's closure,
// so the page itself can't fake requests. Even a faked one could only queue a Spotify link that
// passes parseDownloadInput.

const PAGE_TOKEN = randomId();
const PAGE_PREFIX = `__modapp_music__:${PAGE_TOKEN}:`;
const PAGE_HOSTS = /^https:\/\/open\.spotify\.com\//i;

// Runs INSIDE the web page (serialised with toString), so it may only use its own arguments.
// No innerHTML: some sites enforce Trusted Types.
function injectedPageButton(prefix) {
  const existing = window.__modappMusicButton;
  if (existing && existing.prefix === prefix) { existing.refresh(); return; }
  if (existing) existing.remove();

  const send = console.log.bind(console);
  const SVG = 'http://www.w3.org/2000/svg';
  const host = document.createElement('div');
  host.id = 'modapp-music-download';
  host.style.cssText = 'position:fixed;right:24px;bottom:104px;z-index:2147483646;';
  const root = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
    .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
    .btn {
      display: inline-flex; align-items: center; gap: 8px; height: 40px; padding: 0 16px 0 12px;
      border: none; border-radius: 999px; cursor: pointer; font-size: 14px; font-weight: 700;
      background: #1ed760; color: #000; box-shadow: 0 8px 24px rgba(0,0,0,.45);
      transition: transform .12s ease, filter .12s ease;
    }
    .btn:hover { transform: scale(1.04); filter: brightness(1.05); }
    .btn:active { transform: scale(.97); }
    .btn svg { width: 20px; height: 20px; fill: currentColor; }
    .menu { display: none; flex-direction: column; min-width: 220px; padding: 4px; border-radius: 8px;
      background: #282828; box-shadow: 0 16px 32px rgba(0,0,0,.5); }
    .menu.open { display: flex; }
    .item { all: unset; cursor: pointer; padding: 10px 12px; border-radius: 4px; color: #fff; font-size: 13px; }
    .item:hover, .item:focus-visible { background: #3e3e3e; }
    .item small { display: block; color: #b3b3b3; font-size: 11px; margin-top: 2px; }
    .toast { max-width: 320px; padding: 10px 14px; border-radius: 8px; background: #fff; color: #000;
      font-size: 13px; font-weight: 600; box-shadow: 0 8px 24px rgba(0,0,0,.45); display: none; }
    .toast.show { display: block; }
    .toast.bad { background: #f15e6c; color: #fff; }
  `;

  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  const toast = document.createElement('div');
  toast.className = 'toast';
  const menu = document.createElement('div');
  menu.className = 'menu';
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.type = 'button';
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M12 16l-5-5 1.41-1.41L11 12.17V4h2v8.17l2.59-2.58L17 11l-5 5zm-7 2h14v2H5v-2z');
  svg.appendChild(path);
  const label = document.createElement('span');
  btn.append(svg, label);
  wrap.append(toast, menu, btn);
  root.append(style, wrap);

  const KIND = { track: 'song', album: 'album', playlist: 'playlist', artist: 'artist' };
  const parse = (href) => {
    try {
      const u = new URL(href, location.href);
      if (u.hostname !== 'open.spotify.com') return null;
      const m = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{10,40})/.exec(u.pathname);
      return m ? { kind: m[1], url: `https://open.spotify.com/${m[1]}/${m[2]}` } : null;
    } catch { return null; }
  };
  const pageTarget = () => parse(location.href);
  const playingTarget = () => {
    const link = document.querySelector(
      '[data-testid="now-playing-widget"] a[href*="/track/"], [data-testid="context-item-link"][href*="/track/"], footer a[href*="/track/"]'
    );
    return link ? parse(link.getAttribute('href')) : null;
  };
  const titleOf = () => (document.title || '').replace(/\s*[|•–-]\s*Spotify.*$/i, '').trim();

  let toastTimer = null;
  function notify(text, ok = true) {
    toast.textContent = text;
    toast.classList.toggle('bad', !ok);
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 3500);
  }

  function request(target, title) {
    menu.classList.remove('open');
    send(prefix + JSON.stringify({ url: target.url, title: title || '' }));
  }

  function refresh() {
    if (!host.isConnected) (document.body || document.documentElement).appendChild(host);
    const page = pageTarget();
    const playing = playingTarget();
    host.style.display = page || playing ? '' : 'none';
    label.textContent = page ? `Download ${KIND[page.kind]}` : 'Download song';
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const page = pageTarget();
    const playing = playingTarget();
    const options = [];
    if (page) options.push({ target: page, text: `This ${KIND[page.kind]}`, sub: titleOf() });
    if (playing && (!page || playing.url !== page.url)) options.push({ target: playing, text: 'The song that\'s playing', sub: '' });
    if (options.length === 1) { request(options[0].target, options[0].sub); return; }
    if (!options.length) return;
    menu.replaceChildren(...options.map((o) => {
      const item = document.createElement('button');
      item.className = 'item';
      item.type = 'button';
      item.textContent = o.text;
      if (o.sub) { const small = document.createElement('small'); small.textContent = o.sub; item.appendChild(small); }
      item.addEventListener('click', (ev) => { ev.stopPropagation(); request(o.target, o.sub); });
      return item;
    }));
    menu.classList.toggle('open');
  });
  const closeMenu = () => menu.classList.remove('open');
  document.addEventListener('click', closeMenu, true);

  const timer = setInterval(refresh, 1000);
  refresh();

  window.__modappMusicButton = {
    prefix,
    refresh,
    notify,
    remove() {
      clearInterval(timer);
      document.removeEventListener('click', closeMenu, true);
      host.remove();
      if (window.__modappMusicButton?.prefix === prefix) delete window.__modappMusicButton;
    },
  };
}

const pageButtons = {
  started: false,
  observer: null,
  attached: new Map(), // webview -> { onReady, onConsole }

  enabled() { return store.config.pageButton !== false; },

  start() {
    if (this.started) return;
    this.started = true;
    document.querySelectorAll('webview').forEach((wv) => this.attach(wv));
    this.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'WEBVIEW') this.attach(node);
          else if (node.getElementsByTagName) for (const wv of node.getElementsByTagName('webview')) this.attach(wv);
        }
      }
    });
    this.observer.observe(document.documentElement, { childList: true, subtree: true });
  },

  stop() {
    this.observer?.disconnect();
    this.observer = null;
    for (const [wv, handlers] of this.attached) {
      wv.removeEventListener('dom-ready', handlers.onReady);
      wv.removeEventListener('console-message', handlers.onConsole);
      this.removeFrom(wv);
    }
    this.attached.clear();
    this.started = false;
  },

  attach(wv) {
    if (this.attached.has(wv)) return;
    const onReady = () => this.injectInto(wv);
    const onConsole = (e) => this.onMessage(wv, e);
    wv.addEventListener('dom-ready', onReady);        // every page load in that webview
    wv.addEventListener('console-message', onConsole);
    this.attached.set(wv, { onReady, onConsole });
    this.injectInto(wv);                              // it may already be loaded
  },

  url(wv) { try { return wv.getURL(); } catch { return ''; } },

  injectInto(wv) {
    if (!wv.isConnected) { this.attached.delete(wv); return; }
    if (!this.enabled()) { this.removeFrom(wv); return; }
    if (!PAGE_HOSTS.test(this.url(wv))) return;
    wv.executeJavaScript(`(${injectedPageButton.toString()})(${JSON.stringify(PAGE_PREFIX)});`)
      .catch(() => { /* not ready yet; dom-ready will try again */ });
  },

  removeFrom(wv) {
    try { wv.executeJavaScript('window.__modappMusicButton && window.__modappMusicButton.remove();').catch(() => {}); } catch { /* not attached */ }
  },

  refreshAll() {
    for (const wv of this.attached.keys()) this.injectInto(wv);
  },

  notify(wv, text, ok = true) {
    if (!wv?.isConnected) return;
    try {
      wv.executeJavaScript(`window.__modappMusicButton && window.__modappMusicButton.notify(${JSON.stringify(text)}, ${ok ? 'true' : 'false'});`).catch(() => {});
    } catch { /* gone */ }
  },

  onMessage(wv, e) {
    const message = String(e.message ?? '');
    if (!message.startsWith(PAGE_PREFIX)) return;
    let payload;
    try { payload = JSON.parse(message.slice(PAGE_PREFIX.length)); } catch { return; }
    const parsed = parseDownloadInput(payload?.url);
    if (parsed.error || parsed.jobs?.[0]?.kind === 'search') {
      this.notify(wv, parsed.error || 'That page can\'t be downloaded.', false);
      return;
    }
    if (!store.config.command) {
      this.notify(wv, 'Set up spotDL first: Music tab → Download → Download setup.', false);
      return;
    }
    const busy = downloads.jobs.some((j) => j.query === parsed.jobs[0].query && (j.status === 'queued' || j.status === 'running'));
    if (busy) { this.notify(wv, 'Already downloading that.'); return; }
    const jobs = parsed.jobs.map((j) => ({ ...j }));
    downloads.add(jobs, FORMATS.includes(store.config.format) ? store.config.format : 'mp3', store.config.target || 'auto', wv);
    const ahead = downloads.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length - 1;
    const name = payload.title ? `“${payload.title}”` : 'it';
    this.notify(wv, ahead > 0 ? `Queued ${name} in Music (${ahead} ahead)` : `Downloading ${name} to Music…`);
  },

  notifyJob(job) {
    const count = job.files?.length || job.done || 0;
    const name = job.listName || 'your download';
    if (job.status === 'done') this.notify(job.origin, `Saved ${count} song${count === 1 ? '' : 's'} from ${name} to Music`);
    else if (job.status === 'failed') this.notify(job.origin, `Couldn't download ${name}. See Music → Download for details.`, false);
  },
};

// ---------------------------------------------------------------------------
// registration + cleanup
// ---------------------------------------------------------------------------

const cleanups = [];

window.ModAPI.registerTab({ id: TAB_ID, label: 'Music', icon: 'music_note', render, fullBleed: true });

// The page button works even if the Music tab is never opened, so load settings now.
pageButtons.start();
store.ready()
  .then(() => { if (!store.config.command && !store.config.detectFailed) downloads.detect(); })
  .catch((e) => console.warn('[music] early load failed', e));

window.ModAPI.onUnload?.(() => {
  // Save exactly where playback is now, then stop saving: pausing and clearing the player below would
  // otherwise overwrite it with an empty position.
  if (sessionLive) writeJson(SESSION_FILE, sessionSnapshot()).catch(() => {});
  sessionLive = false;
  pageButtons.stop();
  for (const fn of cleanups.splice(0)) { try { fn(); } catch (e) { console.warn(e); } }
  for (const job of downloads.jobs) if (job.status === 'running') job.controller.cancel?.();
  player.audio.pause();
  player.audio.removeAttribute('src');
  player.video?.pause();
  installMediaSessionHandlers(false);
  if (hasMediaSession) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; }
  if (player.artworkUrl) URL.revokeObjectURL(player.artworkUrl);
});

})();
