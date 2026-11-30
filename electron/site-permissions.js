// Site permissions and device pickers for web content (mod web views and the popups they open), the way a
// browser does it. Without this, Electron grants every permission request silently (camera, microphone,
// location...) and fails every device request (WebUSB, Web Serial, WebHID, Web Bluetooth) because nothing
// shows a picker.
//
//   - Permission requests: auto-allowed when harmless, otherwise the app window shows a prompt
//     (Allow this time / Allow on every visit / Don't allow). Remembered choices are kept per site.
//   - Device requests: a picker listing the devices (updated live as they connect); a device you pick stays
//     allowed for that site, so navigator.usb.getDevices() and friends find it again later.
//   - Screen sharing: a picker of screens and windows.
//
// The prompts are drawn by the app page (public/js/site-prompts.js); this file only decides and remembers.
// Only guest sessions (web views / popups) are handled: the app's own page keeps Electron's defaults.
'use strict';

const fs = require('fs');
const path = require('path');

// Granted without asking and not shown in site settings: no privacy impact, and pages expect them to just work.
const AUTO_ALLOW = new Set(['fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem', 'speaker-selection']);

// Every per-site setting, modelled on Chrome's Site settings. `label` is what the prompt and the settings
// say the site wants to do; `default` is the state while you haven't decided:
//   'ask'   - the site asks the first time (Allow this time / Allow on every visit / Don't allow)
//   'allow' - allowed until you block it for that site (Chrome's "allowed by default" settings)
// Settings marked `content` aren't web permission requests; the app enforces them itself (sound, pop-ups,
// JavaScript, images, automatic downloads). Their choices are only Allow / Block.
const PERMISSIONS = {
  // Ask by default
  camera: { label: 'Use your camera', icon: 'videocam', default: 'ask' },
  microphone: { label: 'Use your microphone', icon: 'mic', default: 'ask' },
  geolocation: { label: 'Know your location', icon: 'location_on', default: 'ask' },
  notifications: { label: 'Show notifications', icon: 'notifications', default: 'ask' },
  midi: { label: 'Use your MIDI devices', icon: 'piano', default: 'ask' },
  midiSysex: { label: 'Control and reprogram your MIDI devices', icon: 'piano', default: 'ask' },
  'clipboard-read': { label: 'See text and images you copy', icon: 'content_paste', default: 'ask' },
  'idle-detection': { label: 'Know when you are actively using this device', icon: 'schedule', default: 'ask' },
  'window-management': { label: 'Manage windows on all your displays', icon: 'select_window', default: 'ask' },
  openExternal: { label: 'Open an app on your computer', icon: 'open_in_new', default: 'ask' },
  fileSystem: { label: 'Edit files on your device', icon: 'folder_open', default: 'ask' },
  'local-fonts': { label: 'Use fonts installed on your device', icon: 'font_download', default: 'ask' },
  // Chrome's Local Network Access, split the way Chrome does it: other devices on your network, and apps and
  // services on this computer (servers on localhost / 127.0.0.1, like a dev server, Ollama or a NAS app).
  'local-network': { label: 'Look for and connect to any device on your local network', icon: 'lan', default: 'ask' },
  'loopback-network': { label: 'Access other apps and services on this device', icon: 'devices', default: 'ask' },
  'automatic-fullscreen': { label: 'Go full screen automatically', icon: 'fullscreen', default: 'ask' },
  'captured-surface-control': { label: 'Scroll and zoom tabs you share', icon: 'pan_zoom', default: 'ask' },
  'system-wake-lock': { label: 'Keep your computer awake', icon: 'bedtime_off', default: 'ask' },
  ar: { label: 'Use augmented reality (track your camera position)', icon: 'view_in_ar', default: 'ask' },
  vr: { label: 'Use virtual reality devices', icon: 'eyeglasses', default: 'ask' },
  'hand-tracking': { label: 'Track your hands', icon: 'back_hand', default: 'ask' },
  nfc: { label: 'See and change NFC devices', icon: 'nfc', default: 'ask' },
  'smart-card': { label: 'Use smart cards', icon: 'id_card', default: 'ask' },
  'web-app-installation': { label: 'Install web apps', icon: 'install_desktop', default: 'ask' },
  'web-printing': { label: 'Print without asking each time', icon: 'print', default: 'ask' },
  'automatic-downloads': { label: 'Download multiple files automatically', icon: 'file_download', default: 'ask', content: true },
  // Allowed by default (Chrome allows these unless you block them)
  sensors: { label: 'Use motion sensors', icon: 'screen_rotation', default: 'allow' },
  'background-sync': { label: 'Finish sending and receiving data in the background', icon: 'sync', default: 'allow' },
  'payment-handler': { label: 'Install payment handlers', icon: 'payments', default: 'allow' },
  'screen-wake-lock': { label: 'Keep your screen on', icon: 'light_mode', default: 'allow' },
  'storage-access': { label: 'Use cookies and site data inside other sites (third-party sign-in)', icon: 'cookie', default: 'allow' },
  'persistent-storage': { label: 'Keep its data when storage is low', icon: 'database', default: 'allow' },
  pointerLock: { label: 'Lock and use your mouse', icon: 'mouse', default: 'allow' },
  keyboardLock: { label: 'Capture all keys (including Esc and shortcuts)', icon: 'keyboard', default: 'allow' },
  // Content settings
  sound: { label: 'Play sound', icon: 'volume_up', default: 'allow', content: true },
  popups: { label: 'Open pop-ups', icon: 'open_in_new', default: 'allow', content: true },
  javascript: { label: 'Run JavaScript', icon: 'code', default: 'allow', content: true },
  images: { label: 'Show images', icon: 'image', default: 'allow', content: true },
};
// Chromium permission names that share one setting.
const ALIASES = {
  'geolocation-approximate': 'geolocation',
  'deprecated-sync-clipboard-read': 'clipboard-read',
  'periodic-background-sync': 'background-sync',
  'background-fetch': 'background-sync',
  'top-level-storage-access': 'storage-access',
  'local-network-access': 'local-network', // the older single permission for both
};

