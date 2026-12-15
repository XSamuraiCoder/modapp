/**
 * Core: Developer settings section.
 *
 * Auto-refresh mods: while on, a mod is reloaded as soon as one of its files changes on disk (the main process
 * watches the mods folder; bootstrap.js applies the change with ModAPI.refreshMods). Other mods keep running.
 *
 * Smart refresh (Ctrl+R / F5 when running from source or with auto-refresh on, or "Refresh now"): reloads only what changed on disk.
 * Changed mods are reloaded, CSS-only changes are swapped in place, and a change to Core, which can't be
 * unloaded, reloads the window and returns to the same tab. Ctrl+Shift+R always reloads the window.
 */
(function () {
  'use strict';

  const KEY = 'devAutoRefreshMods';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function field(label, description, control) {
    const wrap = el('div', 'settings-field-wrap');
    const row = el('div', 'settings-field');
    const text = el('div', 'settings-field-text');
    text.append(el('div', 'settings-field-label', label), el('div', 'settings-field-desc', description));
    row.append(text, control);
    wrap.appendChild(row);
    return wrap;
  }

  const time = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  // ---- smart refresh ----
  const TAB_KEY = 'modapp:refresh-tab'; // read by script.js after a full reload
  const stampsOf = (mods) => new Map(mods.map((mod) => [mod.id, { stamp: mod.stamp, styleStamp: mod.styleStamp }]));
  let seen = null; // what each mod's files looked like when it was last loaded
  let devMode = false;
  let fromSource = false;

  async function snapshot() {
    const mods = await window.appAPI.listMods();
    seen = stampsOf(mods);
    // The shortcut is for developers: running from source, or auto-refresh turned on in the installed app.
    fromSource = mods.some((mod) => mod.dev);
    devMode = fromSource || (await ModAPI.native.settings.read())[KEY] === true;
  }
  snapshot().catch((error) => console.warn('[dev] could not read the mod list:', error));

  function reloadAll() {
    const tab = document.querySelector('.tab.active')?.dataset.id;
    if (tab) sessionStorage.setItem(TAB_KEY, tab);
    window.location.reload();
  }

  async function smartRefresh() {
    const mods = await window.appAPI.listMods();
    const before = seen || stampsOf(mods);
    const core = mods.find((mod) => mod.id === 'core');
    if (core && before.get('core')?.stamp !== core.stamp) { reloadAll(); return 'Reloading…'; }

    const result = await ModAPI.refreshMods(); // reloads mods whose code changed, adds and removes the rest
    const restyled = mods.filter((mod) => mod.enabled && !result.loaded.includes(mod.id)
      && before.has(mod.id) && before.get(mod.id).styleStamp !== mod.styleStamp);
    for (const mod of restyled) {
      for (const link of document.querySelectorAll(`link[data-mod-id="${CSS.escape(mod.id)}"]`)) {
        const url = new URL(link.href);
        url.searchParams.set('v', Date.now());
        link.href = url.href;
      }
    }
    seen = stampsOf(mods);

    const reloaded = result.loaded.filter((id) => result.unloaded.includes(id));
    const added = result.loaded.filter((id) => !result.unloaded.includes(id));
    const removed = result.unloaded.filter((id) => !result.loaded.includes(id));
    return [
      reloaded.length && `reloaded ${reloaded.join(', ')}`,
      added.length && `loaded ${added.join(', ')}`,
      removed.length && `removed ${removed.join(', ')}`,
      restyled.length && `restyled ${restyled.map((mod) => mod.id).join(', ')}`,
    ].filter(Boolean).join('; ') || 'nothing changed';
  }

  let toastTimer = null;
  function toast(text) {
    const node = document.querySelector('.dev-toast') || document.body.appendChild(el('div', 'dev-toast'));
    node.setAttribute('role', 'status');
    node.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.remove(), 3000);
  }

  // On window, so a mod that uses these keys itself (and calls preventDefault) gets them first.
  window.addEventListener('keydown', (event) => {
    const key = event.key.toLowerCase();
    const refresh = key === 'f5' || (key === 'r' && (event.ctrlKey || event.metaKey) && !event.altKey);
    if (!devMode || !refresh || event.defaultPrevented || event.repeat) return;
    event.preventDefault();
    if (event.shiftKey) { reloadAll(); return; }
    smartRefresh().then((text) => toast(`Refresh: ${text}`), (error) => toast(`Refresh failed: ${error.message || error}`));
  });

  // Auto-refresh can't unload Core, so a change to it reloads the window.
  window.electronAPI?.onModFilesChanged?.(({ ids }) => { if (ids.includes('core')) reloadAll(); });

  function describe(detail) {
    const parts = [];
    if (detail.unloaded?.length) parts.push(`reloaded or removed ${detail.unloaded.join(', ')}`);
    if (detail.loaded?.length) parts.push(`loaded ${detail.loaded.join(', ')}`);
    return parts.length ? `${time()}: ${parts.join('; ')}` : `${time()}: nothing to change`;
  }

  ModAPI.registerSettingsSection({
    id: 'developer',
    label: 'Developer',
    icon: 'code',
    async render(container) {
      let settings = {};
      try { settings = await ModAPI.native.settings.read(); } catch { /* shown as off */ }
      let enabled = settings[KEY] === true;

      container.append(el('div', 'settings-section-title', 'Developer'));

      const toggle = el('button', 'toggle');
      toggle.type = 'button';
      const paint = () => {
        toggle.textContent = enabled ? 'On' : 'Off';
        toggle.classList.toggle('on', enabled);
        toggle.setAttribute('aria-pressed', String(enabled));
      };
      paint();

      const status = el('div', 'settings-field-desc', '');
      status.style.padding = '8px 0';

      toggle.addEventListener('click', async () => {
        toggle.disabled = true;
        try {
          await ModAPI.native.settings.write({ [KEY]: !enabled });
          enabled = !enabled;
          devMode = enabled || fromSource;
          paint();
          status.textContent = enabled ? 'Watching the mods folder.' : '';
        } catch (error) {
          status.textContent = `Could not save: ${error.message || error}`;
        } finally {
          toggle.disabled = false;
        }
      });

      const refresh = el('button', 'theme-reset-btn', 'Refresh now');
      refresh.type = 'button';
      refresh.style.marginTop = '0';
      refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        try { status.textContent = `${time()}: ${await smartRefresh()}`; }
        catch (error) { status.textContent = `Refresh failed: ${error.message || error}`; }
        finally { refresh.disabled = false; }
      });

      container.append(
        field('Auto-refresh mods', 'Reload a mod as soon as one of its files changes. Other mods keep running. A change to the Core mod reloads the window.', toggle),
        field('Refresh mods now', 'Reload only what changed. With auto-refresh on, or running from source, Ctrl+R or F5 does the same and Ctrl+Shift+R reloads everything.', refresh),
        status,
      );

      // Report automatic refreshes while this panel is open.
      const onRefreshed = (event) => {
        if (!container.isConnected) { document.removeEventListener('mods:refreshed', onRefreshed); return; }
        status.textContent = describe(event.detail || {});
      };
      document.addEventListener('mods:refreshed', onRefreshed);
    },
  });
})();