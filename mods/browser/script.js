/**
 * Browser tab: many tabs without lag.
 *
 * Every live <webview> is its own renderer process, so the cost of "many tabs" is
 * the number of live pages, not the number of tab buttons. This mod keeps that
 * number small:
 *
 *  - Lazy: restored tabs start asleep (URL and title only). A page loads the
 *    first time its tab is opened.
 *  - Capped: at most MAX_LIVE pages are alive. Opening another puts the
 *    least-recently-used background tab to sleep.
 *  - Idle: background tabs unused for IDLE_SLEEP_MS go to sleep.
 *  - Audible tabs (music, calls) are never put to sleep.
 *  - Background tabs are hidden with visibility + z-index, never display:none,
 *    and stay mounted, so switching tabs does no layout work and no reload.
 *
 * A sleeping tab reloads its page when you open it again (scroll position and
 * unsaved form data are lost), which is what makes the saving possible.
 */
(function () {
  'use strict';

  const MOD_ID = 'browser';
  const FILE = 'tabs.json';
  const LS_KEY = 'modapp:browser';
  const PARTITION = 'persist:browser';
  const SEARCH_URL = 'https://duckduckgo.com/?q=';

  // New tab page: shortcuts (yours + most visited) and recent pages, kept in newtab.json.
  const NEWTAB_FILE = 'newtab.json';
  const NEWTAB_LS_KEY = 'modapp:browser:newtab';
  const MAX_SITES = 300;      // visited sites remembered (oldest dropped first)
  const SHORTCUT_COUNT = 10;  // tiles on the page (your own first, then most visited)
  const RECENT_COUNT = 6;

  // Pages built into the browser, opened like web pages: about:downloads, about:settings[?site=<origin>].
  const INTERNAL_PAGES = { downloads: 'Downloads', settings: 'Site settings' };
  const internalPage = (url) => {
    const m = /^about:([a-z]+)/i.exec(String(url || ''));
    return m && INTERNAL_PAGES[m[1].toLowerCase()] ? m[1].toLowerCase() : null;
  };
  const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
  const CLOSED_TABS_MAX = 25;

  const MAX_LIVE = 5;
  const IDLE_SLEEP_MS = 10 * 60 * 1000;
  const SWEEP_MS = 60 * 1000;
  const SAVE_DELAY_MS = 800;

  const newId = () =>
    (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const icon = (name) => el('span', 'br-icon', name);

  function toUrl(input) {
    const text = input.trim();
    if (!text) return '';
    if (/^https?:\/\//i.test(text)) return text;
    if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(text)) return `http://${text}`;
    if (/^([\w-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text)) return `https://${text}`;
    return SEARCH_URL + encodeURIComponent(text);
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  function tabLabel(tab) {
    return tab.title || hostOf(tab.url) || 'New tab';
  }

  function timeAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
  }

  // A site's icon: its own /favicon.ico, or the first letter on a colour picked from the name.
  function siteIcon(url, label) {
    const box = el('span', 'br-nt-favicon');
    const host = hostOf(url);
    const letter = (label || host || '?').trim().charAt(0).toUpperCase() || '?';
    let hue = 0;
    for (const ch of host || letter) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
    box.style.setProperty('--hue', String(hue));
    box.textContent = letter;
    if (host) {
      const img = new Image();
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.decoding = 'async';
      img.onload = () => { if (img.naturalWidth > 1) { box.textContent = ''; box.classList.add('has-img'); box.appendChild(img); } };
      try { img.src = `${new URL(url).origin}/favicon.ico`; } catch { /* no icon */ }
    }
    return box;
  }

  // New tab data: { version, shortcuts: [{ id, title, url }], hidden: [host], sites: { host: { url, title, count, last } } }
  function createNewTabStore() {
    const fs = ModAPI.native?.fs;
    return {
      async load() {
        try {
          if (fs) return (await fs.exists(NEWTAB_FILE)) ? JSON.parse(await fs.readFile(NEWTAB_FILE)) : null;
          return JSON.parse(localStorage.getItem(NEWTAB_LS_KEY));
        } catch (err) {
          console.warn('[browser] new tab data unreadable:', err);
          return null;
        }
      },
      async save(data) {
        const text = JSON.stringify(data);
        if (fs) await fs.writeFile(NEWTAB_FILE, text);
        else localStorage.setItem(NEWTAB_LS_KEY, text);
      },
    };
  }

  // ---------------------------------------------------------------- storage

  function createStore() {
    // Each mod automatically uses its own ID - no forMod() needed
    const fs = ModAPI.native?.fs;
    if (fs) {
      return {
        async load() {
          try {
            return (await fs.exists(FILE)) ? JSON.parse(await fs.readFile(FILE)) : null;
          } catch (err) {
            console.error('[browser] load failed:', err);
            return null;
          }
        },
        save: (data) => fs.writeFile(FILE, JSON.stringify(data)),
      };
    }
    return {
      async load() {
        try { return JSON.parse(localStorage.getItem(LS_KEY)); } catch { return null; }
      },
      async save(data) { localStorage.setItem(LS_KEY, JSON.stringify(data)); },
    };
  }

  // The main process checks the permission, that the mod is enabled, and that the URL is http(s).
  // ModAPI.native sends this mod's id with the call; no id is passed or defaulted here.
  async function gate(tab) {
    const webview = ModAPI.native?.webview;
    if (webview?.authorize) await webview.authorize(tab.id, tab.url, { partition: PARTITION });
  }

  // ------------------------------------------------------------------- build

  const store = createStore();
  let root = null;

  function build() {
    if (root) return root;

    let tabs = [];
    let activeId = null;
    let saveTimer = null;
    const tabEls = new Map(); // id -> { root, title, audio }
    const active = () => tabs.find((t) => t.id === activeId); // used while the toolbar is being built

    // ---- DOM

    const tabList = el('div', 'br-tab-list');
    tabList.setAttribute('role', 'tablist');
    tabList.setAttribute('aria-label', 'Browser tabs');
    const addBtn = el('button', 'br-btn');
    addBtn.type = 'button';
    addBtn.title = 'New tab';
    addBtn.setAttribute('aria-label', 'New tab');
    addBtn.appendChild(icon('add'));
    const tabBar = el('div', 'br-tabbar');
    tabBar.append(tabList, addBtn);

    function navButton(name, label) {
      const b = el('button', 'br-btn');
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.appendChild(icon(name));
      return b;
    }
    const ui = window.ModAPI.browserMod; // panels from ui.js
    const backBtn = navButton('arrow_back', 'Back (Alt+Left)');
    const forwardBtn = navButton('arrow_forward', 'Forward (Alt+Right)');
    const reloadBtn = navButton('refresh', 'Reload (Ctrl+R)');
    const urlInput = el('input', 'br-url');
    urlInput.type = 'text';
    urlInput.placeholder = 'Search or enter a web address';
    urlInput.spellcheck = false;
    urlInput.setAttribute('aria-label', 'Address');
    const siteInfo = ui.createSiteInfo({
      getTab: () => active(),
      partition: PARTITION,
      reload: () => { try { active()?.view?.reload(); } catch { /* not ready */ } },
      openSettings: (origin) => openInternal(`about:settings?site=${encodeURIComponent(origin)}`),
    });
    const zoomBtn = el('button', 'br-zoom-btn');
    zoomBtn.type = 'button';
    zoomBtn.title = 'Reset zoom (Ctrl+0)';
    zoomBtn.hidden = true;
    const starBtn = navButton('star', 'Bookmark this page (Ctrl+D)');
    starBtn.classList.add('br-star');
    const address = el('div', 'br-address');
    address.append(siteInfo.button, urlInput, zoomBtn, starBtn);
    const downloadsUi = ui.createDownloadsButton({ openAll: () => openInternal('about:downloads') });
    const menuBtn = navButton('more_vert', 'Menu');
    const toolbar = el('div', 'br-toolbar');
    toolbar.append(backBtn, forwardBtn, reloadBtn, address, downloadsUi.button, menuBtn);

    const findBar = ui.createFindBar({ getView: () => active()?.view || null, onClose: () => active()?.view?.focus() });

    const empty = el('div', 'br-empty');
    const newTabPage = el('div', 'br-newtab');
    newTabPage.hidden = true;
    const internalView = el('div', 'br-internal');
    internalView.hidden = true;
    const errorPage = el('div', 'br-error-page');
    errorPage.hidden = true;
    const stack = el('div', 'br-stack');
    stack.append(empty, newTabPage, internalView, errorPage);

    root = el('div', 'br-root');
    root.append(tabBar, toolbar, findBar.el, stack);
    const closedTabs = []; // recently closed: { url, title, index }, newest last

    // ---- helpers


    function persist() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const data = {
          version: 1,
          activeId,
          tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title })),
        };
        Promise.resolve(store.save(data)).catch((err) => console.error('[browser] save failed:', err));
      }, SAVE_DELAY_MS);
    }

    function makeTab(url = '', title = '', id = newId()) {
      return {
        id, url, title,
        view: null, waking: false, error: '',
        loading: false, audible: false, favicon: '', loadError: null,
        lastActive: Date.now(),
      };
    }

    // ---- tab strip

    function patchTab(tab) {
      const parts = tabEls.get(tab.id);
      if (!parts) return;
      parts.title.textContent = tabLabel(tab);
      parts.audio.hidden = !tab.audible;
      // Spinner while loading, then the site's icon (or a globe / the internal page's icon).
      const iconKey = tab.loading || tab.waking ? 'spin' : internalPage(tab.url) ? `i:${internalPage(tab.url)}` : tab.favicon ? `f:${tab.favicon}` : tab.url ? 'globe' : 'new';
      if (parts.fav.dataset.key !== iconKey) {
        parts.fav.dataset.key = iconKey;
        parts.fav.replaceChildren();
        if (iconKey === 'spin') parts.fav.appendChild(el('span', 'br-tab-spinner'));
        else if (iconKey.startsWith('i:')) parts.fav.appendChild(icon(internalPage(tab.url) === 'downloads' ? 'download' : 'tune'));
        else if (iconKey.startsWith('f:')) {
          const img = new Image();
          img.alt = '';
          img.referrerPolicy = 'no-referrer';
          img.onerror = () => { parts.fav.dataset.key = 'globe'; parts.fav.replaceChildren(icon('public')); };
          img.src = tab.favicon;
          parts.fav.appendChild(img);
        } else parts.fav.appendChild(icon(iconKey === 'globe' ? 'public' : 'tab'));
      }
      parts.root.classList.toggle('asleep', !tab.view && !tab.waking && !!tab.url);
      parts.root.title = tab.url ? `${tabLabel(tab)}\n${tab.url}${tab.view ? '' : '\n(asleep, loads when opened)'}` : '';
    }

    function renderTabs() {
      tabEls.clear();
      const nodes = tabs.map((tab) => {
        const selected = tab.id === activeId;
        const node = el('div', 'br-tab');
        node.setAttribute('role', 'tab');
        node.setAttribute('aria-selected', String(selected));
        node.tabIndex = selected ? 0 : -1;

        const audio = icon('volume_up');
        audio.classList.add('br-tab-audio');
        audio.hidden = true;
        const title = el('span', 'br-tab-title');
        const fav = el('span', 'br-tab-fav');
        const close = el('button', 'br-tab-close');
        close.type = 'button';
        close.tabIndex = -1;
        close.title = 'Close tab';
        close.setAttribute('aria-label', 'Close tab');
        close.appendChild(icon('close'));
        node.append(fav, audio, title, close);

        node.addEventListener('click', (event) => {
          if (!event.target.closest('.br-tab-close')) select(tab.id);
        });
        node.addEventListener('auxclick', (event) => { if (event.button === 1) closeTab(tab.id); });
        close.addEventListener('click', () => closeTab(tab.id));
        node.addEventListener('keydown', (event) => {
          const i = tabs.findIndex((t) => t.id === tab.id);
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(tab.id); }
          else if (event.key === 'Delete') { event.preventDefault(); closeTab(tab.id); }
          else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault();
            const step = event.key === 'ArrowRight' ? 1 : -1;
            select(tabs[(i + step + tabs.length) % tabs.length].id);
            tabList.querySelector('[aria-selected="true"]')?.focus();
          }
        });

        tabEls.set(tab.id, { root: node, title, audio, fav });
        patchTab(tab);
        return node;
      });
      tabList.replaceChildren(...nodes);
      tabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    // ---- toolbar + empty state

    function syncToolbar() {
      const tab = active();
      const view = tab?.view;
      let canBack = false, canForward = false;
      try { canBack = !!view?.canGoBack(); canForward = !!view?.canGoForward(); } catch { /* not ready yet */ }
      backBtn.disabled = !canBack;
      forwardBtn.disabled = !canForward;
      reloadBtn.disabled = !view;
      const loading = !!tab?.loading;
      reloadBtn.replaceChildren(icon(loading ? 'close' : 'refresh'));
      reloadBtn.title = loading ? 'Stop' : 'Reload';
      reloadBtn.setAttribute('aria-label', reloadBtn.title);
      if (document.activeElement !== urlInput) urlInput.value = tab?.url || '';
      siteInfo.update();
      const web = /^https?:/i.test(tab?.url || '');
      starBtn.hidden = !web;
      const marked = web && nt.shortcuts.some((s) => s.url === tab.url);
      starBtn.classList.toggle('on', marked);
      starBtn.title = marked ? 'Remove bookmark (Ctrl+D)' : 'Bookmark this page (Ctrl+D)';
      const zoom = web ? zoomFor(tab.url) : 1;
      zoomBtn.hidden = zoom === 1;
      zoomBtn.textContent = `${Math.round(zoom * 100)}%`;

      // A blank tab shows the new tab page, about: pages their own page, a failed load an error page;
      // a tab that is still waking shows a message.
      const blank = !!tab && !tab.url && !tab.error;
      const internal = internalPage(tab?.url);
      showNewTab(blank, tab?.id);
      showInternal(internal ? tab : null);
      showError(tab && !internal && tab.loadError ? tab : null);
      if (!blank && !internal && (!tab || (!tab.view && !tab.waking))) {
        empty.hidden = false;
        empty.textContent = tab?.error ? tab.error : 'Loading...';
      } else {
        empty.hidden = true;
      }
    }

    // ---- internal pages (about:downloads, about:settings)

    let internalShown = '';
    function showInternal(tab) {
      const key = tab ? `${tab.id}|${tab.url}` : '';
      internalView.hidden = !tab;
      if (!tab || key === internalShown) { if (!tab) internalShown = ''; return; }
      internalShown = key;
      const page = internalPage(tab.url);
      if (page === 'downloads') ui.renderDownloadsPage(internalView);
      else if (page === 'settings') {
        const site = new URLSearchParams(String(tab.url).split('?')[1] || '').get('site') || '';
        ui.renderSiteSettings(internalView, { focusOrigin: site });
      }
    }

    // Opens an about: page in a tab: switches to it if it's already open, otherwise a new tab.
    function openInternal(url) {
      const page = internalPage(url);
      const existing = tabs.find((t) => internalPage(t.url) === page);
      if (existing) {
        if (existing.url !== url) { existing.url = url; internalShown = ''; }
        select(existing.id);
        return;
      }
      addTab(url, { nextToActive: true });
    }

    // ---- error page (the page couldn't be loaded)

    function showError(tab) {
      errorPage.hidden = !tab;
      if (!tab) return;
      const err = tab.loadError;
      errorPage.replaceChildren();
      const box = el('div', 'br-error-box');
      box.append(
        icon('cloud_off'),
        el('h2', '', 'This site can\'t be reached'),
        el('p', 'br-muted', `${hostOf(err.url) || err.url} — ${err.description || 'the page failed to load'}`),
        el('code', 'br-error-code', String(err.code)),
      );
      const retry = el('button', 'br-pill br-pill-primary', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', () => { tab.loadError = null; syncToolbar(); try { tab.view?.reload(); } catch { tab.view?.setAttribute('src', err.url); } });
      box.appendChild(retry);
      errorPage.appendChild(box);
    }

    // ---- zoom (remembered per site, like a browser)

    function zoomFor(url) {
      const host = hostOf(url);
      const z = Number(nt.zoom?.[host]);
      return Number.isFinite(z) && z > 0 ? z : 1;
    }
    function applyZoom(tab) {
      if (!tab?.view || !/^https?:/i.test(tab.url)) return;
      try { tab.view.setZoomFactor(zoomFor(tab.url)); } catch { /* not ready */ }
    }
    function changeZoom(direction) {
      const tab = active();
      if (!tab?.view || !/^https?:/i.test(tab.url)) return;
      const current = zoomFor(tab.url);
      let next = 1;
      if (direction > 0) next = ZOOM_STEPS.find((z) => z > current + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
      else if (direction < 0) next = [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001) ?? ZOOM_STEPS[0];
      const host = hostOf(tab.url);
      nt.zoom = nt.zoom || {};
      if (next === 1) delete nt.zoom[host]; else nt.zoom[host] = next;
      saveNewTab();
      // Chromium zooms every open page of that site together.
      for (const t of tabs) if (hostOf(t.url) === host) applyZoom(t);
      syncToolbar();
    }

    // ---- bookmarks (they're your shortcuts on the new tab page)

    function toggleBookmark() {
      const tab = active();
      if (!tab || !/^https?:/i.test(tab.url)) return;
      const existing = nt.shortcuts.find((s) => s.url === tab.url);
      if (existing) nt.shortcuts = nt.shortcuts.filter((s) => s !== existing);
      else nt.shortcuts.push({ id: newId(), title: tab.title || hostOf(tab.url), url: tab.url });
      saveNewTab();
      syncToolbar();
    }

    // ---- new tab page

    const ntStore = createNewTabStore();
    let nt = { version: 1, shortcuts: [], hidden: [], sites: {}, zoom: {} };
    let ntSaveTimer = null;
    let ntEditing = null; // shortcut being added/edited: { id?, title, url } or null
    let ntClock = null;

    function saveNewTab() {
      clearTimeout(ntSaveTimer);
      ntSaveTimer = setTimeout(() => {
        Promise.resolve(ntStore.save(nt)).catch((err) => console.error('[browser] saving the new tab page failed:', err));
      }, SAVE_DELAY_MS);
    }

    // Count a visit to a page (one per site, keyed by host) for "most visited" and "Recent".
    function recordVisit(url, title) {
      if (!/^https?:/i.test(url || '')) return;
      const host = hostOf(url);
      if (!host) return;
      const site = nt.sites[host] || (nt.sites[host] = { url, title: '', count: 0, last: 0 });
      if (site.url !== url || Date.now() - site.last > 30 * 60 * 1000) site.count += 1; // reloads don't count
      site.url = url;
      if (title) site.title = title;
      site.last = Date.now();
      const hosts = Object.keys(nt.sites);
      if (hosts.length > MAX_SITES) {
        hosts.sort((a, b) => nt.sites[a].last - nt.sites[b].last);
        for (const h of hosts.slice(0, hosts.length - MAX_SITES)) delete nt.sites[h];
      }
      saveNewTab();
    }

    function recordTitle(url, title) {
      const site = nt.sites[hostOf(url)];
      if (site && title && site.url === url) { site.title = title; saveNewTab(); }
    }

    // Your shortcuts first, then the most visited sites you haven't removed.
    function shortcutTiles() {
      const own = nt.shortcuts.map((s) => ({ ...s, own: true }));
      const taken = new Set(own.map((s) => hostOf(s.url)));
      const hidden = new Set(nt.hidden);
      const top = Object.entries(nt.sites)
        .filter(([host]) => !taken.has(host) && !hidden.has(host))
        .sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last)
        .map(([host, s]) => ({ title: s.title || host, url: s.url, host, own: false }));
      return [...own, ...top].slice(0, SHORTCUT_COUNT);
    }

    function greeting() {
      const h = new Date().getHours();
      return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    }

    function renderClock() {
      const time = newTabPage.querySelector('.br-nt-time');
      const date = newTabPage.querySelector('.br-nt-date');
      if (!time) return;
      const d = new Date();
      time.textContent = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      date.textContent = `${greeting()} · ${d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}`;
    }

    function renderNewTab() {
      const wasFocused = document.activeElement?.classList.contains('br-nt-search-input');
      const typed = newTabPage.querySelector('.br-nt-search-input')?.value || '';
      newTabPage.replaceChildren();
      const col = el('div', 'br-nt-col');

      // clock + greeting
      const head = el('div', 'br-nt-head');
      head.append(el('div', 'br-nt-time'), el('div', 'br-nt-date'));
      col.appendChild(head);

      // search
      const form = el('form', 'br-nt-search');
      const input = el('input', 'br-nt-search-input');
      input.type = 'text';
      input.placeholder = 'Search DuckDuckGo or type a web address';
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', 'Search or address');
      input.value = typed;
      form.append(icon('search'), input);
      form.addEventListener('submit', (event) => { event.preventDefault(); if (input.value.trim()) go(input.value); });
      col.appendChild(form);

      // shortcuts
      const grid = el('div', 'br-nt-grid');
      for (const tile of shortcutTiles()) {
        const a = el('a', 'br-nt-tile');
        a.href = tile.url;
        a.title = `${tile.title}\n${tile.url}`;
        a.addEventListener('click', (event) => { event.preventDefault(); go(tile.url); });
        a.append(siteIcon(tile.url, tile.title), el('span', 'br-nt-tile-label', tile.title));
        const actions = el('span', 'br-nt-tile-actions');
        if (tile.own) {
          const edit = el('button', 'br-nt-mini');
          edit.type = 'button';
          edit.title = 'Edit shortcut';
          edit.appendChild(icon('edit'));
          edit.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); ntEditing = { ...tile }; renderNewTab(); });
          actions.appendChild(edit);
        }
        const remove = el('button', 'br-nt-mini');
        remove.type = 'button';
        remove.title = tile.own ? 'Remove shortcut' : "Don't show this site";
        remove.appendChild(icon('close'));
        remove.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (tile.own) nt.shortcuts = nt.shortcuts.filter((s) => s.id !== tile.id);
          else if (!nt.hidden.includes(tile.host)) nt.hidden.push(tile.host);
          saveNewTab();
          renderNewTab();
        });
        actions.appendChild(remove);
        a.appendChild(actions);
        grid.appendChild(a);
      }
      const add = el('button', 'br-nt-tile br-nt-add');
      add.type = 'button';
      add.title = 'Add shortcut';
      const plus = el('span', 'br-nt-favicon br-nt-plus');
      plus.appendChild(icon('add'));
      add.append(plus, el('span', 'br-nt-tile-label', 'Add shortcut'));
      add.addEventListener('click', () => { ntEditing = { title: '', url: '' }; renderNewTab(); });
      grid.appendChild(add);
      col.appendChild(grid);

      // add / edit shortcut
      if (ntEditing) {
        const dialog = el('form', 'br-nt-edit');
        const title = el('input', 'br-nt-field');
        title.placeholder = 'Name';
        title.value = ntEditing.title || '';
        title.setAttribute('aria-label', 'Shortcut name');
        const url = el('input', 'br-nt-field');
        url.placeholder = 'Web address, e.g. github.com';
        url.value = ntEditing.url || '';
        url.spellcheck = false;
        url.setAttribute('aria-label', 'Shortcut address');
        const error = el('div', 'br-nt-error');
        error.hidden = true;
        const save = el('button', 'br-nt-btn br-nt-primary', ntEditing.id ? 'Save' : 'Add');
        save.type = 'submit';
        const cancel = el('button', 'br-nt-btn', 'Cancel');
        cancel.type = 'button';
        cancel.addEventListener('click', () => { ntEditing = null; renderNewTab(); });
        const buttons = el('div', 'br-nt-edit-buttons');
        buttons.append(cancel, save);
        dialog.append(el('div', 'br-nt-edit-title', ntEditing.id ? 'Edit shortcut' : 'Add shortcut'), title, url, error, buttons);
        dialog.addEventListener('submit', (event) => {
          event.preventDefault();
          const target = toUrl(url.value);
          if (!target || target.startsWith(SEARCH_URL)) { error.hidden = false; error.textContent = 'Enter a web address, like github.com.'; url.focus(); return; }
          const name = title.value.trim() || hostOf(target);
          if (ntEditing.id) {
            const s = nt.shortcuts.find((x) => x.id === ntEditing.id);
            if (s) Object.assign(s, { title: name, url: target });
          } else {
            nt.shortcuts.push({ id: newId(), title: name, url: target });
            nt.hidden = nt.hidden.filter((h) => h !== hostOf(target));
          }
          ntEditing = null;
          saveNewTab();
          renderNewTab();
        });
        dialog.addEventListener('keydown', (event) => { if (event.key === 'Escape') { ntEditing = null; renderNewTab(); } });
        col.appendChild(dialog);
        requestAnimationFrame(() => (ntEditing.id ? title : (title.value ? url : title)).focus());
      }

      // recent pages
      const recent = Object.entries(nt.sites).sort((a, b) => b[1].last - a[1].last).slice(0, RECENT_COUNT);
      if (recent.length) {
        const section = el('div', 'br-nt-recent');
        const label = el('div', 'br-nt-section');
        const clear = el('button', 'br-nt-link', 'Clear history');
        clear.type = 'button';
        clear.addEventListener('click', () => {
          if (!window.confirm('Clear the browsing history used for "Recent" and most visited shortcuts? Your own shortcuts stay.')) return;
          nt.sites = {};
          nt.hidden = [];
          saveNewTab();
          renderNewTab();
        });
        label.append(el('span', '', 'Recent'), clear);
        section.appendChild(label);
        for (const [host, site] of recent) {
          const row = el('a', 'br-nt-row');
          row.href = site.url;
          row.title = site.url;
          row.addEventListener('click', (event) => { event.preventDefault(); go(site.url); });
          const text = el('span', 'br-nt-row-text');
          text.append(el('span', 'br-nt-row-title', site.title || host), el('span', 'br-nt-row-sub', `${host} · ${timeAgo(site.last)}`));
          row.append(siteIcon(site.url, site.title || host), text);
          section.appendChild(row);
        }
        col.appendChild(section);
      }

      newTabPage.appendChild(col);
      renderClock();
      if (wasFocused && !ntEditing) input.focus();
    }

    // Each blank tab gets its own fresh page: switching to another blank tab clears the search box.
    let ntShownFor = null;
    function showNewTab(show, tabId) {
      const sameTab = ntShownFor === tabId;
      if (newTabPage.hidden === !show && (!show || sameTab)) return;
      ntShownFor = show ? tabId : null;
      if (show && !sameTab) {
        const input = newTabPage.querySelector('.br-nt-search-input');
        if (input) input.value = '';
        ntEditing = null;
      }
      newTabPage.hidden = !show;
      clearInterval(ntClock);
      ntClock = null;
      if (show) {
        renderNewTab();
        ntClock = setInterval(renderClock, 15000);
      }
    }

    function focusNewTabSearch() {
      requestAnimationFrame(() => newTabPage.querySelector('.br-nt-search-input')?.focus());
    }

    ntStore.load().then((data) => {
      if (data && typeof data === 'object') {
        nt = {
          version: 1,
          shortcuts: Array.isArray(data.shortcuts) ? data.shortcuts.filter((s) => s && typeof s.url === 'string' && /^https?:/i.test(s.url)) : [],
          hidden: Array.isArray(data.hidden) ? data.hidden.filter((h) => typeof h === 'string') : [],
          sites: data.sites && typeof data.sites === 'object' ? data.sites : {},
          zoom: data.zoom && typeof data.zoom === 'object' ? data.zoom : {},
        };
      }
      if (!newTabPage.hidden) renderNewTab();
      for (const t of tabs) applyZoom(t);
      syncToolbar();
    });

    function applyStacking() {
      for (const t of tabs) if (t.view) t.view.classList.toggle('active', t.id === activeId);
    }

    // ---- page lifecycle

    async function wake(tab) {
      if (tab.view || tab.waking || !tab.url || internalPage(tab.url)) return;
      tab.waking = true;
      tab.error = '';
      patchTab(tab);
      try {
        await gate(tab);
      } catch (err) {
        tab.waking = false;
        tab.error = `This page can't be opened: ${err.message || err}`;
        patchTab(tab);
        syncToolbar();
        return;
      }
      tab.waking = false;
      if (tab.view || !tabs.includes(tab)) return;

      const view = document.createElement('webview');
      view.className = 'br-view';
      view.setAttribute('partition', PARTITION);
      // allowpopups lets window.open reach main.js at all; the webview window-open handler there decides
      // what happens (real popups are embedded in a frame inside the app, new tabs load in place).
      view.setAttribute('allowpopups', '');
      // Browser shortcuts pressed inside the page come back as "modapp-shortcut" (webview-bridge.js).
      view.setAttribute('data-browser-shortcuts', '');
      view.setAttribute('src', tab.url);
      // No nodeintegration / contextisolation attributes here: Electron treats them as boolean
      // attributes, so setting them to "false" would switch them ON. Node access and preloads are
      // locked down in main.js (will-attach-webview).

      let titleFrame = 0;
      view.addEventListener('page-title-updated', (e) => {
        tab.title = e.title || '';
        if (!titleFrame) titleFrame = requestAnimationFrame(() => { titleFrame = 0; patchTab(tab); });
        recordTitle(tab.url, tab.title);
        persist();
      });
      const onNavigate = (e) => {
        if (e.isMainFrame === false) return;
        tab.url = e.url;
        if (e.type === 'did-navigate') recordVisit(e.url, '');
        if (tab.id === activeId) syncToolbar();
        persist();
      };
      view.addEventListener('did-navigate', onNavigate);
      view.addEventListener('did-navigate-in-page', onNavigate);
      view.addEventListener('did-start-loading', () => { tab.loading = true; patchTab(tab); if (tab.id === activeId) syncToolbar(); });
      view.addEventListener('did-stop-loading', () => { tab.loading = false; patchTab(tab); if (tab.id === activeId) syncToolbar(); });
      view.addEventListener('dom-ready', () => { applyZoom(tab); if (tab.id === activeId) syncToolbar(); });
      view.addEventListener('did-navigate', () => { tab.loadError = null; tab.favicon = ''; applyZoom(tab); patchTab(tab); });
      view.addEventListener('page-favicon-updated', (e) => {
        const fav = (e.favicons || []).find((u) => /^(https?|data):/i.test(u));
        if (fav && fav !== tab.favicon) { tab.favicon = fav; patchTab(tab); }
      });
      view.addEventListener('did-fail-load', (e) => {
        // -3 is "aborted" (a newer navigation took over): not an error to show.
        if (e.isMainFrame === false || e.errorCode === -3) return;
        tab.loadError = { code: e.errorCode, description: e.errorDescription, url: e.validatedURL || tab.url };
        tab.loading = false;
        patchTab(tab);
        if (tab.id === activeId) syncToolbar();
      });
      // A link asked for a new tab (target=_blank, Ctrl/middle-click, "Open link in new tab").
      view.addEventListener('modapp-open-url', (e) => {
        e.preventDefault();
        addTab(e.detail.url, { background: e.detail.disposition === 'background-tab', nextToActive: true });
      });
      view.addEventListener('modapp-shortcut', (e) => runShortcut(e.detail.action));
      view.addEventListener('media-started-playing', () => { tab.audible = true; patchTab(tab); });
      view.addEventListener('media-paused', () => { tab.audible = false; patchTab(tab); });

      stack.appendChild(view);
      tab.view = view;
      applyStacking();
      patchTab(tab);
      syncToolbar();
      enforceCap();
    }

    function sleep(tab) {
      if (!tab.view) return;
      tab.view.remove();
      tab.view = null;
      tab.loading = false;
      tab.audible = false;
      patchTab(tab);
    }

    function enforceCap() {
      for (;;) {
        const live = tabs.filter((t) => t.view);
        if (live.length <= MAX_LIVE) return;
        const candidates = live
          .filter((t) => t.id !== activeId && !t.audible)
          .sort((a, b) => a.lastActive - b.lastActive);
        if (!candidates.length) return;
        sleep(candidates[0]);
      }
    }

    setInterval(() => {
      const now = Date.now();
      for (const t of tabs) {
        if (t.view && t.id !== activeId && !t.audible && now - t.lastActive > IDLE_SLEEP_MS) sleep(t);
      }
    }, SWEEP_MS);

    // ---- actions

    function select(id) {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) return;
      activeId = id;
      tab.lastActive = Date.now();
      wake(tab);
      applyStacking();
      enforceCap();
      renderTabs();
      syncToolbar();
      findBar.retarget();
      persist();
    }

    // background: open without switching to it; nextToActive: right after the current tab (link tabs).
    function addTab(url = '', { background = false, nextToActive = false } = {}) {
      const tab = makeTab(url);
      if (internalPage(url)) tab.title = INTERNAL_PAGES[internalPage(url)];
      const at = nextToActive ? tabs.findIndex((t) => t.id === activeId) + 1 : tabs.length;
      tabs.splice(at > 0 ? at : tabs.length, 0, tab);
      if (background) {
        wake(tab);
        renderTabs();
        persist();
        return tab;
      }
      select(tab.id);
      if (!url) focusNewTabSearch();
      return tab;
    }

    function closeTab(id) {
      const index = tabs.findIndex((t) => t.id === id);
      if (index === -1) return;
      const [tab] = tabs.splice(index, 1);
      if (tab.url) {
        closedTabs.push({ url: tab.url, title: tab.title, index });
        if (closedTabs.length > CLOSED_TABS_MAX) closedTabs.shift();
      }
      sleep(tab);
      if (!tabs.length) tabs.push(makeTab());
      if (activeId === id) select(tabs[Math.min(index, tabs.length - 1)].id);
      else { renderTabs(); persist(); }
    }

    function reopenClosedTab() {
      const last = closedTabs.pop();
      if (!last) return;
      const tab = makeTab(last.url, last.title);
      tabs.splice(Math.min(last.index, tabs.length), 0, tab);
      select(tab.id);
    }

    function go(input) {
      const tab = active();
      const typed = String(input || '').trim();
      if (tab && internalPage(typed)) {
        sleep(tab);
        tab.url = typed;
        tab.title = INTERNAL_PAGES[internalPage(typed)];
        tab.loadError = null;
        patchTab(tab);
        syncToolbar();
        persist();
        return;
      }
      const url = toUrl(input);
      if (!tab || !url) return;
      tab.url = url;
      tab.title = '';
      tab.loadError = null;
      tab.favicon = '';
      if (tab.view) {
        try {
          Promise.resolve(tab.view.loadURL(url)).catch(() => { /* navigation aborted or superseded */ });
        } catch {
          // loadURL throws until the webview has fired dom-ready; setting src is always safe.
          tab.view.setAttribute('src', url);
        }
      } else {
        wake(tab);
      }
      patchTab(tab);
      syncToolbar();
      persist();
    }

    // ---- shortcuts (from inside a page via webview-bridge.js, or typed while the browser has focus)

    function runShortcut(action) {
      const tab = active();
      const index = tabs.findIndex((t) => t.id === activeId);
      const view = tab?.view;
      const safe = (fn) => { try { fn(); } catch { /* page not ready */ } };
      switch (action) {
        case 'new-tab': addTab(); break;
        case 'close-tab': if (tab) closeTab(tab.id); break;
        case 'reopen-tab': reopenClosedTab(); break;
        case 'focus-address': urlInput.focus(); urlInput.select(); break;
        case 'next-tab': if (tabs.length) select(tabs[(index + 1) % tabs.length].id); break;
        case 'previous-tab': if (tabs.length) select(tabs[(index - 1 + tabs.length) % tabs.length].id); break;
        case 'tab-last': if (tabs.length) select(tabs[tabs.length - 1].id); break;
        case 'reload': if (view) safe(() => view.reload()); else if (tab?.loadError) showError(null); break;
        case 'hard-reload': if (view) safe(() => view.reloadIgnoringCache()); break;
        case 'back': if (view) safe(() => view.goBack()); break;
        case 'forward': if (view) safe(() => view.goForward()); break;
        case 'home': if (tab) { sleep(tab); Object.assign(tab, { url: '', title: '', favicon: '', loadError: null }); patchTab(tab); syncToolbar(); persist(); } break;
        case 'find': if (view) findBar.show(); break;
        case 'find-next': if (findBar.isOpen()) findBar.step(true); else if (view) findBar.show(); break;
        case 'find-previous': if (findBar.isOpen()) findBar.step(false); break;
        case 'zoom-in': changeZoom(1); break;
        case 'zoom-out': changeZoom(-1); break;
        case 'zoom-reset': changeZoom(0); break;
        case 'bookmark': toggleBookmark(); break;
        case 'downloads': openInternal('about:downloads'); break;
        default: {
          const m = /^tab-(\d)$/.exec(action || '');
          if (m && tabs[Number(m[1]) - 1]) select(tabs[Number(m[1]) - 1].id);
        }
      }
    }

    // The same shortcuts while focus is in the browser's own UI (address bar, tab strip, new tab page).
    function keyAction(e) {
      const mac = navigator.platform.startsWith('Mac');
      const mod = mac ? e.metaKey : e.ctrlKey;
      const lower = String(e.key || '').toLowerCase();
      if (mod && !e.altKey) {
        if (lower === 't') return e.shiftKey ? 'reopen-tab' : 'new-tab';
        if (lower === 'w') return 'close-tab';
        if (lower === 'l') return 'focus-address';
        if (e.key === 'Tab' || e.key === 'PageDown' || e.key === 'PageUp') return e.shiftKey || e.key === 'PageUp' ? 'previous-tab' : 'next-tab';
        if (/^Digit[1-8]$/.test(e.code)) return `tab-${e.code.slice(5)}`;
        if (e.code === 'Digit9') return 'tab-last';
        if (lower === 'r') return e.shiftKey ? 'hard-reload' : 'reload';
        if (lower === 'f') return 'find';
        if (e.key === '=' || e.key === '+') return 'zoom-in';
        if (e.key === '-') return 'zoom-out';
        if (e.key === '0') return 'zoom-reset';
        if (lower === 'd') return 'bookmark';
        if (lower === 'j') return 'downloads';
      }
      if (e.altKey && !mod && e.key === 'ArrowLeft') return 'back';
      if (e.altKey && !mod && e.key === 'ArrowRight') return 'forward';
      if (!mod && !e.altKey && e.key === 'F5') return 'reload';
      if (!mod && !e.altKey && e.key === 'F6') return 'focus-address';
      return null;
    }
    document.addEventListener('keydown', (e) => {
      if (!root.isConnected || !root.offsetParent) return; // the Browser tab isn't the one on screen
      if (document.querySelector('.sp-card')) return;     // a site prompt has the keyboard
      const action = keyAction(e);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      runShortcut(action);
    }, true);

    // ---- menu

    function openMenu() {
      const panel = el('div', 'br-menu');
      const tab = active();
      const item = (label, iconName, hint, fn, disabled = false) => {
        const b = el('button', 'br-menu-item');
        b.type = 'button';
        b.disabled = disabled;
        b.append(icon(iconName), el('span', 'br-menu-label', label), el('span', 'br-menu-hint', hint || ''));
        b.addEventListener('click', () => { ui.closePopover(); fn(); });
        panel.appendChild(b);
      };
      const sep = () => panel.appendChild(el('div', 'br-menu-sep'));
      item('New tab', 'add', 'Ctrl+T', () => addTab());
      item('Reopen closed tab', 'undo', 'Ctrl+Shift+T', reopenClosedTab, !closedTabs.length);
      sep();
      const zoomRow = el('div', 'br-menu-zoom');
      const web = /^https?:/i.test(tab?.url || '');
      const zBtn = (iconName, label, dir) => {
        const b = el('button', 'br-icon-btn');
        b.type = 'button';
        b.title = label;
        b.disabled = !web || !tab?.view;
        b.appendChild(icon(iconName));
        b.addEventListener('click', () => { changeZoom(dir); zValue.textContent = `${Math.round((web ? zoomFor(active().url) : 1) * 100)}%`; });
        return b;
      };
      const zValue = el('span', 'br-menu-zoom-value', `${Math.round((web ? zoomFor(tab.url) : 1) * 100)}%`);
      zoomRow.append(icon('zoom_in'), el('span', 'br-menu-label', 'Zoom'), zBtn('remove', 'Zoom out (Ctrl+-)', -1), zValue, zBtn('add', 'Zoom in (Ctrl+=)', 1));
      panel.appendChild(zoomRow);
      item('Find in page', 'search', 'Ctrl+F', () => findBar.show(), !tab?.view);
      item(web && nt.shortcuts.some((s) => s.url === tab.url) ? 'Remove bookmark' : 'Bookmark this page', 'star', 'Ctrl+D', toggleBookmark, !web);
      sep();
      item('Downloads', 'download', 'Ctrl+J', () => openInternal('about:downloads'));
      item('Site settings', 'tune', '', () => openInternal('about:settings'));
      ui.showPopover(menuBtn, panel, { align: 'right' });
    }

    // ---- wiring

    addBtn.addEventListener('click', () => addTab());
    menuBtn.addEventListener('click', openMenu);
    starBtn.addEventListener('click', toggleBookmark);
    zoomBtn.addEventListener('click', () => changeZoom(0));
    backBtn.addEventListener('click', () => { try { active()?.view?.goBack(); } catch { /* ignore */ } });
    forwardBtn.addEventListener('click', () => { try { active()?.view?.goForward(); } catch { /* ignore */ } });
    reloadBtn.addEventListener('click', () => {
      const tab = active();
      if (!tab?.view) return;
      try {
        if (tab.loading) tab.view.stop(); else tab.view.reload();
      } catch { /* page not ready yet */ }
    });
    urlInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { go(urlInput.value); urlInput.blur(); }
      else if (event.key === 'Escape') { urlInput.value = active()?.url || ''; urlInput.blur(); }
    });
    urlInput.addEventListener('focus', () => urlInput.select());
    urlInput.addEventListener('blur', syncToolbar);

    // ---- restore: every tab starts asleep, only the active one loads

    store.load().then((data) => {
      const saved = Array.isArray(data?.tabs)
        ? data.tabs.filter((t) => t && typeof t.id === 'string')
        : [];
      tabs = saved.map((t) => makeTab(
        typeof t.url === 'string' ? t.url : '',
        typeof t.title === 'string' ? t.title : '',
        t.id,
      ));
      if (!tabs.length) tabs = [makeTab()];
      select(tabs.some((t) => t.id === data?.activeId) ? data.activeId : tabs[0].id);
    });

    return root;
  }

  ModAPI.registerTab({
    id: 'browser',
    label: 'Browser',
    icon: 'language',
    fullBleed: true, // a browser uses the whole content area, not the centred page column
    render(container) {
      const node = build();
      // Moving a <webview> in the DOM reloads its page, so only attach when needed.
      if (node.parentNode !== container) container.replaceChildren(node);
    },
  });
})();