/**
 * Browser panels: site info (the lock in the address bar), the site settings page (about:settings), the
 * downloads button + page (about:downloads) and the find bar. script.js builds the browser and wires these
 * in; they talk to the app through ModAPI.native.sitePermissions / .downloads (permissions "site.permissions"
 * and "downloads" in mod.json).
 */
(function () {
  'use strict';

  const native = () => window.ModAPI.native;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const icon = (name, extra = '') => el('span', `br-icon${extra ? ` ${extra}` : ''}`, name);
  function button(label, className, onClick, iconName) {
    const b = el('button', className || 'br-pill');
    b.type = 'button';
    if (iconName) b.appendChild(icon(iconName));
    if (label) b.appendChild(el('span', '', label));
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }
  const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };
  const originOf = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : ''; } catch { return ''; } };
  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  }
  function timeAgo(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  }

  // ---- popovers (one at a time, anchored under a toolbar button) ----
  let openPopover = null;
  function closePopover() {
    if (!openPopover) return;
    const { node, onClose, cleanup } = openPopover;
    openPopover = null;
    cleanup();
    node.remove();
    onClose?.();
  }
  function showPopover(anchor, node, { onClose, align = 'left' } = {}) {
    closePopover();
    const root = anchor.closest('.br-root') || document.body;
    node.classList.add('br-popover');
    root.appendChild(node);
    const a = anchor.getBoundingClientRect();
    const r = root.getBoundingClientRect();
    const width = node.offsetWidth;
    let left = align === 'right' ? a.right - r.left - width : a.left - r.left;
    left = Math.max(8, Math.min(left, r.width - width - 8));
    node.style.left = `${left}px`;
    node.style.top = `${a.bottom - r.top + 6}px`;
    const outside = (event) => { if (!node.contains(event.target) && !anchor.contains(event.target)) closePopover(); };
    const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); closePopover(); anchor.focus(); } };
    document.addEventListener('pointerdown', outside, true);
    node.addEventListener('keydown', key);
    openPopover = { node, onClose, cleanup: () => document.removeEventListener('pointerdown', outside, true) };
    requestAnimationFrame(() => node.querySelector('button, select, input')?.focus());
  }
  const popoverOpenFor = (node) => openPopover?.node === node;

  // ---- permission rows, shared by the site info popover and the settings page ----
  const STATE_LABELS = { ask: 'Ask', allow: 'Allow', block: 'Block' };
  // Shown even when unchanged, like Chrome's site info: the ones people look for most.
  const COMMON_PERMISSIONS = new Set(['camera', 'microphone', 'geolocation', 'notifications', 'sound', 'popups']);
  function permissionRow(site, p, onChange) {
    const row = el('label', 'br-perm-row');
    const select = el('select', 'br-perm-select');
    const options = p.options || ['ask', 'allow', 'block'];
    const fallback = p.default || 'ask';
    for (const value of options) {
      const option = el('option', '', `${STATE_LABELS[value]}${value === fallback ? ' (default)' : ''}`);
      option.value = value;
      select.appendChild(option);
    }
    select.value = p.state;
    select.dataset.state = p.state;
    select.addEventListener('change', async () => {
      select.dataset.state = select.value;
      try { await native().sitePermissions.set(site.origin, p.id, select.value); onChange?.(); } catch (e) { console.error('[browser] permission change failed', e); }
    });
    row.append(icon(p.icon), el('span', 'br-perm-label', p.label), select);
    return row;
  }

  function permissionRows(site, { onChange, onlySet = false }) {
    const list = el('div', 'br-perm-list');
    const changed = (p) => p.state !== (p.default || 'ask');
    const shown = site.permissions.filter((p) => changed(p) || (!onlySet && COMMON_PERMISSIONS.has(p.id)));
    for (const p of shown) list.appendChild(permissionRow(site, p, onChange));
    // Everything else Chrome lets you set per site, folded away.
    const rest = site.permissions.filter((p) => !shown.includes(p));
    if (rest.length && !onlySet) {
      const more = el('details', 'br-perm-more');
      more.appendChild(el('summary', 'br-perm-more-summary', `All permissions (${rest.length} more)`));
      for (const p of rest) more.appendChild(permissionRow(site, p, onChange));
      list.appendChild(more);
    }
    for (const d of site.devices) {
      const row = el('div', 'br-perm-row');
      const remove = button('', 'br-icon-btn', async () => {
        try { await native().sitePermissions.revokeDevice(site.origin, d.index); onChange?.(); } catch (e) { console.error('[browser] revoke failed', e); }
      }, 'close');
      remove.title = 'Remove access to this device';
      row.append(icon({ usb: 'usb', serial: 'cable', hid: 'keyboard', bluetooth: 'bluetooth' }[d.type] || 'devices'), el('span', 'br-perm-label', `${d.name} (${d.type.toUpperCase()})`), remove);
      list.appendChild(row);
    }
    if (!list.children.length) list.appendChild(el('div', 'br-muted br-small', 'This site hasn\'t asked for anything special.'));
    return list;
  }

  // ---- site info: the lock in the address bar ----
  // deps: { getTab() -> { url }, partition, reload(), openSettings() }
  function createSiteInfo(deps) {
    const btn = button('', 'br-site-btn', () => (popoverOpenFor(panel) ? closePopover() : open()));
    btn.title = 'View site information';
    btn.setAttribute('aria-label', 'View site information');
    const panel = el('div', 'br-site-panel');
    let changed = false;

    function update() {
      const url = deps.getTab()?.url || '';
      btn.replaceChildren();
      btn.classList.remove('secure', 'insecure', 'internal');
      if (/^https:/i.test(url)) { btn.appendChild(icon('lock')); btn.classList.add('secure'); }
      else if (/^http:/i.test(url)) { btn.append(icon('warning'), el('span', 'br-site-label', 'Not secure')); btn.classList.add('insecure'); }
      else if (/^about:/i.test(url)) { btn.appendChild(icon('settings')); btn.classList.add('internal'); }
      else btn.appendChild(icon('search'));
      btn.disabled = !originOf(url);
    }

    async function render() {
      const url = deps.getTab()?.url || '';
      const origin = originOf(url);
      panel.replaceChildren();
      if (!origin) return;
      const head = el('div', 'br-site-head');
      head.append(el('div', 'br-site-host', hostOf(url)));
      const secure = /^https:/i.test(url);
      const status = el('div', `br-site-status ${secure ? 'secure' : 'insecure'}`);
      status.append(icon(secure ? 'lock' : 'warning'), el('span', '', secure ? 'Connection is secure' : 'Connection is not secure: don\'t enter passwords or card details here.'));
      head.appendChild(status);
      panel.appendChild(head);

      let site;
      try { site = await native().sitePermissions.getSite(origin); } catch (e) {
        panel.appendChild(el('div', 'br-muted br-small', `Site settings unavailable: ${e.message}`));
        return;
      }
      panel.appendChild(el('div', 'br-section-title', 'Permissions'));
      panel.appendChild(permissionRows(site, { onChange: () => { changed = true; render(); } }));
      if (changed) {
        const note = el('div', 'br-reload-note');
        note.append(el('span', '', 'Reload this page to apply the new settings.'), button('Reload', 'br-pill br-pill-primary', () => { changed = false; closePopover(); deps.reload(); }));
        panel.appendChild(note);
      }
      const actions = el('div', 'br-site-actions');
      actions.append(
        button('Reset permissions', 'br-pill', async () => { await native().sitePermissions.resetSite(origin); changed = true; render(); }, 'restart_alt'),
        button('Clear cookies and site data', 'br-pill', async (event) => {
          const b = event.currentTarget;
          if (!window.confirm(`Clear cookies and site data for ${hostOf(url)}? You'll be signed out of this site.`)) return;
          b.disabled = true;
          try { await native().sitePermissions.clearData(origin, deps.partition); changed = true; render(); } catch (e) { b.disabled = false; window.alert(`Couldn't clear site data: ${e.message}`); }
        }, 'delete_sweep'),
        button('Site settings', 'br-pill', () => { closePopover(); deps.openSettings(origin); }, 'tune'),
      );
      panel.appendChild(actions);
    }

    function open() {
      if (btn.disabled) return;
      changed = false;
      panel.replaceChildren(el('div', 'br-muted br-small', 'Loading…'));
      showPopover(btn, panel);
      render();
    }

    update();
    return { button: btn, update, open };
  }

  // ---- about:settings: every site with saved choices ----
  async function renderSiteSettings(container, { focusOrigin } = {}) {
    container.replaceChildren();
    const page = el('div', 'br-page');
    const title = el('h1', 'br-page-title');
    title.append(icon('tune'), el('span', '', 'Site settings'));
    page.append(title, el('p', 'br-muted', 'What each site may use. A site you haven\'t decided on asks the first time it needs something.'));
    container.appendChild(page);
    let sites;
    try { sites = await native().sitePermissions.listSites(); } catch (e) {
      page.appendChild(el('p', 'br-error', `Site settings unavailable: ${e.message}`));
      return;
    }
    if (focusOrigin && !sites.some((s) => s.origin === focusOrigin)) sites.unshift({ origin: focusOrigin, allowed: [], blocked: [], devices: 0 });
    if (!sites.length) { page.appendChild(el('p', 'br-muted', 'No sites have saved permissions yet.')); return; }
    const list = el('div', 'br-site-list');
    for (const s of sites) {
      const item = el('details', 'br-site-item');
      if (s.origin === focusOrigin) item.open = true;
      const summary = el('summary', 'br-site-summary');
      const text = el('span', 'br-site-summary-text');
      const bits = [
        s.allowed.length ? `Allowed: ${s.allowed.join(', ')}` : '',
        s.blocked.length ? `Blocked: ${s.blocked.join(', ')}` : '',
        s.devices ? `${s.devices} device${s.devices === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' · ') || 'Nothing saved';
      text.append(el('span', 'br-site-summary-host', hostOf(s.origin)), el('span', 'br-muted br-small', bits));
      summary.append(icon('public'), text, icon('expand_more', 'br-chevron'));
      item.appendChild(summary);
      const body = el('div', 'br-site-body');
      const fill = async () => {
        const site = await native().sitePermissions.getSite(s.origin);
        body.replaceChildren(permissionRows(site, { onChange: fill }));
        const reset = button('Reset this site', 'br-pill', async () => { await native().sitePermissions.resetSite(s.origin); renderSiteSettings(container, { focusOrigin }); }, 'restart_alt');
        body.appendChild(el('div', 'br-site-actions')).appendChild(reset);
      };
      item.addEventListener('toggle', () => { if (item.open && !body.childElementCount) fill(); });
      if (item.open) fill();
      item.appendChild(body);
      list.appendChild(item);
    }
    page.appendChild(list);
  }

  // ---- downloads ----
  function downloadState(d) {
    if (d.state === 'progressing') {
      if (d.paused) return `Paused · ${formatBytes(d.received)}${d.total ? ` of ${formatBytes(d.total)}` : ''}`;
      return d.total ? `${formatBytes(d.received)} of ${formatBytes(d.total)}` : `${formatBytes(d.received)}`;
    }
    if (d.state === 'completed') return d.exists === false ? 'Deleted' : `${formatBytes(d.total || d.received)} · ${timeAgo(d.endTime || d.startTime)}`;
    if (d.state === 'cancelled') return 'Cancelled';
    return 'Failed';
  }

  function downloadRow(d, refresh) {
    const row = el('div', `br-dl-row br-dl-${d.state}`);
    const fileIcon = icon(d.state === 'completed' ? 'draft' : d.state === 'progressing' ? 'downloading' : 'error');
    const text = el('div', 'br-dl-text');
    const name = el('button', 'br-dl-name', d.filename);
    name.type = 'button';
    name.title = d.state === 'completed' ? `Open ${d.filename}` : d.filename;
    name.disabled = d.state !== 'completed' || d.exists === false;
    name.addEventListener('click', () => native().downloads.open(d.id).catch((e) => window.alert(e.message)));
    text.append(name, el('span', 'br-muted br-small', `${downloadState(d)}${d.url ? ` · ${hostOf(d.url)}` : ''}`));
    if (d.state === 'progressing') {
      const bar = el('div', 'br-dl-bar');
      const fill = el('div', '');
      fill.style.width = d.total ? `${Math.min(100, (d.received / d.total) * 100)}%` : '30%';
      if (!d.total) bar.classList.add('indeterminate');
      bar.appendChild(fill);
      text.appendChild(bar);
    }
    const actions = el('div', 'br-dl-actions');
    const act = (label, iconName, fn) => {
      const b = button('', 'br-icon-btn', async () => { try { await fn(); } catch (e) { window.alert(e.message); } refresh?.(); }, iconName);
      b.title = label;
      b.setAttribute('aria-label', label);
      actions.appendChild(b);
    };
    if (d.state === 'progressing') {
      if (d.paused) act('Resume', 'play_arrow', () => native().downloads.resume(d.id));
      else act('Pause', 'pause', () => native().downloads.pause(d.id));
      act('Cancel', 'close', () => native().downloads.cancel(d.id));
    } else {
      if (d.state === 'completed' && d.exists !== false) act('Show in folder', 'folder_open', () => native().downloads.show(d.id));
      act('Remove from list', 'close', () => native().downloads.remove(d.id));
    }
    row.append(fileIcon, text, actions);
    return row;
  }

  // The toolbar button: shows when there are downloads, with a ring while something is downloading.
  // deps: { openAll() }
  function createDownloadsButton(deps) {
    const btn = button('', 'br-btn br-dl-btn', () => (popoverOpenFor(panel) ? closePopover() : open()), 'download');
    btn.title = 'Downloads';
    btn.setAttribute('aria-label', 'Downloads');
    const ring = el('span', 'br-dl-ring');
    btn.appendChild(ring);
    const panel = el('div', 'br-dl-panel');
    let items = [];
    let knownIds = new Set();
    let first = true;

    async function refresh() {
      try { items = await native().downloads.list(); } catch { items = []; }
      const active = items.filter((d) => d.state === 'progressing');
      btn.hidden = !items.length;
      btn.classList.toggle('active', active.length > 0);
      const total = active.reduce((s, d) => s + (d.total || 0), 0);
      const received = active.reduce((s, d) => s + (d.received || 0), 0);
      ring.style.setProperty('--progress', total ? `${Math.round((received / total) * 100)}%` : '0%');
      // A new download: show the panel, like a browser's download bubble.
      const fresh = items.some((d) => !knownIds.has(d.id) && d.state === 'progressing');
      knownIds = new Set(items.map((d) => d.id));
      if (fresh && !first && btn.isConnected && btn.offsetParent) open();
      first = false;
      if (popoverOpenFor(panel)) render();
    }

    function render() {
      panel.replaceChildren();
      const head = el('div', 'br-dl-head');
      head.append(el('span', 'br-section-title', 'Recent downloads'));
      panel.appendChild(head);
      const list = el('div', 'br-dl-list');
      for (const d of items.slice(0, 6)) list.appendChild(downloadRow(d, refresh));
      if (!items.length) list.appendChild(el('div', 'br-muted br-small', 'No downloads yet.'));
      panel.appendChild(list);
      panel.appendChild(button('Show all downloads', 'br-pill br-dl-all', () => { closePopover(); deps.openAll(); }, 'open_in_full'));
    }

    function open() {
      render();
      showPopover(btn, panel, { align: 'right' });
    }

    native().downloads.onChange(refresh);
    refresh();
    return { button: btn, open, refresh };
  }

  // about:downloads
  async function renderDownloadsPage(container) {
    const draw = async () => {
      let items = [];
      try { items = await native().downloads.list(); } catch (e) {
        container.replaceChildren(el('p', 'br-error', `Downloads unavailable: ${e.message}`));
        return;
      }
      const page = el('div', 'br-page');
      const title = el('h1', 'br-page-title');
      title.append(icon('download'), el('span', '', 'Downloads'));
      const clear = button('Clear all', 'br-pill', async () => { await native().downloads.clear(); }, 'delete_sweep');
      clear.disabled = !items.some((d) => d.state !== 'progressing');
      const head = el('div', 'br-page-head');
      head.append(title, clear);
      page.appendChild(head);
      page.appendChild(el('p', 'br-muted', 'Files are saved to your Downloads folder.'));
      const list = el('div', 'br-dl-list br-dl-page');
      for (const d of items) list.appendChild(downloadRow(d, null));
      if (!items.length) list.appendChild(el('p', 'br-muted', 'Files you download will show up here.'));
      page.appendChild(list);
      container.replaceChildren(page);
    };
    if (!container.__downloadsListener) {
      container.__downloadsListener = native().downloads.onChange(() => { if (container.isConnected && !container.hidden) draw(); });
    }
    await draw();
  }

  // ---- find in page ----
  // deps: { getView() -> <webview> | null, onClose() }
  function createFindBar(deps) {
    const bar = el('div', 'br-find');
    bar.hidden = true;
    const input = el('input', 'br-find-input');
    input.type = 'text';
    input.placeholder = 'Find in page';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Find in page');
    const count = el('span', 'br-find-count');
    const prev = button('', 'br-icon-btn', () => step(false), 'keyboard_arrow_up');
    prev.title = 'Previous match (Shift+Enter)';
    const next = button('', 'br-icon-btn', () => step(true), 'keyboard_arrow_down');
    next.title = 'Next match (Enter)';
    const close = button('', 'br-icon-btn', () => hide(), 'close');
    close.title = 'Close (Esc)';
    bar.append(icon('search'), input, count, prev, next, close);
    let view = null;
    const onFound = (e) => {
      const r = e.result || {};
      if (r.finalUpdate === false && !r.matches) return;
      count.textContent = input.value ? `${r.matches ? r.activeMatchOrdinal : 0}/${r.matches || 0}` : '';
      bar.classList.toggle('no-match', !!input.value && !r.matches);
    };
    function attach() {
      const v = deps.getView();
      if (v === view) return v;
      view?.removeEventListener('found-in-page', onFound);
      view = v;
      view?.addEventListener('found-in-page', onFound);
      return view;
    }
    // Electron's findNext means "start a new search" (true) vs "go to the next match of the current one"
    // (false), so a changed search text starts a session and Enter / the arrows step through it.
    function search(forward = true, newSearch = true) {
      const v = attach();
      if (!v) return;
      if (!input.value) { try { v.stopFindInPage('clearSelection'); } catch { /* not ready */ } count.textContent = ''; bar.classList.remove('no-match'); return; }
      try { v.findInPage(input.value, { forward, findNext: newSearch }); } catch { /* page not ready */ }
    }
    function step(forward) { search(forward, false); }
    input.addEventListener('input', () => search(true, true));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); step(!e.shiftKey); }
      else if (e.key === 'Escape') { e.preventDefault(); hide(); }
    });
    function show() {
      bar.hidden = false;
      attach();
      input.focus();
      input.select();
      if (input.value) search(true, true);
    }
    function hide() {
      if (bar.hidden) return;
      bar.hidden = true;
      try { view?.stopFindInPage('keepSelection'); } catch { /* gone */ }
      count.textContent = '';
      deps.onClose?.();
    }
    // Switching tabs: the bar follows the open tab, and closes on a tab without a page.
    function retarget() {
      if (bar.hidden) return;
      try { view?.stopFindInPage('clearSelection'); } catch { /* gone */ }
      if (!deps.getView()) { hide(); return; }
      attach();
      if (input.value) search(true, true);
    }
    return { el: bar, show, hide, step, retarget, isOpen: () => !bar.hidden };
  }

  window.ModAPI.browserMod = Object.assign(window.ModAPI.browserMod || {}, {
    createSiteInfo, renderSiteSettings, createDownloadsButton, renderDownloadsPage, createFindBar, closePopover, showPopover,
  });
})();
