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
    const backBtn = navButton('arrow_back', 'Back');
    const forwardBtn = navButton('arrow_forward', 'Forward');
    const reloadBtn = navButton('refresh', 'Reload');
    const urlInput = el('input', 'br-url');
    urlInput.type = 'text';
    urlInput.placeholder = 'Search or enter a web address';
    urlInput.spellcheck = false;
    urlInput.setAttribute('aria-label', 'Address');
    const toolbar = el('div', 'br-toolbar');
    toolbar.append(backBtn, forwardBtn, reloadBtn, urlInput);

    const empty = el('div', 'br-empty');
    const newTabPage = el('div', 'br-newtab');
    newTabPage.hidden = true;
    const stack = el('div', 'br-stack');
    stack.append(empty, newTabPage);

    root = el('div', 'br-root');
    root.append(tabBar, toolbar, stack);

    // ---- helpers

    const active = () => tabs.find((t) => t.id === activeId);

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
        loading: false, audible: false,
        lastActive: Date.now(),
      };
    }

    // ---- tab strip

    function patchTab(tab) {
      const parts = tabEls.get(tab.id);
      if (!parts) return;
      parts.title.textContent = tabLabel(tab);
      parts.audio.hidden = !tab.audible;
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
        const close = el('button', 'br-tab-close');
        close.type = 'button';
        close.tabIndex = -1;
        close.title = 'Close tab';
        close.setAttribute('aria-label', 'Close tab');
        close.appendChild(icon('close'));
        node.append(audio, title, close);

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

        tabEls.set(tab.id, { root: node, title, audio });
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

      // A blank tab shows the new tab page; a tab that failed or is still waking shows a message.
      const blank = !!tab && !tab.url && !tab.error;
      showNewTab(blank, tab?.id);
      if (!blank && (!tab || (!tab.view && !tab.waking))) {
        empty.hidden = false;
        empty.textContent = tab?.error ? tab.error : 'Loading...';
      } else {
        empty.hidden = true;
      }
    }

    // ---- new tab page

    const ntStore = createNewTabStore();
    let nt = { version: 1, shortcuts: [], hidden: [], sites: {} };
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
        };
      }
      if (!newTabPage.hidden) renderNewTab();
    });

    function applyStacking() {
      for (const t of tabs) if (t.view) t.view.classList.toggle('active', t.id === activeId);
    }

    // ---- page lifecycle

    async function wake(tab) {
      if (tab.view || tab.waking || !tab.url) return;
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
      view.addEventListener('did-start-loading', () => { tab.loading = true; if (tab.id === activeId) syncToolbar(); });
      view.addEventListener('did-stop-loading', () => { tab.loading = false; if (tab.id === activeId) syncToolbar(); });
      view.addEventListener('dom-ready', () => { if (tab.id === activeId) syncToolbar(); });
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
      persist();
    }

    function addTab(url = '') {
      const tab = makeTab(url);
      tabs.push(tab);
      select(tab.id);
      if (!url) focusNewTabSearch();
    }

    function closeTab(id) {
      const index = tabs.findIndex((t) => t.id === id);
      if (index === -1) return;
      const [tab] = tabs.splice(index, 1);
      sleep(tab);
      if (!tabs.length) tabs.push(makeTab());
      if (activeId === id) select(tabs[Math.min(index, tabs.length - 1)].id);
      else { renderTabs(); persist(); }
    }

    function go(input) {
      const tab = active();
      const url = toUrl(input);
      if (!tab || !url) return;
      tab.url = url;
      tab.title = '';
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

    // ---- wiring

    addBtn.addEventListener('click', () => addTab());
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