/**
 * Site prompts: permission requests (camera, microphone, location, notifications...), device pickers
 * (USB, serial, HID, Bluetooth) and the screen-sharing picker for web content shown in mods.
 *
 * electron/site-permissions.js decides what needs asking and remembers answers; this file only draws the
 * card and sends back what you chose. One card at a time, in the order the requests came in. While a card
 * is up, in-app popups step aside (they are native views and would cover it).
 */
(function () {
  'use strict';

  const api = window.electronAPI?.sitePrompts;
  if (!api) return;

  const queue = [];        // prompt infos waiting, the first one is shown
  let card = null;         // { id, root }
  let chosen = null;       // device / screen picked in the current card

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = (name) => (window.Icon ? window.Icon(name, { size: '18px' }) : el('span', 'material-symbols-outlined', name));
  const hostOf = (origin) => { try { return new URL(origin).host; } catch { return origin || 'This site'; } };

  function answer(decision, extra = {}) {
    if (!card) return;
    const id = card.id;
    api.answer({ id, decision, ...extra }).catch(() => {});
    // main also sends site-prompt:close; drop it locally right away so the next one shows without a gap.
    remove(id);
  }

  function button(label, className, onClick) {
    const b = el('button', `sp-btn ${className || ''}`.trim(), label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  function renderDevices(listEl, info) {
    listEl.replaceChildren();
    const connect = card?.root.querySelector('[data-sp="connect"]');
    if (!info.devices.length) {
      const empty = el('div', 'sp-empty', info.kind === 'screen'
        ? 'No screens or windows to share.'
        : info.deviceType === 'bluetooth' ? 'Looking for devices…' : 'No compatible devices found. Connect one and it will show up here.');
      listEl.appendChild(empty);
    }
    if (chosen && !info.devices.some((d) => d.id === chosen)) chosen = null;
    for (const device of info.devices) {
      const row = el('button', `sp-device${info.kind === 'screen' ? ' sp-screen' : ''}`);
      row.type = 'button';
      row.classList.toggle('selected', device.id === chosen);
      row.setAttribute('aria-pressed', String(device.id === chosen));
      if (info.kind === 'screen') {
        const thumb = el('span', 'sp-thumb');
        if (device.thumbnail) { const img = new Image(); img.alt = ''; img.src = device.thumbnail; thumb.appendChild(img); }
        row.append(thumb, el('span', 'sp-device-name', device.name));
      } else {
        const text = el('span', 'sp-device-text');
        text.append(el('span', 'sp-device-name', device.name), el('span', 'sp-device-detail', device.detail || ''));
        row.append(icon(info.icon), text);
      }
      row.addEventListener('click', () => { chosen = device.id; renderDevices(listEl, info); });
      row.addEventListener('dblclick', () => { chosen = device.id; card?.root.querySelector('[data-sp="connect"]')?.click(); });
      listEl.appendChild(row);
    }
    if (connect) connect.disabled = !chosen;
  }

  function show(info) {
    chosen = null;
    const root = el('div', 'sp-card');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    const head = el('div', 'sp-head');
    const site = el('div', 'sp-site');
    site.append(el('span', 'sp-host', hostOf(info.origin)), el('span', 'sp-title', info.kind === 'permission' ? 'wants to' : info.title));
    head.append(el('span', 'sp-head-icon'), site);
    head.firstChild.appendChild(icon(info.kind === 'permission' ? 'shield_person' : info.icon));
    root.appendChild(head);

    const buttons = el('div', 'sp-buttons');
    if (info.kind === 'permission') {
      const list = el('ul', 'sp-items');
      for (const item of info.items) {
        const li = el('li', 'sp-item');
        li.append(icon(item.icon), el('span', '', item.label));
        list.appendChild(li);
      }
      root.appendChild(list);
      buttons.append(
        button("Don't allow", 'sp-ghost', () => answer('block')),
        button('Allow this time', '', () => answer('allow-once')),
        button('Allow on every visit', 'sp-primary', () => answer('allow-always')),
      );
    } else {
      const list = el('div', `sp-devices${info.kind === 'screen' ? ' sp-screens' : ''}`);
      root.appendChild(list);
      let audio = null;
      if (info.kind === 'screen' && info.audio) {
        const label = el('label', 'sp-check');
        audio = el('input');
        audio.type = 'checkbox';
        label.append(audio, el('span', '', 'Also share system audio'));
        root.appendChild(label);
      }
      const connect = button(info.kind === 'screen' ? 'Share' : info.deviceType === 'bluetooth' ? 'Pair' : 'Connect', 'sp-primary', () => {
        if (chosen) answer('connect', { deviceId: chosen, shareAudio: !!audio?.checked });
      });
      connect.dataset.sp = 'connect';
      connect.disabled = true;
      buttons.append(button('Cancel', 'sp-ghost', () => answer('cancel')), connect);
      card = { id: info.id, root, info, list };
      renderDevices(list, info);
    }
    root.appendChild(buttons);
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); answer(info.kind === 'permission' ? 'block' : 'cancel'); }
    });
    card = { ...(card || {}), id: info.id, root, info };
    document.body.appendChild(root);
    document.dispatchEvent(new CustomEvent('site-prompt:visible'));
    requestAnimationFrame(() => root.querySelector('.sp-primary:not(:disabled), .sp-device, .sp-btn')?.focus());
  }

  function showNext() {
    if (card || !queue.length) return;
    show(queue[0]);
  }

  function remove(id) {
    const index = queue.findIndex((p) => p.id === id);
    if (index >= 0) queue.splice(index, 1);
    if (card?.id === id) {
      card.root.remove();
      card = null;
      chosen = null;
      if (!queue.length) document.dispatchEvent(new CustomEvent('site-prompt:hidden'));
    }
    showNext();
  }

  api.onShow((info) => {
    if (!info || typeof info.id !== 'number') return;
    queue.push({ devices: [], items: [], ...info });
    showNext();
  });
  api.onUpdate((info) => {
    const entry = queue.find((p) => p.id === info.id);
    if (!entry) return;
    Object.assign(entry, info);
    if (card?.id === info.id && card.list) renderDevices(card.list, entry);
  });
  api.onClose(({ id }) => remove(id));
})();
