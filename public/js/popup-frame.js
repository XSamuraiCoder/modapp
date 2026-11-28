/**
 * Popup frames.
 *
 * When a page inside a mod webview opens a real popup (window.open with a size: login/OAuth
 * windows, payment dialogs, pop-out players), the main process does not give it its own OS
 * window. It hosts the popup as a native view inside the app window instead (see "Embedded
 * popups" in electron/main.js), so window.opener / postMessage / window.close() still work.
 *
 * This file draws the frame around that view: a title bar you can drag, reload / open-in-browser /
 * close buttons, and a resize grip. The popup page itself is NOT in the DOM; it is a native view
 * that main keeps positioned exactly over each frame's body element. Because it is native it
 * always paints above the DOM, so frames are hidden while an app overlay (e.g. Settings) is open.
 */
(function () {
  'use strict';

  const api = window.electronAPI?.popups;
  if (!api) return;

  const DEFAULT_W = 520;
  const DEFAULT_H = 640;
  const MIN_W = 280;
  const MIN_H = 200;
  const CASCADE = 28;

  const frames = new Map(); // id -> { root, body, titleEl, hostEl, url }
  let layer = null;
  const hiddenBy = new Set(); // reasons the frames step aside: 'overlay' (Settings etc.), 'prompt' (site prompts)

  const icon = (name, title) => {
    const span = window.Icon ? window.Icon(name, { size: '16px' }) : document.createElement('span');
    if (!window.Icon) span.textContent = name;
    if (title) span.title = title;
    return span;
  };

  function hostOf(url) {
    try { return new URL(url).host; } catch { return ''; }
  }

  function ensureLayer() {
    if (layer) return layer;
    layer = document.createElement('div');
    layer.className = 'popup-layer';
    document.body.appendChild(layer);
    return layer;
  }

  // ---- telling main where the native view goes ----
  const pending = new Set();
  let rafQueued = false;
  function sync(id) {
    pending.add(id);
    if (rafQueued) return;
    rafQueued = true;
    requestAnimationFrame(() => {
      rafQueued = false;
      for (const pid of pending) {
        const frame = frames.get(pid);
        if (!frame) continue;
        const r = frame.body.getBoundingClientRect();
        const visible = !hiddenBy.size && r.width > 0 && r.height > 0;
        api.setBounds(pid, { x: r.left, y: r.top, width: r.width, height: r.height, visible }).catch(() => {});
      }
      pending.clear();
    });
  }
  const syncAll = () => frames.forEach((_f, id) => sync(id));

  function clampIntoView(root) {
    const maxX = Math.max(0, window.innerWidth - 80);
    const maxY = Math.max(0, window.innerHeight - 40);
    const x = Math.min(Math.max(0, root.offsetLeft), maxX);
    const y = Math.min(Math.max(0, root.offsetTop), maxY);
    root.style.left = `${x}px`;
    root.style.top = `${y}px`;
  }

  function bringToFront(id) {
    const frame = frames.get(id);
    if (!frame) return;
    layer.appendChild(frame.root); // DOM order matches native order
    frames.forEach((f, fid) => f.root.classList.toggle('is-front', fid === id));
    api.focus(id).catch(() => {});
  }

  function makeDraggable(root, handle, id) {
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault();
      bringToFront(id);
      const startX = event.clientX - root.offsetLeft;
      const startY = event.clientY - root.offsetTop;
      handle.setPointerCapture(event.pointerId);
      const move = (e) => {
        root.style.left = `${e.clientX - startX}px`;
        root.style.top = `${e.clientY - startY}px`;
        clampIntoView(root);
        sync(id);
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  function makeResizable(root, grip, id) {
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      bringToFront(id);
      const startX = event.clientX;
      const startY = event.clientY;
      const startW = root.offsetWidth;
      const startH = root.offsetHeight;
      grip.setPointerCapture(event.pointerId);
      const move = (e) => {
        root.style.width = `${Math.max(MIN_W, startW + e.clientX - startX)}px`;
        root.style.height = `${Math.max(MIN_H, startH + e.clientY - startY)}px`;
      };
      const up = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
  }

  function open(info) {
    const id = info.id;
    if (frames.has(id)) return;
    ensureLayer();

    const root = document.createElement('div');
    root.className = 'popup-frame';
    root.setAttribute('role', 'dialog');

    const bar = document.createElement('div');
    bar.className = 'popup-bar';
    const lock = icon(String(info.url).startsWith('https:') ? 'lock' : 'public');
    lock.classList.add('popup-lock');
    const text = document.createElement('div');
    text.className = 'popup-text';
    const titleEl = document.createElement('div');
    titleEl.className = 'popup-title';
    titleEl.textContent = 'Loading…';
    const hostEl = document.createElement('div');
    hostEl.className = 'popup-host';
    hostEl.textContent = hostOf(info.url) || info.url;
    text.append(titleEl, hostEl);

    const btn = (name, label, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'popup-btn';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.appendChild(icon(name));
      b.addEventListener('click', onClick);
      return b;
    };
    const actions = document.createElement('div');
    actions.className = 'popup-actions';
    actions.append(
      btn('refresh', 'Reload', () => api.reload(id).catch(() => {})),
      btn('open_in_new', 'Open in your browser', () => {
        const url = frames.get(id)?.url;
        if (url && /^https?:/i.test(url)) window.electronAPI.openExternal(url).catch(() => {});
      }),
      btn('close', 'Close', () => api.close(id).catch(() => {})),
    );
    bar.append(lock, text, actions);

    const body = document.createElement('div');
    body.className = 'popup-body';
    const grip = document.createElement('div');
    grip.className = 'popup-grip';
    grip.title = 'Resize';

    root.append(bar, body, grip);

    // Size: what the page asked for (body size), clamped to the window. Cascade multiple popups.
    const barH = 44;
    const gripH = 10;
    const w = Math.min(Math.max(MIN_W, info.width || DEFAULT_W), window.innerWidth - 32);
    const h = Math.min(Math.max(MIN_H, (info.height || DEFAULT_H) + barH + gripH), window.innerHeight - 32);
    const offset = (frames.size % 6) * CASCADE;
    root.style.width = `${w}px`;
    root.style.height = `${h}px`;
    root.style.left = `${Math.max(0, (window.innerWidth - w) / 2 + offset)}px`;
    root.style.top = `${Math.max(0, (window.innerHeight - h) / 2 + offset)}px`;

    layer.appendChild(root);
    layer.classList.add('has-popups');
    const frame = { root, body, titleEl, hostEl, lock, url: info.url, observer: null };
    frames.set(id, frame);

    makeDraggable(root, bar, id);
    makeResizable(root, grip, id);
    root.addEventListener('pointerdown', () => { if (!root.classList.contains('is-front')) bringToFront(id); });

    frame.observer = new ResizeObserver(() => sync(id));
    frame.observer.observe(body);
    bringToFront(id);
    sync(id);
  }

  function update(info) {
    const frame = frames.get(info.id);
    if (!frame) return;
    if (info.url) {
      frame.url = info.url;
      frame.hostEl.textContent = hostOf(info.url) || info.url;
      frame.lock.textContent = info.url.startsWith('https:') ? 'lock' : 'public';
    }
    if (info.title) frame.titleEl.textContent = info.title;
  }

  function close({ id }) {
    const frame = frames.get(id);
    if (!frame) return;
    frame.observer?.disconnect();
    frame.root.remove();
    frames.delete(id);
    if (!frames.size) layer?.classList.remove('has-popups');
    const last = [...frames.keys()].pop();
    if (last !== undefined) bringToFront(last);
  }

  api.onOpened(open);
  api.onUpdated(update);
  api.onClosed(close);

  window.addEventListener('resize', () => {
    frames.forEach((f) => clampIntoView(f.root));
    syncAll();
  });
  // Native views paint above the DOM, so get out of the way of app overlays (Settings etc.) and of site
  // permission prompts / device pickers (site-prompts.js), and come back once nothing needs the space.
  function stepAside(reason, hide) {
    if (hide) hiddenBy.add(reason); else hiddenBy.delete(reason);
    layer?.classList.toggle('is-hidden', hiddenBy.size > 0);
    syncAll();
  }
  document.addEventListener('mods:overlay-opened', () => stepAside('overlay', true));
  document.addEventListener('mods:overlay-closed', () => stepAside('overlay', false));
  document.addEventListener('site-prompt:visible', () => stepAside('prompt', true));
  document.addEventListener('site-prompt:hidden', () => stepAside('prompt', false));
})();
