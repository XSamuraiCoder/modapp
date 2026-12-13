/**
 * Messaging tab: Discord, Telegram, WhatsApp, Slack and other web messengers in one place.
 *
 *  - Every service is its own <webview> with its own persistent partition
 *    (persist:msg-<id>), so logins, cookies and localStorage survive restarts and
 *    never leak from one service to another. Adding a service twice gives you a
 *    second account, because each one gets a new id and therefore a new partition.
 *  - A service loads the first time you open it. After that it stays mounted and
 *    running (hidden with visibility + z-index, never display:none), so messages
 *    keep syncing and calls keep going while you look at another service or tab.
 *  - Service icons are the sites' real favicons. They are fetched once, shrunk to 64px
 *    and cached on disk (icons.json, keyed by host), so they show instantly on the next start.
 *  - Unread badges come from the page title, which Discord, Slack, WhatsApp,
 *    Telegram and Messenger all prefix with the unread count.
 */
(function () {
  'use strict';

  const MOD_ID = 'modapp-messaging';
  const FILE = 'services.json';
  const ICON_FILE = 'icons.json';
  const LS_KEY = 'modapp:messaging';
  const PARTITION_PREFIX = 'persist:msg-';
  const SAVE_DELAY_MS = 800;
  const ICON_SIZE = 64;
  const ICON_MAX_CHARS = 150000;

  const PRESETS = [
    { key: 'discord',   name: 'Discord',   url: 'https://discord.com/app',       color: '#5865f2' },
    { key: 'telegram',  name: 'Telegram',  url: 'https://web.telegram.org/k/',   color: '#2a9fd6' },
    { key: 'whatsapp',  name: 'WhatsApp',  url: 'https://web.whatsapp.com/',     color: '#1fa855' },
    { key: 'slack',     name: 'Slack',     url: 'https://app.slack.com/client',  color: '#7c3085' },
    { key: 'messenger', name: 'Messenger', url: 'https://www.messenger.com/',    color: '#0a7cff' },
    { key: 'element',   name: 'Element (Matrix)', url: 'https://app.element.io/', color: '#0dbd8b' },
    { key: 'libera-irc', name: 'Libera IRC', url: 'https://libera.chat/', color: '#5b6ee1', kind: 'irc' },
  ];
  const DEFAULT_KEYS = ['discord', 'telegram', 'whatsapp'];
  const CUSTOM_COLOR = '#6b7280';

  // WhatsApp and some others refuse browsers that identify as Electron.
  const USER_AGENT = (navigator.userAgent || '')
    .replace(/\s?Electron\/\S+/i, '')
    .replace(/\s?modapp\/\S+/i, '');

  const randomId = () => Math.random().toString(36).slice(2, 8);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const icon = (name) => el('span', 'ms-icon', name);

  function normalizeUrl(input) {
    let text = String(input || '').trim();
    if (!text) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
    try {
      const url = new URL(text);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
      return '';
    }
  }

  // "(3) Discord", "[3] Slack" -> 3, "* Slack" or a leading bullet -> -1 (unread, no count), else 0
  function unreadFromTitle(title) {
    const text = String(title || '');
    const m = /^\s*[(\[](\d+)[)\]]/.exec(text);
    if (m) return Number(m[1]);
    return /^\s*[•*●]/.test(text) ? -1 : 0;
  }

  // ---------------------------------------------------------------- storage

  function createStore(file, lsKey) {
    // Each mod automatically uses its own ID, so no mod id is passed here.
    const fs = ModAPI.native?.fs;
    if (fs) {
      return {
        async load() {
          try {
            return (await fs.exists(file)) ? JSON.parse(await fs.readFile(file)) : null;
          } catch (err) {
            console.error(`[messaging] load of ${file} failed:`, err);
            return null;
          }
        },
        save: (data) => fs.writeFile(file, JSON.stringify(data)),
      };
    }
    return {
      async load() {
        try { return JSON.parse(localStorage.getItem(lsKey)); } catch { return null; }
      },
      async save(data) { localStorage.setItem(lsKey, JSON.stringify(data)); },
    };
  }

  // The main process checks the permission, that the mod is enabled, and that the URL is http(s).
  async function gate(svc) {
    const webview = ModAPI.native?.webview;
    // The session must be authorized too: persist:msg-<id> is declared in mod.json ("webviewPartitions"),
    // and modapp only lets a <webview> attach to a session that was authorized this way.
    if (webview?.authorize) await webview.authorize(svc.id, svc.url, { partition: PARTITION_PREFIX + svc.id });
  }

  // ------------------------------------------------------------------- icons
  //
  // host -> { data: 'data:image/...', page: true if it came from the site itself, src: url it came from }
  // Icons that could not be downloaded as bytes (CORS) still show from their remote URL, but are not cached.

  const iconCache = new Map();
  const iconRemote = new Map();
  const iconTried = new Set();
  let iconListener = () => {};
  let iconSaveTimer = null;

  function hostOf(url) {
    try { return new URL(url).hostname; } catch { return ''; }
  }

  const iconSrc = (url) => {
    const host = hostOf(url);
    return iconCache.get(host)?.data || iconRemote.get(host) || '';
  };

  async function loadIcons() {
    const data = await createStore(ICON_FILE, `${LS_KEY}:icons`).load();
    const saved = data && typeof data.icons === 'object' ? data.icons : {};
    for (const [host, entry] of Object.entries(saved)) {
      if (typeof entry?.data === 'string' && entry.data.startsWith('data:image/')) {
        iconCache.set(host, { data: entry.data, page: !!entry.page, src: String(entry.src || '') });
      }
    }
  }

  function saveIcons() {
    clearTimeout(iconSaveTimer);
    iconSaveTimer = setTimeout(() => {
      const icons = {};
      for (const [host, entry] of iconCache) icons[host] = entry;
      Promise.resolve(createStore(ICON_FILE, `${LS_KEY}:icons`).save({ version: 1, icons }))
        .catch((err) => console.error('[messaging] icon save failed:', err));
    }, SAVE_DELAY_MS);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
  }

  // Plain fetch from the app. Works when the icon's server allows it.
  async function fetchDataUrl(url) {
    try {
      const res = await fetch(url, { cache: 'force-cache' });
      if (!res.ok) return '';
      const blob = await res.blob();
      return blob.size > 500000 ? '' : await blobToDataUrl(blob);
    } catch {
      return '';
    }
  }

  // Same fetch from inside the site's own page, which can read icons on the site's own origin.
  async function guestDataUrl(view, url) {
    try {
      const out = await view.executeJavaScript(
        `fetch(${JSON.stringify(url)}).then((r) => r.ok ? r.blob() : Promise.reject())` +
        '.then((b) => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(b); }))',
      );
      return typeof out === 'string' ? out : '';
    } catch {
      return '';
    }
  }

  // Shrinks bitmap icons to ICON_SIZE so a cached icon stays a few KB. SVG is kept as is.
  function normalizeIcon(dataUrl) {
    return new Promise((resolve) => {
      if (!dataUrl.startsWith('data:image/')) return resolve('');
      if (dataUrl.startsWith('data:image/svg')) return resolve(dataUrl.length <= ICON_MAX_CHARS ? dataUrl : '');
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = ICON_SIZE;
          canvas.height = ICON_SIZE;
          const scale = Math.min(ICON_SIZE / img.naturalWidth, ICON_SIZE / img.naturalHeight);
          const w = img.naturalWidth * scale;
          const h = img.naturalHeight * scale;
          canvas.getContext('2d').drawImage(img, (ICON_SIZE - w) / 2, (ICON_SIZE - h) / 2, w, h);
          const out = canvas.toDataURL('image/png');
          resolve(out.length <= ICON_MAX_CHARS ? out : '');
        } catch {
          resolve('');
        }
      };
      img.onerror = () => resolve('');
      img.src = dataUrl;
    });
  }

  // The site's own icon, reported by its webview. Replaces any fallback icon.
  async function capturePageIcon(view, url, favicons) {
    const host = hostOf(url);
    const list = (favicons || []).filter((u) => /^(https?:|data:image\/)/i.test(u));
    const src = list[list.length - 1];
    if (!host || !src) return;
    const existing = iconCache.get(host);
    if (existing?.page && existing.src === src) return;

    const raw = src.startsWith('data:') ? src : (await fetchDataUrl(src)) || (await guestDataUrl(view, src));
    const data = raw ? await normalizeIcon(raw) : '';
    if (data) {
      iconCache.set(host, { data, page: true, src: src.startsWith('data:') ? '' : src });
      iconRemote.delete(host);
      saveIcons();
    } else if (!existing && !src.startsWith('data:')) {
      iconRemote.set(host, src);
    }
    iconListener();
  }

  // Before a service has ever been opened there is no page icon yet, so ask a favicon service once.
  async function ensureFallbackIcon(url) {
    const host = hostOf(url);
    if (!host || iconCache.has(host) || iconTried.has(host)) return;
    iconTried.add(host);
    const src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=${ICON_SIZE}`;
    const raw = await fetchDataUrl(src);
    const data = raw ? await normalizeIcon(raw) : '';
    if (data) {
      iconCache.set(host, { data, page: false, src });
      saveIcons();
    } else if (!iconRemote.has(host)) {
      iconRemote.set(host, src);
    }
    iconListener();
  }

  function paintIcon(box, img, letter, url) {
    const src = iconSrc(url);
    if (src && img.dataset.bad !== src) {
      if (img.dataset.src !== src) { img.dataset.src = src; img.src = src; }
      img.hidden = false;
      letter.hidden = true;
      box.classList.add('has-icon');
    } else {
      img.hidden = true;
      letter.hidden = false;
      box.classList.remove('has-icon');
    }
  }

  function newIconImg(box, letter) {
    const img = el('img', 'ms-svc-img');
    img.alt = '';
    img.draggable = false;
    img.hidden = true;
    img.addEventListener('error', () => {
      img.dataset.bad = img.dataset.src || '';
      img.hidden = true;
      letter.hidden = false;
      box.classList.remove('has-icon');
    });
    return img;
  }

  // ------------------------------------------------------------------- build

  const store = createStore(FILE, LS_KEY);
  let root = null;

  function build() {
    if (root) return root;

    let services = [];
    let activeId = null;
    let saveTimer = null;
    const railEls = new Map(); // id -> { root, letter, badge, live }

    // ---- DOM

    const railList = el('div', 'ms-rail-list');
    railList.setAttribute('role', 'tablist');
    railList.setAttribute('aria-orientation', 'vertical');
    railList.setAttribute('aria-label', 'Messaging services');

    const addBtn = el('button', 'ms-add');
    addBtn.type = 'button';
    addBtn.title = 'Add a service';
    addBtn.setAttribute('aria-label', 'Add a service');
    addBtn.appendChild(icon('add'));

    const rail = el('div', 'ms-rail');
    rail.append(railList, addBtn);

    const empty = el('div', 'ms-empty');
    const stack = el('div', 'ms-stack');
    stack.appendChild(empty);

    const menu = el('div', 'ms-menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');

    root = el('div', 'ms-root');
    root.append(rail, stack, menu);

    // ---- add-service panel

    const panel = el('div', 'ms-panel');
    panel.hidden = true;

    const panelHead = el('div', 'ms-panel-head');
    const panelClose = el('button', 'ms-panel-close');
    panelClose.type = 'button';
    panelClose.title = 'Close';
    panelClose.setAttribute('aria-label', 'Close');
    panelClose.appendChild(icon('close'));
    panelHead.append(el('span', '', 'Add a service'), panelClose);
    panel.appendChild(panelHead);

    const presetSwatches = [];
    const paintPresets = () => {
      for (const p of presetSwatches) paintIcon(p.swatch, p.img, p.letter, p.url);
    };

    for (const preset of PRESETS) {
      const btn = el('button', 'ms-preset');
      btn.type = 'button';
      const swatch = el('span', 'ms-swatch');
      swatch.style.setProperty('--svc-color', preset.color);
      const swLetter = el('span', '', preset.name[0]);
      const swImg = newIconImg(swatch, swLetter);
      swatch.append(swLetter, swImg);
      presetSwatches.push({ url: preset.url, swatch, letter: swLetter, img: swImg });
      btn.append(swatch, el('span', '', preset.name));
      btn.addEventListener('click', () => {
        addService({ name: preset.name, url: preset.url, color: preset.color, key: preset.key, kind: preset.kind });
        closePanel();
      });
      panel.appendChild(btn);
    }

    const custom = el('div', 'ms-custom');
    const nameInput = el('input', 'ms-input');
    nameInput.type = 'text';
    nameInput.placeholder = 'Name';
    nameInput.setAttribute('aria-label', 'Custom service name');
    const urlInput = el('input', 'ms-input');
    urlInput.type = 'text';
    urlInput.placeholder = 'Web address';
    urlInput.spellcheck = false;
    urlInput.setAttribute('aria-label', 'Custom service address');
    const formError = el('div', 'ms-error');
    formError.setAttribute('role', 'alert');
    const submit = el('button', 'ms-submit', 'Add service');
    submit.type = 'button';
    custom.append(nameInput, urlInput, formError, submit);
    panel.appendChild(custom);
    panel.appendChild(el('p', 'ms-hint', 'Add a service twice to sign in with a second account. Right-click a service to reload, reorder or remove it.'));
    stack.appendChild(panel);

    function openPanel() {
      formError.textContent = '';
      panel.hidden = false;
      for (const p of PRESETS) ensureFallbackIcon(p.url);
      paintPresets();
      panel.querySelector('.ms-preset')?.focus();
    }
    function closePanel() {
      panel.hidden = true;
      nameInput.value = '';
      urlInput.value = '';
      formError.textContent = '';
      addBtn.focus();
    }

    function submitCustom() {
      const url = normalizeUrl(urlInput.value);
      if (!url) { formError.textContent = 'Enter a valid http or https address.'; return; }
      const name = nameInput.value.trim() || new URL(url).hostname.replace(/^www\./, '');
      addService({ name, url, color: CUSTOM_COLOR, key: 'custom' });
      closePanel();
    }

    // ---- helpers

    const active = () => services.find((s) => s.id === activeId);

    function persist() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const data = {
          version: 1,
          activeId,
          services: services.map((s) => ({ id: s.id, name: s.name, url: s.url, color: s.color, kind: s.kind })),
        };
        Promise.resolve(store.save(data)).catch((err) => console.error('[messaging] save failed:', err));
      }, SAVE_DELAY_MS);
    }

    function makeService(def) {
      return {
        id: def.id, name: def.name, url: def.url, color: def.color || CUSTOM_COLOR, kind: def.kind === 'irc' ? 'irc' : 'web',
        view: null, waking: false, error: '',
        unread: 0, audible: false,
      };
    }

    function uniqueName(name) {
      if (!services.some((s) => s.name === name)) return name;
      let n = 2;
      while (services.some((s) => s.name === `${name} ${n}`)) n += 1;
      return `${name} ${n}`;
    }

    // ---- service rail

    function patchService(svc) {
      const parts = railEls.get(svc.id);
      if (!parts) return;
      const dot = svc.unread < 0;
      parts.badge.hidden = svc.unread === 0;
      parts.badge.classList.toggle('dot', dot);
      parts.badge.textContent = dot || svc.unread === 0 ? '' : (svc.unread > 99 ? '99+' : String(svc.unread));
      parts.live.hidden = !svc.audible;
      paintIcon(parts.root, parts.img, parts.letter, svc.url);
      parts.root.classList.toggle('asleep', !svc.view && !svc.waking);
      const unreadText = svc.unread > 0 ? ` (${svc.unread} unread)` : svc.unread < 0 ? ' (unread messages)' : '';
      parts.root.title = `${svc.name}${unreadText}${svc.view ? '' : '\nNot loaded yet, loads when opened'}`;
      parts.root.setAttribute('aria-label', `${svc.name}${unreadText}`);
    }

    function renderRail() {
      railEls.clear();
      const nodes = services.map((svc) => {
        const selected = svc.id === activeId;
        const node = el('button', 'ms-svc');
        node.type = 'button';
        node.setAttribute('role', 'tab');
        node.setAttribute('aria-selected', String(selected));
        node.tabIndex = selected ? 0 : -1;
        node.style.setProperty('--svc-color', svc.color);

        const letter = el('span', '', (svc.name[0] || '?').toUpperCase());
        const badge = el('span', 'ms-badge');
        badge.hidden = true;
        const live = el('span', 'ms-live');
        live.hidden = true;
        live.appendChild(icon('volume_up'));
        const img = newIconImg(node, letter);
        node.append(letter, img, badge, live);

        node.addEventListener('click', () => select(svc.id));
        node.addEventListener('auxclick', (event) => { if (event.button === 1) reloadService(svc.id); });
        node.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          showMenu(svc.id, event.clientX, event.clientY);
        });
        node.addEventListener('keydown', (event) => {
          const i = services.findIndex((s) => s.id === svc.id);
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            select(services[(i + step + services.length) % services.length].id);
            railList.querySelector('[aria-selected="true"]')?.focus();
          }
        });

        railEls.set(svc.id, { root: node, letter, img, badge, live });
        patchService(svc);
        return node;
      });
      railList.replaceChildren(...nodes);
      railList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }

    // ---- empty state + stacking

    function syncEmpty() {
      const svc = active();
      if (!svc) {
        empty.hidden = false;
        empty.textContent = 'Add a service with the + button.';
      } else if (!svc.view) {
        empty.hidden = false;
        empty.textContent = svc.error || 'Loading...';
      } else {
        empty.hidden = true;
      }
    }

    function applyStacking() {
      for (const s of services) if (s.view) s.view.classList.toggle('active', s.id === activeId);
    }

    // ---- page lifecycle

    async function wake(svc) {
      if (svc.view || svc.waking) return;
      svc.waking = true;
      svc.error = '';
      patchService(svc);
      if (svc.kind === 'irc') {
        try {
          const view = el('div', 'ms-view');
          const client = window.MessagingIrc?.create?.();
          if (!client) throw new Error('The custom IRC client could not be loaded.');
          view.appendChild(client);
          view.__dispose = client.__dispose;
          stack.insertBefore(view, panel);
          svc.view = view;
          svc.waking = false;
          applyStacking();
          patchService(svc);
          syncEmpty();
        } catch (err) {
          svc.waking = false;
          svc.error = `${svc.name} can't be opened: ${err.message || err}`;
          patchService(svc);
          syncEmpty();
        }
        return;
      }
      try {
        await gate(svc);
      } catch (err) {
        svc.waking = false;
        svc.error = `${svc.name} can't be opened: ${err.message || err}`;
        patchService(svc);
        syncEmpty();
        return;
      }
      svc.waking = false;
      if (svc.view || !services.includes(svc)) return;

      const view = document.createElement('webview');
      view.className = 'ms-view';
      view.setAttribute('partition', PARTITION_PREFIX + svc.id);
      if (USER_AGENT) view.setAttribute('useragent', USER_AGENT);
      view.setAttribute('src', svc.url);
      // No nodeintegration / allowpopups / contextisolation attributes here: Electron treats them as boolean
      // attributes, so setting them to "false" would switch them ON. Node access, preloads and popups are
      // locked down in main.js.

      view.addEventListener('page-title-updated', (e) => {
        svc.unread = unreadFromTitle(e.title);
        patchService(svc);
      });
      let ready = false;
      let pendingFavicons = null;
      view.addEventListener('dom-ready', () => {
        ready = true;
        if (pendingFavicons) { capturePageIcon(view, svc.url, pendingFavicons); pendingFavicons = null; }
      });
      view.addEventListener('page-favicon-updated', (e) => {
        if (ready) capturePageIcon(view, svc.url, e.favicons);
        else pendingFavicons = e.favicons;
      });
      view.addEventListener('media-started-playing', () => { svc.audible = true; patchService(svc); });
      view.addEventListener('media-paused', () => { svc.audible = false; patchService(svc); });

      stack.insertBefore(view, panel);
      svc.view = view;
      applyStacking();
      patchService(svc);
      syncEmpty();
    }

    function unload(svc) {
      if (!svc.view) return;
      svc.view.__dispose?.();
      svc.view.remove();
      svc.view = null;
      svc.unread = 0;
      svc.audible = false;
    }

    // ---- actions

    function select(id) {
      const svc = services.find((s) => s.id === id);
      if (!svc) return;
      activeId = id;
      wake(svc);
      applyStacking();
      renderRail();
      syncEmpty();
      persist();
    }

    function addService({ name, url, color, key, kind }) {
      const id = (key === 'custom' || services.some((s) => s.id === key))
        ? `${key}-${randomId()}`
        : key;
      const svc = makeService({ id, name: uniqueName(name), url, color, kind });
      services.push(svc);
      select(svc.id);
    }

    function removeService(id) {
      const index = services.findIndex((s) => s.id === id);
      if (index === -1) return;
      const [svc] = services.splice(index, 1);
      unload(svc);
      if (activeId === id) {
        if (services.length) select(services[Math.min(index, services.length - 1)].id);
        else { activeId = null; renderRail(); syncEmpty(); persist(); }
      } else {
        renderRail();
        persist();
      }
    }

    function moveService(id, step) {
      const i = services.findIndex((s) => s.id === id);
      const j = i + step;
      if (i === -1 || j < 0 || j >= services.length) return;
      [services[i], services[j]] = [services[j], services[i]];
      renderRail();
      persist();
    }

    function reloadService(id) {
      const svc = services.find((s) => s.id === id);
      if (!svc?.view) return;
      if (svc.kind === 'irc') { unload(svc); wake(svc); return; }
      try { svc.view.reload(); } catch { /* page not ready yet */ }
    }

    // ---- context menu

    function hideMenu() { menu.hidden = true; }

    function showMenu(id, x, y) {
      const i = services.findIndex((s) => s.id === id);
      const svc = services[i];
      if (!svc) return;
      const items = [
        { label: 'Reload', disabled: !svc.view, run: () => reloadService(id) },
        { label: 'Move up', disabled: i === 0, run: () => moveService(id, -1) },
        { label: 'Move down', disabled: i === services.length - 1, run: () => moveService(id, 1) },
        { label: 'Remove', danger: true, run: () => removeService(id) },
      ];
      menu.replaceChildren(...items.map((item) => {
        const b = el('button', item.danger ? 'ms-menu-item danger' : 'ms-menu-item', item.label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.disabled = !!item.disabled;
        b.addEventListener('click', () => { hideMenu(); item.run(); });
        return b;
      }));
      menu.hidden = false;
      const rect = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
      menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
      menu.querySelector('button:not(:disabled)')?.focus();
    }

    // ---- wiring

    addBtn.addEventListener('click', () => (panel.hidden ? openPanel() : closePanel()));
    panelClose.addEventListener('click', closePanel);
    submit.addEventListener('click', submitCustom);
    for (const input of [nameInput, urlInput]) {
      input.addEventListener('keydown', (event) => { if (event.key === 'Enter') submitCustom(); });
    }
    document.addEventListener('mousedown', (event) => { if (!menu.contains(event.target)) hideMenu(); });
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (!menu.hidden) hideMenu();
      else if (!panel.hidden) closePanel();
    });
    window.addEventListener('blur', hideMenu);

    // ---- restore: only the open service loads, the rest load when first opened

    iconListener = () => {
      for (const s of services) patchService(s);
      paintPresets();
    };

    Promise.all([store.load(), loadIcons().catch(() => {})]).then(([data]) => {
      if (Array.isArray(data?.services)) {
        services = data.services
          .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string' && normalizeUrl(s.url))
          .map((s) => {
            const legacyIrc = hostOf(s.url) === 'web.libera.chat';
            const kind = s.kind === 'irc' || legacyIrc ? 'irc' : 'web';
            return makeService({
              id: s.id,
              name: s.name,
              url: legacyIrc ? 'https://libera.chat/' : normalizeUrl(s.url),
              color: typeof s.color === 'string' ? s.color : CUSTOM_COLOR,
              kind,
            });
          });
      } else {
        services = PRESETS
          .filter((p) => DEFAULT_KEYS.includes(p.key))
          .map((p) => makeService({ id: p.key, name: p.name, url: p.url, color: p.color }));
      }
      for (const s of services) ensureFallbackIcon(s.url);
      if (services.length) select(services.some((s) => s.id === data?.activeId) ? data.activeId : services[0].id);
      else { renderRail(); syncEmpty(); }
    });

    return root;
  }

  ModAPI.registerTab({
    id: MOD_ID,
    label: 'Messaging',
    icon: 'forum',
    fullBleed: true,
    render(container) {
      const node = build();
      // Moving a <webview> in the DOM reloads its page, so only attach when needed.
      if (node.parentNode !== container) container.replaceChildren(node);
    },
  });
})();
