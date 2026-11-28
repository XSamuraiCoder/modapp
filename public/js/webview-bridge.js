/**
 * Web view bridge: hands requests from the main process to the <webview> element they belong to, as DOM
 * events the owning mod can handle (electron/guest-browsing.js sends them).
 *
 *   "modapp-open-url"  (cancelable) detail: { url, disposition: 'foreground-tab' | 'background-tab' }
 *       A link asked for a new tab. Call event.preventDefault() if you open it yourself (e.g. in a new tab);
 *       otherwise the page loads it in place.
 *   "modapp-shortcut"  detail: { action }  (only for web views with the data-browser-shortcuts attribute)
 *       A browser shortcut pressed inside the page: new-tab, close-tab, reopen-tab, focus-address, next-tab,
 *       previous-tab, tab-1..tab-8, tab-last, reload, hard-reload, back, forward, home, find, find-next,
 *       find-previous, zoom-in, zoom-out, zoom-reset, bookmark, downloads.
 *
 * Any mod can use these; nothing here is specific to one mod.
 */
(function () {
  'use strict';

  const api = window.electronAPI?.webviews;
  if (!api) return;

  function findWebview(webContentsId) {
    for (const el of document.querySelectorAll('webview')) {
      try { if (el.getWebContentsId() === webContentsId) return el; } catch { /* not attached yet */ }
    }
    return null;
  }

  api.onOpenRequest(({ webContentsId, url, disposition }) => {
    const el = findWebview(webContentsId);
    if (!el) return;
    const event = new CustomEvent('modapp-open-url', { cancelable: true, bubbles: true, detail: { url, disposition } });
    el.dispatchEvent(event);
    if (!event.defaultPrevented) {
      try { Promise.resolve(el.loadURL(url)).catch(() => {}); } catch { el.setAttribute('src', url); }
    }
  });

  api.onShortcut(({ webContentsId, action }) => {
    findWebview(webContentsId)?.dispatchEvent(new CustomEvent('modapp-shortcut', { bubbles: true, detail: { action } }));
  });

  // Web views that want browser shortcuts mark themselves with data-browser-shortcuts; tell main once each
  // one is attached (its web contents id exists only then), and again after it re-attaches.
  const registered = new WeakSet();
  function register(el) {
    if (!el.hasAttribute('data-browser-shortcuts') || registered.has(el)) return;
    registered.add(el);
    const send = () => {
      try { api.setBrowserShortcuts(el.getWebContentsId(), true).catch(() => {}); } catch { /* not attached yet */ }
    };
    el.addEventListener('did-attach', send);
    el.addEventListener('dom-ready', send);
    send();
  }
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'WEBVIEW') register(node);
        else node.querySelectorAll?.('webview').forEach(register);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.querySelectorAll('webview').forEach(register);
})();
