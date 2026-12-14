// Music → Download tab: the "Add music" box, your Spotify playlists, the download list and Settings.
// script.js runs the downloads (spotDL, or yt-dlp for public links and other sites) and shares its state on
// ModAPI.musicMod.shared; this file only draws the tab. Loaded after script.js (mod.json "scripts").
(function () {
'use strict';

// host: the Spotify sign-in window, which script.js owns.
function createDownloadTab(downloadView, host) {
  const { SPOTIFY_REDIRECT_URI, SPOTIFY_MADE_PLAYLIST, FORMATS, FORMAT_LABELS, $, icon, escapeHtml, formatTime, native, store, player, parseDownloadInput, downloads, tools, spotifyLibrary, cleanups, pageButtons } = window.ModAPI.musicMod.shared;
  const downloadRendered = true; // the checks below date from when this lived in script.js

  // ---------------- download view ----------------
  function renderDownload() {
    downloadView.innerHTML = `
      <div class="mx-dl">
        <section class="mx-top">
          <div class="mx-top-head">
            <span class="mx-eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
            <div>
              <h2>Add music</h2>
              <p>Paste a link or type a song. It lands in your library with cover art.</p>
            </div>
          </div>
          <div class="mx-dl-bar">
            <span class="mx-dl-bar-icon">${icon('link')}</span>
            <textarea class="mx-dl-input" rows="1" placeholder="Paste a link, or search for a song"></textarea>
            <button class="mx-btn mx-btn-primary mx-dl-go">${icon('download')}Add</button>
          </div>
          <div class="mx-dl-error" hidden></div>
          <div class="mx-dl-hint"></div>
          <div class="mx-top-foot">
            <div class="mx-dl-options">
              <label>${icon('playlist_add')}
                <select class="mx-dl-target" title="Where the songs go"></select>
              </label>
              <label>${icon('audio_file')}
                <select class="mx-dl-format" title="File type">${FORMATS.map((f) => `<option value="${f}">${escapeHtml(FORMAT_LABELS[f] || f.toUpperCase())}</option>`).join('')}</select>
              </label>
            </div>
            <div class="mx-sources">
              ${[['Spotify', '#1ed760'], ['YouTube', '#ff4d4d'], ['SoundCloud', '#ff8a3d'], ['Bandcamp', '#4cc3d9'], ['Deezer', '#b56bff'], ['Apple Music', '#ff5c7c']]
    .map(([name, color]) => `<span style="--source:${color}">${name}</span>`).join('')}
            </div>
          </div>
        </section>

        <section class="mx-card mx-jobs-card">
          <div class="mx-card-head">
            <h3>${icon('downloading')}Queue</h3>
            <button class="mx-btn mx-btn-ghost mx-dl-clear" hidden>Clear finished</button>
          </div>
          <div class="mx-jobs"></div>
        </section>

        <section class="mx-card mx-side">
          <nav class="mx-side-tabs">
            <button type="button" data-panel-tab="spotify">${icon('queue_music')}Spotify</button>
            <button type="button" data-panel-tab="tools">${icon('build')}Tools<span class="mx-tools-dot"></span></button>
            <button type="button" data-panel-tab="settings">${icon('tune')}Settings</button>
          </nav>
          <div class="mx-panel mx-sp-card" data-panel-body="spotify">
            <div class="mx-sp-head-actions"></div>
            <div class="mx-sp-body"></div>
          </div>
          <div class="mx-panel" data-panel-body="tools">
            <div class="mx-tools-body"></div>
          </div>
          <div class="mx-panel mx-setup" data-panel-body="settings">
            <div class="mx-setup-body"></div>
          </div>
        </section>
      </div>
    `;
    downloadView.querySelectorAll('[data-panel-tab]').forEach((b) => b.addEventListener('click', () => showPanel(b.dataset.panelTab)));
    showPanel(panel);
    tools.listeners.add(renderTools);
    cleanups.push(() => tools.listeners.delete(renderTools));
    tools.check().then(() => downloads.useOwnTools()).catch((e) => console.warn('[music] tool check failed', e));

    const input = $(downloadView, '.mx-dl-input');
    const formatSel = $(downloadView, '.mx-dl-format');
    const targetSel = $(downloadView, '.mx-dl-target');
    const errorEl = $(downloadView, '.mx-dl-error');
    formatSel.value = FORMATS.includes(store.config.format) ? store.config.format : 'mp3';

    function renderTargets() {
      const current = targetSel.value || store.config.target || 'auto';
      targetSel.innerHTML = `
        <option value="auto">Albums and playlists get their own playlist</option>
        <option value="none">Just add to my library</option>
        ${store.playlists.length ? `<optgroup label="Add to one of my playlists">${store.playlists.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}</optgroup>` : ''}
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
      fit();
      renderDownloadHint();
    };
    $(downloadView, '.mx-dl-go').addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    const fit = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 120)}px`; };
    input.addEventListener('input', () => { fit(); renderDownloadHint(); });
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
    downloads.checkAccount();
  }

  // ---------------- side panel ----------------
  let panel = 'spotify';
  function showPanel(name) {
    panel = name;
    downloadView.querySelectorAll('[data-panel-tab]').forEach((b) => b.classList.toggle('active', b.dataset.panelTab === name));
    downloadView.querySelectorAll('[data-panel-body]').forEach((el) => { el.hidden = el.dataset.panelBody !== name; });
    if (name === 'tools') renderTools();
  }

  let installingAll = false;
  function renderTools() {
    const body = $(downloadView, '.mx-tools-body');
    if (!body) return;
    const list = tools.list();
    const needed = list.filter((t) => t.required);
    const ready = needed.every((t) => t.installed);
    $(downloadView, '.mx-tools-dot').classList.toggle('ok', ready);
    const row = (t) => {
      const own = t.id === 'spotdl' && !t.installed && store.config.command;
      const state = t.busy ? `${icon('progress_activity', 'mx-spin')}Downloading…`
        : t.installed ? `${icon('check_circle')}Installed`
          : own ? `${icon('check_circle')}Using yours`
            : !t.available ? 'Not available for this computer'
              : `<button class="mx-btn mx-btn-small" data-tool="${t.id}">${icon('download')}Get</button>`;
      return `
        <div class="mx-tool-row ${t.installed || own ? 'ok' : ''}">
          <div><b>${t.label}</b> <span class="mx-muted">${t.version}</span><div class="mx-muted mx-small">${t.does}</div>
          ${t.error ? `<div class="mx-setup-msg error">${escapeHtml(t.error)}</div>` : ''}</div>
          <span class="mx-tool-state">${state}</span>
        </div>`;
    };
    body.innerHTML = `
      <p class="mx-muted mx-small">${ready ? 'Everything needed for downloads is here.' : 'These are fetched automatically the first time you add something (about 150 MB), or get them now.'}</p>
      ${needed.map(row).join('')}
      ${ready ? '' : `<button class="mx-btn mx-btn-primary" data-tool="all" ${installingAll || needed.some((t) => t.busy) ? 'disabled' : ''}>${icon('bolt')}Get all three</button>`}
      <div class="mx-tools-label">Optional</div>
      ${list.filter((t) => !t.required).map(row).join('')}`;
    body.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', async () => {
      const id = b.dataset.tool;
      b.disabled = true;
      try {
        if (id === 'spotdl') await downloads.installSpotdl();
        else {
          installingAll = id === 'all';
          await tools.install(id === 'all' ? needed.map((t) => t.id) : [id]);
          await downloads.useOwnTools();
        }
      } catch (e) { console.warn('[music] install failed', e); } // the row shows why
      finally { installingAll = false; renderTools(); }
    }));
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
    showPanel('settings');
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
             ${store.config.command
    ? `<button class="mx-btn mx-btn-primary" data-sp="signin">${icon('login')}Sign in to Spotify</button>`
    : `<button class="mx-btn mx-btn-primary" data-sp="spotdl">${icon('download')}Get spotDL first</button>`}
           </div>`;
      body.querySelector('[data-sp="signin"]')?.addEventListener('click', () => downloads.signIn());
      body.querySelector('[data-sp="spotdl"]')?.addEventListener('click', () => showPanel('tools'));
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
          ${quota ? `<p class="mx-muted mx-small">spotDL's built-in Spotify app is shared by everyone who uses spotDL, so Spotify regularly blocks it for a day at a time. This also stops private playlist downloads. Your own free Spotify app gets its own limit and fixes this.</p>` : ''}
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
      <p class="mx-muted mx-small">Songs are saved with the choices above. Playlists made by Spotify (Discover Weekly, Daily Mix) are left out: Spotify doesn't let spotDL read them.</p>`;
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
        ? { ok: true, text: 'Your Liked Songs will come from your signed-in Spotify account.' }
        : { ok: false, text: 'To get your Liked Songs, sign in to Spotify first (Settings → Spotify account).' });
    }
    if (jobs.some((j) => j.kind === 'playlist' && SPOTIFY_MADE_PLAYLIST.test(j.query))) {
      lines.push({ ok: null, text: 'This is a playlist made by Spotify. Up to its first 100 songs can be added; if it fails, copy the songs into a playlist of your own and add that.' });
    } else if (jobs.some((j) => j.kind === 'playlist')) {
      lines.push(signedIn
        ? { ok: true, text: 'Signed in to Spotify, so your private playlists work too.' }
        : { ok: null, text: 'Public playlists work without signing in. For a private one, sign in to Spotify under Settings.' });
    }
    if (jobs.some((j) => j.source === 'deezer' || j.source === 'apple')) {
      lines.push({ ok: null, text: 'Deezer and Apple Music are DRM-protected: their song list is read, and each song is downloaded from YouTube Music.' });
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
      list.innerHTML = `<div class="mx-muted mx-jobs-empty">${icon('music_note')}Songs you add will show up here.</div>`;
      return;
    }
    list.innerHTML = '';
    for (const job of [...downloads.jobs].reverse()) {
      const pct = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : (job.status === 'done' ? 100 : 0);
      const label = job.listName || (job.kind === 'search' ? `“${job.query}”`
        : ({ track: 'A song', album: 'An album', playlist: 'A playlist', artist: 'An artist\'s songs', saved: 'Liked Songs' }[job.kind] || 'Music'));
      const via = { deezer: 'Deezer', apple: 'Apple Music' }[job.source] || '';
      const lockIcon = job.usedAuth ? ` ${icon('lock', 'mx-inline-icon')}` : '';
      const statusText = {
        queued: 'Up next',
        running: job.stage || (job.total ? `Getting song ${Math.min(job.done + 1, job.total)} of ${job.total}` : 'Finding the songs…'),
        done: (() => {
          const n = job.files?.length || job.done;
          const added = n - (job.skipped || 0);
          const parts = [added > 0 ? `${added} song${added === 1 ? '' : 's'} added` : 'Nothing new'];
          if (job.skipped) parts.push(`${job.skipped} already in your library`);
          const missed = job.errors.filter((e) => e.startsWith('Not found on YouTube Music')).length;
          if (missed || job.missing) parts.push(`${missed || job.missing} not found`);
          return parts.join(' · ');
        })(),
        failed: 'Couldn\'t add this',
        cancelled: 'Stopped',
      }[job.status];
      const notes = [];
      if (job.notes.has('ffmpeg')) notes.push('FFmpeg is missing. Get it under Tools, then retry.');
      if (job.notes.has('deno')) notes.push('Some songs may need Deno. Get it under Tools.');
      if (job.notes.has('ytmusic')) notes.push('YouTube Music seems to be blocking downloads right now. Try again later, or with a VPN.');
      if (job.notes.has('no-ytdlp')) notes.push('yt-dlp is missing. Get it under Tools.');
      if (job.notes.has('needs-spotdl')) notes.push('Artists, Liked Songs and private playlists need spotDL. Get it under Tools, then retry.');
      if (job.notes.has('ytblock')) notes.push('YouTube is blocking requests from this connection for now. Wait a while, or try another network or a VPN.');
      if (job.notes.has('quota')) {
        notes.push(store.config.spotifyClientId
          ? 'Spotify has blocked your app for now. Try again after the block ends.'
          : 'Spotify has blocked the download tool for now. Your own free Spotify app (Settings → Spotify account) avoids this.');
      }
      if (job.notes.has('first-100')) notes.push('Only the first 100 songs of a playlist can be added without a Spotify account. Sign in under Settings to get the rest.');
      if (job.notes.has('spotify-blocked')) {
        notes.push(store.config.spotifyClientId
          ? 'Spotify turned down the connection. Check your Spotify app\'s Client ID and secret in Settings → Spotify account.'
          : 'Spotify is blocking the download tool right now. Public links still work; for private playlists, set up your own free Spotify app in Settings → Spotify account.');
      }
      if (job.notes.has('ratelimit')) {
        notes.push(store.config.spotifyClientId
          ? 'Spotify is asking us to slow down. Wait a while and try again.'
          : 'Spotify is limiting the download tool, sometimes for a whole day. Your own free Spotify app (Settings → Spotify account) avoids this.');
      }
      if (job.notes.has('needs-sign-in')) notes.push('Sign in to Spotify under Settings, then try again.');
      if (job.notes.has('private')) {
        notes.push(job.usedAuth
          ? 'Spotify couldn\'t open this playlist. Make sure your signed-in account owns or follows it.'
          : 'This playlist looks private. Sign in to Spotify under Settings, then try again.');
      }
      if (job.notes.has('spotify-made')) notes.push('Spotify doesn\'t share this playlist (one it made itself). Add its songs to a playlist of your own and add that instead.');
      if (job.notes.has('auth-refused')) notes.push('Spotify turned down the sign-in. Set up your own free Spotify app in Settings → Spotify account, then sign in again.');
      const missing = job.errors.filter((e) => e.startsWith('Not found on YouTube Music: ')).map((e) => e.slice('Not found on YouTube Music: '.length));
      if (missing.length) notes.push(`Couldn't find ${missing.length === 1 ? missing[0] : `${missing.length} songs (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''})`}.`);
      if (job.status === 'failed' && !notes.length) notes.push('Something went wrong. Press Details to see what happened, or try again.');

      const el = document.createElement('div');
      el.className = `mx-job mx-job-${job.status}`;
      el.innerHTML = `
        <div class="mx-job-top">
          <span class="mx-job-icon">${icon({ queued: 'schedule', running: 'downloading', done: 'check_circle', failed: 'error', cancelled: 'block' }[job.status])}</span>
          <div class="mx-job-text">
            <div class="mx-job-title" ${job.usedAuth ? 'title="Downloaded with your Spotify sign-in"' : ''}>${escapeHtml(label)}${lockIcon}</div>
            <div class="mx-job-status">${escapeHtml(statusText)}${via ? ` · from ${escapeHtml(via)} via YouTube Music` : ''}</div>
          </div>
          <div class="mx-job-actions">
            ${job.status === 'done' && job.files?.length ? `<button class="mx-btn mx-btn-primary mx-btn-small" data-job="play">${icon('play_arrow')}Play</button>` : ''}
            ${job.status === 'failed' || job.status === 'cancelled' ? `<button class="mx-btn mx-btn-ghost" data-job="retry">${icon('refresh')}Try again</button>` : ''}
            ${job.status === 'queued' || job.status === 'running' ? `<button class="mx-btn mx-btn-ghost" data-job="cancel">${icon('close')}Stop</button>` : ''}
            <button class="mx-btn mx-btn-ghost mx-job-details" data-job="log" title="What the download tool printed">${openLogs.has(job.id) ? 'Hide details' : 'Details'}</button>
          </div>
        </div>
        ${job.status === 'running' ? `<div class="mx-progress"><div style="width:${pct}%"></div></div>` : ''}
        ${notes.map((n) => `<div class="mx-job-note">${icon('info')}<span>${escapeHtml(n)}</span></div>`).join('')}
        <pre class="mx-log" ${openLogs.has(job.id) ? '' : 'hidden'}>${escapeHtml(job.log.slice(-120).join('\n') || 'Nothing to show yet.')}</pre>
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
    const body = $(downloadView, '.mx-setup-body');
    const c = store.config;
    const tool = downloads.tool;
    const findButtons = `
        <button class="mx-btn" data-setup="detect" ${downloads.detecting ? 'disabled' : ''}>${icon('search')}Find spotDL on this computer</button>
        <button class="mx-btn" data-setup="pick">${icon('folder_open')}Choose the file…</button>`;
    body.innerHTML = `
      ${renderAccountSection(c)}
      <label class="mx-check">
        <input type="checkbox" data-setup="page-button" ${c.pageButton !== false ? 'checked' : ''}>
        <span>Show an <b>Add to library</b> button on Spotify pages in the Browser and Streaming tabs</span>
      </label>
      <details class="mx-advanced">
        <summary>Advanced</summary>
        <div class="mx-advanced-body">
          ${c.command ? `<p class="mx-muted mx-small">spotDL ${escapeHtml(c.version || '')}</p><code class="mx-cmd">${escapeHtml(c.command)}</code>` : ''}
          <div class="mx-setup-row">${findButtons}</div>
          ${renderYtdlpSection(c)}
          <p class="mx-muted mx-small">Custom command (run from this mod's data folder; songs go to <code>library\\</code> inside it):</p>
          <div class="mx-setup-row">
            <input class="mx-cmd-input" type="text" spellcheck="false" placeholder='e.g. py -m spotdl   or   "C:\\Tools\\spotdl.exe"' value="${escapeHtml(c.command || '')}">
            <button class="mx-btn" data-setup="save">Save</button>
          </div>
        </div>
      </details>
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
    const toolLog = $(body, '.mx-tool .mx-log');
    if (toolLog) toolLog.scrollTop = toolLog.scrollHeight;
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
            <div class="mx-muted mx-small">Downloads everything that isn't Spotify: YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud and more, plus the songs of Deezer and Apple Music links. Music downloads its own copy (see Tools); set one here only to override it.</div>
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
        : `<button class="mx-btn mx-btn-primary" data-account="signin" ${!c.command || status === 'unknown' ? 'disabled' : ''}>${icon('login')}Sign in to Spotify</button>${c.command ? '' : '<span class="mx-muted mx-small">Needs spotDL (see Tools).</span>'}`;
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
          : account.authUrl ? 'A Spotify page should have opened in your browser. Log in and press <b>Agree</b>, or sign in here instead.' : 'Starting…'} It only asks to read your playlists, Liked Songs and followed artists.</p>` : ''}
        ${status === 'signed-in' ? `<p class="mx-muted mx-small">Downloads now use your sign-in${customApp ? ' through your own Spotify app' : ''}, so private playlists you own or follow work. Playlists made by Spotify (Discover Weekly, Daily Mix) still can't be read.</p>` : ''}
        <div class="mx-setup-row">${buttons}</div>
        ${account.message ? `<div class="mx-setup-msg ${status === 'signed-out' ? 'error' : ''}">${escapeHtml(account.message)}</div>` : ''}
        ${failedLog ? `<details class="mx-advanced"><summary>Sign-in output</summary><pre class="mx-log">${escapeHtml(account.log.slice(-40).join('\n'))}</pre></details>` : ''}
        <details class="mx-advanced" ${customApp || /refused/.test(account.message) ? 'open' : ''}>
          <summary>Use my own Spotify app${customApp ? ' (set)' : ''}</summary>
          <p class="mx-muted mx-small">The download tool shares one Spotify app with everyone who uses it, so Spotify often turns it down or slows it down. Your own free app fixes that, and takes about two minutes:</p>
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
            ${customApp ? `<button class="mx-btn mx-btn-ghost" data-account="clear-app">Stop using my app</button>` : ''}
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
      const open = host.signInWindow();
      if (open?.account === downloads.account) open.el.querySelector('webview')?.reload?.();
      else host.syncSignInWindow();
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

  renderDownload();
  return { renderJobs, renderSetup, renderSpotifyPlaylists, renderDownloadHint };
}

window.ModAPI.musicMod = Object.assign(window.ModAPI.musicMod || {}, { createDownloadTab });
})();
