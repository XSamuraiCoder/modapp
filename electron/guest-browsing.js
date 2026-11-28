// Browser behaviour for web views that the app page (and the mod that owns the web view) can act on:
//
//   - Open requests: a link with target=_blank, Ctrl/middle-click, window.open without a size, or "Open
//     link in new tab" in the right-click menu. Main can't create a tab (tabs belong to a mod), so the
//     request goes to the app page, which fires a cancelable "modapp-open-url" event on the <webview>
//     element. A mod that handles it (the Browser opens a new tab) calls preventDefault(); otherwise the
//     page loads the URL in place, as before. See public/js/webview-bridge.js.
//   - Shortcuts: keys pressed inside a page never reach the app page, so browser shortcuts (Ctrl+T, Ctrl+W,
//     Ctrl+L, Ctrl+F, ...) are caught here and sent as a "modapp-shortcut" event on the <webview>. Only for
//     web views whose mod opted in (data-browser-shortcuts on the element), so other mods' web views keep
//     every key for the page.
'use strict';

// keyDown input -> action name, or null. "mod" is Ctrl (Cmd on macOS).
function shortcutFor(input) {
  const mac = process.platform === 'darwin';
  const mod = mac ? input.meta : input.control;
  const key = String(input.key || '');
  const lower = key.toLowerCase();
  const code = String(input.code || '');
  if (mod && !input.alt) {
    if (lower === 't') return input.shift ? 'reopen-tab' : 'new-tab';
    if (lower === 'w' || key === 'F4') return 'close-tab';
    if (lower === 'l') return 'focus-address';
    if (key === 'Tab') return input.shift ? 'previous-tab' : 'next-tab';
    if (key === 'PageDown') return 'next-tab';
    if (key === 'PageUp') return 'previous-tab';
    if (/^Digit[1-8]$/.test(code)) return `tab-${code.slice(5)}`;
    if (code === 'Digit9') return 'tab-last';
    if (lower === 'r') return input.shift ? 'hard-reload' : 'reload';
    if (lower === 'f') return 'find';
    if (lower === 'g') return input.shift ? 'find-previous' : 'find-next';
    if (key === '=' || key === '+' || code === 'NumpadAdd') return 'zoom-in';
    if (key === '-' || key === '_' || code === 'NumpadSubtract') return 'zoom-out';
    if (key === '0' || code === 'Numpad0') return 'zoom-reset';
    if (lower === 'd') return 'bookmark';
    if (lower === 'j') return 'downloads';
    if (lower === '[' && mac) return 'back';
    if (lower === ']' && mac) return 'forward';
    return null;
  }
  if (input.alt && !mod && !input.shift) {
    if (key === 'ArrowLeft') return 'back';
    if (key === 'ArrowRight') return 'forward';
    if (lower === 'd') return 'focus-address';
    if (key === 'Home') return 'home';
  }
  if (!mod && !input.alt) {
    if (key === 'F5') return input.shift ? 'hard-reload' : 'reload';
    if (key === 'F6') return 'focus-address';
    if (key === 'F3') return input.shift ? 'find-previous' : 'find-next';
    if (key === 'BrowserBack') return 'back';
    if (key === 'BrowserForward') return 'forward';
    if (key === 'BrowserRefresh') return 'reload';
  }
  if (input.control && key === 'F5') return 'hard-reload';
  return null;
}

function createGuestBrowsing({ getMainWindow, ipcMain }) {
  const shortcutOptIn = new Set(); // webContents ids of web views whose mod handles browser shortcuts
  const send = (channel, payload) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  const fromAppWindow = (event) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents) throw new Error('only the app window can do this');
  };

  ipcMain.handle('webview:browserShortcuts', (event, { webContentsId, enabled }) => {
    fromAppWindow(event);
    if (!Number.isInteger(webContentsId)) return false;
    if (enabled) shortcutOptIn.add(webContentsId); else shortcutOptIn.delete(webContentsId);
    return true;
  });

  // disposition: 'foreground-tab' | 'background-tab' | 'new-window' (no size) | 'current'
  function requestOpen(contents, url, disposition = 'foreground-tab') {
    if (!/^https?:/i.test(String(url || ''))) return;
    if (contents.getType() === 'webview' && getMainWindow() && !getMainWindow().isDestroyed()) {
      send('webview:open-request', { webContentsId: contents.id, url, disposition });
      return;
    }
    contents.loadURL(url).catch(() => { /* aborted */ });
  }

  function attach(contents) {
    if (contents.getType() !== 'webview') return;
    const id = contents.id;
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !shortcutOptIn.has(id)) return;
      const action = shortcutFor(input);
      if (!action) return;
      event.preventDefault();
      send('webview:shortcut', { webContentsId: id, action });
    });
    contents.once('destroyed', () => shortcutOptIn.delete(id));
  }

  return { attach, requestOpen };
}

module.exports = { createGuestBrowsing, shortcutFor };