const DEVICE_KINDS = {
  usb: { title: 'wants to connect to a USB device', icon: 'usb' },
  serial: { title: 'wants to connect to a serial port', icon: 'cable' },
  hid: { title: 'wants to connect to an HID device', icon: 'keyboard' },
  bluetooth: { title: 'wants to pair with a Bluetooth device', icon: 'bluetooth' },
};

function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch { return ''; }
}

function createSitePermissions({ userDataDir, getMainWindow, desktopCapturer, ipcMain }) {
  const storePath = path.join(userDataDir, 'site-permissions.json');
  let store = { version: 1, sites: {}, devices: {} };
  try {
    const loaded = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (loaded && typeof loaded === 'object') {
      store = {
        version: 1,
        sites: loaded.sites && typeof loaded.sites === 'object' ? loaded.sites : {},
        devices: loaded.devices && typeof loaded.devices === 'object' ? loaded.devices : {},
      };
    }
  } catch { /* first run */ }
  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        const temp = `${storePath}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(store, null, 2));
        fs.renameSync(temp, storePath);
      } catch (error) { console.warn('[site-permissions] could not save:', error.message); }
    }, 300);
  };

  const decision = (origin, permission) => store.sites[origin]?.[permission];
  // The effective state: what you chose for the site, else the setting's default.
  const stateOf = (origin, permission) => decision(origin, permission) || PERMISSIONS[permission]?.default || 'block';
  const remember = (origin, permission, value) => {
    if (!origin) return;
    (store.sites[origin] ||= {})[permission] = value;
    save();
  };

  // ---- prompts shown by the app page ----
  const prompts = new Map(); // id -> { contents, resolve, kind, ... }
  let nextId = 1;
  const send = (channel, payload) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  function openPrompt(contents, data, onAnswer, onCancel) {
    const id = nextId++;
    const entry = { id, contents, onAnswer, onCancel, data };
    prompts.set(id, entry);
    // The page that asked went away (closed, navigated, crashed): drop its prompt.
    const cancel = () => closePrompt(id, true);
    entry.cleanup = () => {
      if (contents.isDestroyed()) return;
      contents.removeListener('destroyed', cancel);
      contents.removeListener('did-start-navigation', onNav);
      contents.removeListener('render-process-gone', cancel);
    };
    const onNav = (details) => { if (details?.isMainFrame !== false && !details?.isSameDocument) cancel(); };
    contents.once('destroyed', cancel);
    contents.on('did-start-navigation', onNav);
    contents.once('render-process-gone', cancel);
    send('site-prompt:show', { id, ...data });
    return id;
  }

  function closePrompt(id, cancelled) {
    const entry = prompts.get(id);
    if (!entry) return;
    prompts.delete(id);
    entry.cleanup?.();
    send('site-prompt:close', { id });
    if (cancelled) entry.onCancel?.();
  }

  function updatePrompt(id, data) {
    const entry = prompts.get(id);
    if (!entry) return;
    Object.assign(entry.data, data);
    send('site-prompt:update', { id, ...data });
  }

  ipcMain.handle('site-prompt:answer', (event, answer) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents) throw new Error('site prompts are answered by the app window only');
    const entry = prompts.get(answer?.id);
    if (!entry) return false;
    prompts.delete(entry.id);
    entry.cleanup?.();
    send('site-prompt:close', { id: entry.id });
    try { entry.onAnswer(answer); } catch (error) { console.warn('[site-permissions]', error.message); }
    return true;
  });

  // ---- permissions ----
  function wanted(permission, details) {
    if (permission === 'media') {
      const types = details?.mediaTypes?.length ? details.mediaTypes : ['video', 'audio'];
      return types.map((t) => (t === 'video' ? 'camera' : 'microphone'));
    }
    return [ALIASES[permission] || permission];
  }

  // Shows the Allow / Don't allow prompt for `pending` settings and remembers the answer if asked to.
  function ask(contents, origin, pending, callback, extraFor = {}) {
    openPrompt(contents, {
      kind: 'permission',
      origin,
      items: pending.map((p) => ({ icon: PERMISSIONS[p].icon, label: PERMISSIONS[p].label + (extraFor[p] || '') })),
    }, (answer) => {
      const allow = answer.decision === 'allow-once' || answer.decision === 'allow-always';
      if (answer.decision === 'allow-always') for (const p of pending) remember(origin, p, 'allow');
      if (answer.decision === 'block') for (const p of pending) remember(origin, p, 'block');
      callback(allow);
    }, () => callback(false));
  }

  function onPermissionRequest(contents, permission, callback, details) {
    if (AUTO_ALLOW.has(permission) || DEVICE_APIS.has(permission)) return callback(true);
    const origin = originOf(details?.requestingUrl || contents.getURL());
    const asked = wanted(permission, details);
    // Unknown, a content setting (not something a page can request), or not a web page.
    if (!origin || asked.some((p) => !PERMISSIONS[p] || PERMISSIONS[p].content)) return callback(false);
    if (asked.some((p) => stateOf(origin, p) === 'block')) return callback(false);
    const pending = asked.filter((p) => stateOf(origin, p) !== 'allow');
    if (!pending.length) return callback(true);
    const extra = permission === 'openExternal' && details?.externalURL ? ` (${String(details.externalURL).split(':')[0]}:)` : '';
    ask(contents, origin, pending, callback, { openExternal: extra });
  }

  // Electron checks 'usb' / 'serial' / 'hid' / 'bluetooth' before it even offers a device picker; saying yes
  // here only lets the picker open. Which device a site gets is still up to you in the picker, and only
  // devices you picked are granted later (setDevicePermissionHandler below).
  const DEVICE_APIS = new Set(['usb', 'serial', 'hid', 'bluetooth']);

  function onPermissionCheck(contents, permission, requestingOrigin, details) {
    if (AUTO_ALLOW.has(permission) || DEVICE_APIS.has(permission)) return true;
    const origin = originOf(requestingOrigin || details?.requestingUrl || contents?.getURL?.() || '');
    if (!origin) return false;
    if (permission === 'media') {
      const p = details?.mediaType === 'video' ? 'camera' : details?.mediaType === 'audio' ? 'microphone' : null;
      return p ? stateOf(origin, p) === 'allow' : false;
    }
    const p = ALIASES[permission] || permission;
    if (!PERMISSIONS[p] || PERMISSIONS[p].content) return false;
    return stateOf(origin, p) === 'allow';
  }

  // ---- content settings: sound, JavaScript, images, pop-ups, automatic downloads ----
  const guests = new Set(); // live guest web contents, to apply a changed setting to open pages
  const mutedBySetting = new WeakSet(); // muted because the site's sound is blocked (not by anyone else)

  function applySound(contents) {
    if (contents.isDestroyed()) return;
    const blocked = stateOf(originOf(contents.getURL()), 'sound') === 'block';
    if (blocked && !contents.isAudioMuted()) { contents.setAudioMuted(true); mutedBySetting.add(contents); }
    else if (!blocked && mutedBySetting.has(contents)) { contents.setAudioMuted(false); mutedBySetting.delete(contents); }
  }

  // JavaScript and images are switched off with an extra Content-Security-Policy on the site's pages (a
  // second policy can only restrict more, so the site's own policy still applies). Subframes follow the
  // setting of the page they're in, like Chrome.
  function contentPolicy(origin) {
    const rules = [];
    if (stateOf(origin, 'javascript') === 'block') rules.push("script-src 'none'");
    if (stateOf(origin, 'images') === 'block') rules.push("img-src 'none'");
    return rules.join('; ');
  }
  function onHeadersReceived(details, callback) {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
    let top = details.url;
    if (details.resourceType === 'subFrame') {
      try { top = details.webContents?.getURL() || details.url; } catch { /* gone */ }
    }
    const origin = originOf(top);
    const policy = origin && contentPolicy(origin);
    if (!policy) return callback({});
    const headers = { ...details.responseHeaders };
    const key = Object.keys(headers).find((k) => k.toLowerCase() === 'content-security-policy') || 'Content-Security-Policy';
    headers[key] = [...(headers[key] || []), policy];
    callback({ responseHeaders: headers });
  }

  // Pop-ups: main.js asks before opening one.
  function popupsBlocked(contents) {
    try { return stateOf(originOf(contents.getURL()), 'popups') === 'block'; } catch { return false; }
  }

  // Automatic downloads (Chrome's rule): a page's first download just starts; a second one from the same
  // page asks first ("Download multiple files"), unless the site is set to Allow or Block. The count starts
  // again when the page navigates. Returns true/false, or a promise of it while the prompt is open.
  const downloadCounts = new WeakMap(); // contents -> { count, pending: Promise|null, allowed: bool|null }
  function allowDownload(contents) {
    if (!contents || contents.isDestroyed() || !guests.has(contents)) return true;
    const origin = originOf(contents.getURL());
    if (!origin) return true;
    const state = stateOf(origin, 'automatic-downloads');
    const page = downloadCounts.get(contents) || { count: 0, pending: null, allowed: null };
    downloadCounts.set(contents, page);
    page.count += 1;
    if (page.count === 1 || state === 'allow') return true;
    if (state === 'block') return false;
    if (page.allowed !== null) return page.allowed;
    if (page.pending) return page.pending;
    page.pending = new Promise((resolve) => {
      ask(contents, origin, ['automatic-downloads'], (allow) => {
        page.pending = null;
        page.allowed = allow;
        resolve(allow);
      });
    });
    return page.pending;
  }

  // A changed setting takes effect on open pages straight away where it can (sound); the rest on reload.
  function applyToOpenPages(origin) {
    for (const contents of guests) {
      if (!contents.isDestroyed() && originOf(contents.getURL()) === origin) applySound(contents);
    }
  }

  // ---- devices ----
  // The picker and the later "may this site still use it?" check describe the same device differently
  // (picker: portId/portName/vendorId..., check: device_instance_id/bluetooth_device_path/vendor_id...).
  // So each granted device keeps every stable identifier it has, and a check matches on any of them.
  function deviceIds(type, d) {
    if (!d || typeof d !== 'object') return [];
    const pick = (...names) => names.map((n) => d[n]).find((v) => v !== undefined && v !== null && v !== '');
    const vid = pick('vendorId', 'vendor_id');
    const pid = pick('productId', 'product_id');
    const serial = pick('serialNumber', 'serial_number');
    const instance = pick('deviceInstanceId', 'device_instance_id');
    const macLike = (v) => (typeof v === 'string' && /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(v) ? v.toLowerCase().replace(/-/g, ':') : null);
    const bluetooth = macLike(pick('bluetoothDevicePath', 'bluetooth_device_path')) || macLike(d.portName) || (type === 'bluetooth' ? macLike(d.deviceId) : null);
    const ids = [];
    if (serial && vid !== undefined && pid !== undefined) ids.push(`${type}:sn:${vid}:${pid}:${serial}`);
    if (instance) ids.push(`${type}:instance:${String(instance).toLowerCase()}`);
    if (bluetooth) ids.push(`${type}:bt:${bluetooth}`);
    // No serial number or system ID (common for HID): fall back to model + name.
    if (!ids.length && vid !== undefined && pid !== undefined) ids.push(`${type}:model:${vid}:${pid}:${String(pick('name', 'productName', 'product_name') || '').toLowerCase()}`);
    return ids;
  }
  const deviceGranted = (origin, type, device) => {
    const ids = new Set(deviceIds(type, device));
    return (store.devices[origin] || []).some((g) => g && g.type === type && Array.isArray(g.ids) && g.ids.some((id) => ids.has(id)));
  };
  const usbLabel = (d) => d.productName || `USB device ${Number(d.vendorId || 0).toString(16).padStart(4, '0')}:${Number(d.productId || 0).toString(16).padStart(4, '0')}`;
  const deviceItem = (type, d) => {
    if (type === 'usb') return { id: d.deviceId, name: usbLabel(d), detail: d.manufacturerName || '' };
    if (type === 'serial') return { id: d.portId, name: d.displayName || d.portName || 'Serial port', detail: [d.portName, d.serialNumber ? `S/N ${d.serialNumber}` : ''].filter(Boolean).join(' · ') };
    if (type === 'hid') return { id: d.deviceId, name: d.name || 'HID device', detail: d.vendorId ? `${Number(d.vendorId).toString(16).padStart(4, '0')}:${Number(d.productId || 0).toString(16).padStart(4, '0')}` : '' };
    return { id: d.deviceId, name: d.deviceName || 'Unknown device', detail: d.deviceId };
  };
  const grantDevice = (origin, type, device) => {
    if (process.env.MODAPP_DEBUG_SITE_PERMISSIONS) console.log('[site-permissions] picked', type, origin, JSON.stringify(device));
    if (!origin || !device) return;
    const ids = deviceIds(type, device);
    if (!ids.length || deviceGranted(origin, type, device)) return; // nothing stable to remember it by, or already granted
    const list = (store.devices[origin] = (store.devices[origin] || []).filter((g) => g && typeof g === 'object'));
    list.push({ type, ids, name: deviceItem(type, device).name });
    save();
  };

  // One picker per kind per page at a time; `devices` is kept so added/removed events can update it.
  function devicePicker(type, contents, origin, devices, done) {
    const state = { devices: devices.slice() };
    const items = () => state.devices.map((d) => deviceItem(type, d));
    const id = openPrompt(contents, {
      kind: 'device', deviceType: type, origin, icon: DEVICE_KINDS[type].icon, title: DEVICE_KINDS[type].title, devices: items(),
    }, (answer) => {
      const chosen = state.devices.find((d) => deviceItem(type, d).id === answer.deviceId);
      if (answer.decision === 'connect' && chosen) {
        grantDevice(origin, type, chosen);
        done(deviceItem(type, chosen).id);
      } else done('');
    }, () => done(''));
    return {
      id,
      add(device) { if (!state.devices.some((d) => deviceItem(type, d).id === deviceItem(type, device).id)) { state.devices.push(device); updatePrompt(id, { devices: items() }); } },
      remove(device) { state.devices = state.devices.filter((d) => deviceItem(type, d).id !== deviceItem(type, device).id); updatePrompt(id, { devices: items() }); },
      replace(list) { state.devices = list.slice(); updatePrompt(id, { devices: items() }); },
      open: () => prompts.has(id),
    };
  }

  const attachedSessions = new WeakSet();
  function attachSession(ses) {
    if (attachedSessions.has(ses)) return;
    attachedSessions.add(ses);
    ses.setPermissionRequestHandler(onPermissionRequest);
    ses.setPermissionCheckHandler(onPermissionCheck);
    ses.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'], types: ['mainFrame', 'subFrame'] }, onHeadersReceived);
    ses.setDevicePermissionHandler((details) => {
      if (process.env.MODAPP_DEBUG_SITE_PERMISSIONS) console.log('[site-permissions] device check', details.deviceType, details.origin, JSON.stringify(details.device));
      const origin = originOf(details.origin);
      const type = ['usb', 'serial', 'hid'].includes(details.deviceType) ? details.deviceType : null;
      return !!(origin && type && deviceGranted(origin, type, details.device));
    });

    const pickers = { usb: new Map(), serial: new Map(), hid: new Map() }; // webContents id -> picker
    const frameContents = (frame) => {
      try { return require('electron').webContents.fromFrame(frame); } catch { return null; }
    };

    ses.on('select-usb-device', (event, details, callback) => {
      event.preventDefault();
      const contents = frameContents(details.frame);
      if (!contents) return callback();
      const origin = originOf(details.frame?.url || contents.getURL());
      const picker = devicePicker('usb', contents, origin, details.deviceList || [], (deviceId) => {
        pickers.usb.delete(contents.id);
        callback(deviceId || undefined);
      });
      pickers.usb.set(contents.id, picker);
    });
    ses.on('usb-device-added', (_e, device, contents) => pickers.usb.get(contents?.id)?.add(device));
    ses.on('usb-device-removed', (_e, device, contents) => pickers.usb.get(contents?.id)?.remove(device));

    ses.on('select-serial-port', (event, portList, contents, callback) => {
      event.preventDefault();
      const origin = originOf(contents.getURL());
      const picker = devicePicker('serial', contents, origin, portList || [], (portId) => {
        pickers.serial.delete(contents.id);
        callback(portId || '');
      });
      pickers.serial.set(contents.id, picker);
    });
    ses.on('serial-port-added', (_e, port, contents) => pickers.serial.get(contents?.id)?.add(port));
    ses.on('serial-port-removed', (_e, port, contents) => pickers.serial.get(contents?.id)?.remove(port));

    ses.on('select-hid-device', (event, details, callback) => {
      event.preventDefault();
      const contents = frameContents(details.frame);
      if (!contents) return callback();
      const origin = originOf(details.frame?.url || contents.getURL());
      const picker = devicePicker('hid', contents, origin, details.deviceList || [], (deviceId) => {
        pickers.hid.delete(contents.id);
        callback(deviceId || undefined);
      });
      pickers.hid.set(contents.id, picker);
    });
    ses.on('hid-device-added', (_e, details) => { const c = frameContents(details.frame); if (c) pickers.hid.get(c.id)?.add(details.device); });
    ses.on('hid-device-removed', (_e, details) => { const c = frameContents(details.frame); if (c) pickers.hid.get(c.id)?.remove(details.device); });

    // Screen sharing (getDisplayMedia): pick a screen or a window.
    ses.setDisplayMediaRequestHandler(async (request, callback) => {
      const contents = frameContents(request.frame);
      const origin = originOf(request.frame?.url || contents?.getURL() || '');
      if (!contents || !origin) return callback({});
      let sources = [];
      try {
        sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
      } catch (error) {
        console.warn('[site-permissions] screen capture sources unavailable:', error.message);
        return callback({});
      }
      const items = sources.map((s) => ({
        id: s.id,
        name: s.name,
        detail: s.id.startsWith('screen') ? 'Entire screen' : 'Window',
        thumbnail: s.thumbnail?.isEmpty?.() ? '' : s.thumbnail.toDataURL(),
      }));
      openPrompt(contents, { kind: 'screen', origin, icon: 'screen_share', title: 'wants to share your screen', devices: items, audio: !!request.audioRequested && process.platform === 'win32' }, (answer) => {
        const source = sources.find((s) => s.id === answer.deviceId);
        if (answer.decision !== 'connect' || !source) return callback({});
        const streams = { video: source };
        if (answer.shareAudio && process.platform === 'win32') streams.audio = 'loopback';
        callback(streams);
      }, () => callback({}));
    });
  }

  // Web Bluetooth asks per page (it's a webContents event, fired again as more devices are found).
  const bluetoothPickers = new WeakMap();
  function attachContents(contents) {
    guests.add(contents);
    contents.once('destroyed', () => guests.delete(contents));
    contents.on('did-navigate', () => { downloadCounts.delete(contents); applySound(contents); });
    contents.on('did-navigate-in-page', () => applySound(contents));
    contents.on('select-bluetooth-device', (event, deviceList, callback) => {
      event.preventDefault();
      const existing = bluetoothPickers.get(contents);
      if (existing?.picker.open()) {
        existing.callback = callback;
        existing.picker.replace(deviceList);
        return;
      }
      const state = { callback };
      state.picker = devicePicker('bluetooth', contents, originOf(contents.getURL()), deviceList, (deviceId) => {
        bluetoothPickers.delete(contents);
        state.callback(deviceId || '');
      });
      bluetoothPickers.set(contents, state);
    });
  }

  // ---- site settings (read and changed by a mod with the "site.permissions" permission) ----
  const PERMISSION_INFO = Object.entries(PERMISSIONS).map(([id, v]) => ({
    id, label: v.label, icon: v.icon, default: v.default, options: v.default === 'ask' ? ['ask', 'allow', 'block'] : ['allow', 'block'],
  }));
  const cleanOrigin = (origin) => {
    const o = originOf(origin);
    if (!o) throw new Error('not a web site origin');
    return o;
  };
  const dropIfEmpty = (origin) => {
    if (store.sites[origin] && !Object.keys(store.sites[origin]).length) delete store.sites[origin];
    if (store.devices[origin] && !store.devices[origin].length) delete store.devices[origin];
  };

  const settings = {
    listSites() {
      const origins = new Set([...Object.keys(store.sites), ...Object.keys(store.devices)]);
      return [...origins].sort().map((origin) => ({
        origin,
        allowed: Object.entries(store.sites[origin] || {}).filter(([, v]) => v === 'allow').map(([k]) => PERMISSIONS[k]?.label || k),
        blocked: Object.entries(store.sites[origin] || {}).filter(([, v]) => v === 'block').map(([k]) => PERMISSIONS[k]?.label || k),
        devices: (store.devices[origin] || []).filter((g) => g && typeof g === 'object').length,
      }));
    },
    getSite(origin) {
      const o = cleanOrigin(origin);
      return {
        origin: o,
        permissions: PERMISSION_INFO.map((p) => ({ ...p, state: decision(o, p.id) || p.default })),
        devices: (store.devices[o] || []).filter((g) => g && typeof g === 'object').map((g, index) => ({ index, type: g.type, name: g.name || 'Device' })),
      };
    },
    setPermission(origin, permission, state) {
      const o = cleanOrigin(origin);
      const info = PERMISSIONS[permission];
      if (!info) throw new Error('unknown permission');
      if (!['ask', 'allow', 'block'].includes(state)) throw new Error('state must be ask, allow or block');
      if (state === 'ask' && info.default !== 'ask') throw new Error('this setting can only be allowed or blocked');
      // Choosing the default is the same as having no saved choice.
      if (state === info.default) delete store.sites[o]?.[permission];
      else (store.sites[o] ||= {})[permission] = state;
      dropIfEmpty(o);
      save();
      applyToOpenPages(o);
      return true;
    },
    revokeDevice(origin, index) {
      const o = cleanOrigin(origin);
      const list = (store.devices[o] || []).filter((g) => g && typeof g === 'object');
      if (!Number.isInteger(index) || index < 0 || index >= list.length) throw new Error('no such device');
      list.splice(index, 1);
      store.devices[o] = list;
      dropIfEmpty(o);
      save();
      return true;
    },
    resetSite(origin) {
      const o = cleanOrigin(origin);
      delete store.sites[o];
      delete store.devices[o];
      save();
      applyToOpenPages(o);
      return true;
    },
  };

  return {
    // Call for every guest web contents (mod web views and popups).
    attach(contents) {
      attachSession(contents.session);
      attachContents(contents);
    },
    settings,
    originOf,
    popupsBlocked,
    allowDownload,
  };
}

module.exports = { createSitePermissions };
