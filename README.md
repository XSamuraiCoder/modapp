# modapp

**v3.9.4** · Publisher: Akhilesh Gollapudi · [github.com/XSamuraiCoder/modapp](https://github.com/XSamuraiCoder/modapp) · [Docs](https://xsamuraicoder.github.io/modapp/) · [Get mods](https://xsamuraicoder.github.io/modapp/mods/)

A lightweight desktop app where the bare engine is genuinely bare — a topbar
and blank space, nothing else — and everything visible comes from mods. The
app loads its frontend directly from local files; it does not run a web server.
Electron is the only supported desktop runtime.

```
public/js/bootstrap.js   the engine. Loads which mods are enabled, injects
                          their CSS/JS, exposes ModAPI
                          (registerTab, registerWidget, overrideTab,
                          onTabActivate). No styling or branding.

public/js/site.js         the bare site: topbar (logo + wherever mods hang
                          tabs/widgets) + blank content. If every mod were
                          disabled, this is literally all you'd see.

mods/core/                 Core mod, identified by its folder name. Currently:
                          Settings (gear icon, far right of topbar — a real
                          settings dialog with a sidebar nav, General/Mods).
                          More essential features land here over time.
```

Only Core ships with the app. Every other mod (Browser, Music, IDE, Calendar, Notes, ...) is installed from
the **mod index**: Settings → Mods → Get mods, the home page on a fresh install, or the
[mod site](https://xsamuraicoder.github.io/modapp/mods/), whose Install buttons open `modapp://install/<id>` links.

## Mod index

The index is the `index` branch of this repository: `index.json` plus `mods/<id>-<version>.zip`, generated
from your local `mods/` folder (only `core` is kept in this repository). One command publishes what changed:

```sh
npm run publish:mods                    # every published mod you have changed
npm run publish:mods -- files           # just these; naming a new mod adds it
npm run publish:mods -- --remove notes  # take one out of the index
```

A changed mod whose `version` you didn't raise gets its patch number bumped. Mods that aren't in your
`mods/` folder, or haven't changed, stay as published. `node scripts/build-mod-index.js` does the same build
into `dist-index/` without pushing.

The app checks each zip's size and SHA-256 against the index and installs it through the usual
permission dialog. `MODAPP_MOD_INDEX=<url>` points the app at another index.

## Mod icons

In `mod.json`:

```json
"icon": "music_note",
"iconFile": "icon.svg",
"color": "#c065d8",
```

`icon` is a Material Symbols name. For your own picture, put `icon.png` in the mod's folder, or name another
image with `iconFile` (SVG, PNG, WebP or JPEG). Up to 256 KB once installed; keep it under 64 KB to have it
show in Get mods too. It is shown instead of the symbol in Settings → Mods and Get mods. Tabs, topbar buttons and Home cards
use the symbol the mod registers.
`color` tints its card in the Mods tab. Keep `icon` even with an `iconFile`: older app versions show it.

## Run it

```sh
npm install
npm start
```

Build installers with `npm run build:windows` or `npm run build:linux` (AppImage, deb, rpm and tar.gz).

### Installing on Linux

```sh
curl -fsSL https://xsamuraicoder.github.io/modapp/install.sh | sh
```

The installer uses the `.deb` on apt systems and the `.rpm` on dnf / yum / zypper systems. On every other
distro (Arch, Void, Gentoo, NixOS, Alpine, ...) it installs the `tar.gz` into `~/.local/opt/modapp` without
root, adds modapp to the app menu, registers `modapp://` links and links `~/.local/bin/modapp`. You can also
download `modapp-<version>.tar.gz` yourself, extract it and run `./install.sh` inside it. Options: `--tar`
(always use the tar.gz), `--prefix DIR`, `--uninstall`.

tar.gz installs update themselves from inside the app (electron-updater can't update a plain folder):
`electron/tarball-update.js` downloads the new tar.gz, checks it against the release's `.sha256`, and swaps
the folder after the app quits. Its source is `build/linux/install.sh`; the copy on the docs site
(`docs` branch, `install.sh`) must be kept the same.
The app copies Core into Electron's writable `userData/mods` directory on every
launch; mods from the index are installed there too. Each mod gets a private `userData/mod-data/<mod-id>` folder.
Imported music stays on the local machine.

### Development: smart refresh

Running from source (`npm start` or `npm run dev`), **Ctrl+R** or **F5** reloads only what changed in `mods/`:
changed mods are reloaded, CSS-only edits are swapped in place, and a change to Core reloads the window on the
same tab. **Ctrl+Shift+R** reloads the whole window (for `public/` edits). Changes in `electron/` need a restart.

### Development: live reload

```sh
npm run dev
```

Runs the app from the source tree and updates it as you save, like `tauri dev`:

| You change | What happens |
|---|---|
| `electron/*.js` (main process) | the app restarts; the window keeps its size, position and open tab, and doesn't steal focus |
| `electron/preload.js` | the window reloads |
| any `.css` in `public/` or `mods/<id>/` | the stylesheet is swapped in place, nothing reloads |
| other files in `public/` (HTML, JS) | the window reloads |
| other files in `mods/<id>/` | only that mod is reloaded; other tabs, music and terminals keep running |

Each update prints a `[dev] …` line in the terminal. If a saved main-process file crashes the app on start,
`npm run dev` waits for the next save instead of quitting. Close the window or press Ctrl+C to stop.
Extra arguments go to Electron: `npm run dev -- --some-electron-flag`.
The dev window also opens a DevTools debugging port on `127.0.0.1:9222` (this machine only), so debuggers,
test scripts or Claude can drive the window you're already using instead of starting another copy.
Use `npm run dev -- --remote-debugging-port=<n>` for another port, or `=0` to turn it off.

## Core mod

The mod in the `mods/core` folder is always enabled and cannot be disabled.
Core status is determined by the folder name, not by a manifest field.

## Writing a mod

Create a folder under `/mods/<your-mod-id>/` with a `mod.json` manifest.

The folder name is the mod id. Ids may only contain letters, digits, `-` and
`_` (max 64 characters); folders with other names are ignored.

```json
{
  "name": "My Mod",
  "version": "1.0.0",
  "author": "you",
  "description": "what it does",
  "enabledByDefault": true,
  "permissions": [],
  "styles": ["style.css"],
  "scripts": ["script.js"]
}
```

`apis`, `styles` and `scripts` are paths inside the mod's own folder. Absolute
paths, URLs and anything containing `..` are rejected. `apis` load first, then
styles, then scripts.

Your `script.js` runs with a global `ModAPI`:

```js
// Add a tab to the nav.
ModAPI.registerTab({
  id: 'my-tab',
  label: 'My Tab',
  icon: 'star',              // any Material Symbols Outlined icon name
  render(container) {
    container.innerHTML = '<h1>Hello from my mod</h1>';
  },
});

// Add a button to the far right of the topbar that opens a panel.
ModAPI.registerWidget({
  id: 'my-widget',
  label: 'My Widget',
  icon: 'bolt',
  center: false,     // true = centered instead of cascading from top-left
  draggable: true,   // ignored if center or overlay is true
  overlay: false,    // true = dims the page, click-outside/Esc closes it
  width: null,        // e.g. '480px' — explicit size, no DOM hacks needed
  height: null,
  noChrome: false,   // true = skip the built-in title+close header; mount
                     // gets (container, close) and owns its own chrome
  mount(container, close) {
    container.innerHTML = '<p>lives in a panel</p>';
    // close() is available if you want a custom "Done" button etc.
  },
});
// Settings uses center + overlay + width —
// that combination is what gives a panel real settings-dialog styling
// (bigger radius/padding, a proper header) via the .modal CSS class,
// which site.css applies automatically whenever center: true is set.


// Add a card to the Home page (this and openTab/openWidget come from the Core mod's home-api.js). render() runs each time Home is shown and after refresh(), always
// into an empty element; it may be async. Return false to hide the card.
const home = ModAPI.registerHomeWidget?.({
  id: 'my-card',
  title: 'My Mod',
  icon: 'star',
  wide: false,       // true = the card spans the whole row
  render(container) {
    container.innerHTML = '<button type="button" class="home-row"><span class="home-row-main">Title</span><span class="home-row-sub">detail</span></button>';
  },
});
home?.refresh();     // call when what the card shows has changed

// Switch to a tab, or click a topbar widget's button (closes its panel if already open).
ModAPI.openTab('my-tab');
ModAPI.openWidget('my-widget');

// Fully replace how an EXISTING tab renders.
ModAPI.overrideTab('my-tab', (container) => { container.innerHTML = '<h1>Different now</h1>'; });

// Hook into an existing tab without taking it over.
ModAPI.onTabActivate('my-tab', (container) => { container.insertAdjacentHTML('beforeend', '<p>added on top</p>'); });
```

Home cards can use these classes, styled by Core: `home-row` (with `home-row-main` and `home-row-sub`),
`home-note`, `home-actions`, `home-btn` and `home-input`. Escape any user data, or build elements with
`textContent`.

`ModAPI.renderMarkdown(text)` returns safe HTML for a markdown string, and
`ModAPI.setMarkdown(element, text)` renders it into an element (links open in
the system browser). Raw HTML in the text is escaped, and only `http`, `https`
and `mailto` links are kept. Both come from the Core mod's `markdown.js`.

`window.Icon(name, { size, color, title })` is also available (site.js sets
it up) for topbar-style icons inside your own tab/widget markup.

Mods can set the app identity:

```js
ModAPI.setIdentity({ title: 'My App', icon: '★' });
```

The title changes the wordmark and document title; the icon changes the
top-bar mark. `icon` can be text, an HTTP/file URL, a data image URL, or a
direct link to an SVG file:

```js
ModAPI.setIdentity({ title: 'My App', icon: './assets/app-icon.svg' });
```

The last loaded mod that calls `setIdentity` wins.

### Native APIs and permissions

Desktop mods reach native features through `ModAPI.native` (also available as
`window.appAPI`). Capabilities are checked in Electron's main process against
the calling mod's manifest; a disabled mod gets no capabilities.

| Permission | Grants |
| --- | --- |
| `fs.read`, `fs.write`, `fs.read_dir`, `fs.ensure_dir`, `fs.remove`, `fs.move` | corresponding filesystem access outside the mod's own data folder |
| `webview.access` | create / show / hide / close contained Electron `<webview>` elements (`http(s)` URLs only) |
| `webview.browser_session` | use the Browser mod's session (`persist:browser`, its sign-ins) for a webview, via `ModAPI.native.webview.authorize(id, url, { partition: 'persist:browser' })`; without it a mod's webviews must use `persist:mod-<id>` or a prefix it declares (below) |

A mod that needs several separate web sessions (one login per account, say) declares session prefixes in its
`mod.json`, e.g. `"webviewPartitions": ["persist:msg-"]`, and passes the full name when authorizing:
`authorize(id, url, { partition: 'persist:msg-' + accountId })`. A prefix must start with `persist:`, can't be
`persist:browser` or inside `persist:mod-…`, and is refused if another installed mod declares an overlapping one.
| `settings.read`, `settings.write` | read / write site settings (used by the Core mod) |
| `mods.toggle` | enable or disable mods (used by the Core mod) |
| `shell.run` | run a bounded shell command from the mod's private data folder |
| `pty.access` | create an interactive terminal session |
| `dialog.pick` | open native file/folder pickers |
| `net.fetch` | fetch HTTP(S) resources |
| `notifications.send` | show rate-limited desktop notifications |

```js
// Files: scoped to <app data>/mod-data/<mod-id>
const fs = ModAPI.native.fs.forMod('my-mod');
await fs.writeFile('notes/today.txt', 'hello');
const text = await fs.readFile('notes/today.txt');

// Contained Electron webview (needs "webview.access")
await ModAPI.native.webview.create('my-mod', 'main', {
  url: 'https://example.com', container: document.querySelector('#webview-host'),
});

// Shell (needs "shell.run")
const result = await ModAPI.native.shell.forMod('my-mod').run('uname -a');
console.log(result.stdout, result.stderr, result.code, result.timedOut);

// Network (needs "net.fetch")
const response = await ModAPI.native.net.fetch('my-mod', 'https://example.com/data');
```

Relative paths are confined to the mod's data folder; traversal and symlink
escapes are rejected. Absolute paths require the matching `fs.*` permission.
Each mod's data folder is capped at 4 GiB.

**Shell commands** (`shell.run`) run through `bash -c` (`cmd /C` on Windows),
default to the mod's own data folder as working directory, time out after 30
seconds and capture at most 1 MiB per stream. The result is
`{ code, stdout, stderr, timedOut }`. Only grant this permission to a mod
whose purpose needs it — see the trust model below.

The IDE mod demonstrates this pattern with its own native API in
`mods/ide/api.js`:

```js
const result = await ModAPI.ide.runCommand('uname -a');
console.log(result.stdout, result.stderr, result.code);
```

Pass a working directory as the second argument when needed. This native API
is available in the Electron desktop build, not in a plain browser.

### Trust model

**Treat every installed mod as fully trusted code.** All mods run in the same
webview, but **mod ID isolation** now prevents mods from impersonating each other.
Each mod's API calls automatically use that mod's own ID, and the main process
validates that the caller's ID matches the requested permissions.

This means:
- A mod can only use its own permissions, not another mod's permissions
- Installing a mod with `shell.run` (like the IDE) no longer lets other mods run commands
- Permission checks enforce that each mod stays within its declared permissions

**However**, mods still share one renderer, so they can potentially interact with
each other through shared JavaScript globals. Only install mods you trust. Remote
webviews accept only HTTP(S) URLs and do not receive the app's preload bridge.

### Enabling/disabling

Open Settings (gear icon, far right) → Mods. Every non-core mod gets an on/off
switch; the `core` folder is shown as locked.

## Settings

The `Core` mod reads and writes site settings and enabled-mod state. These live
in Electron's `userData/mods` folder (`.settings.json` and `.config.json`); the
accent color picker and mod toggles are available in Settings.

## Updates

Packaged builds check GitHub Releases through `electron-updater`. When an update
is found, an in-app dialog shows the version change and the release notes, and
installing always requires clicking **Install and restart** there. It also
appears under Settings → Updates.

The release notes are the body of the GitHub release, written in markdown.
Tag builds publish as a draft release, so write the notes in the draft's
description and publish it when its installers and update metadata are ready.
The app version is the `version` in `package.json`.

## Distribution and code signing

Releases are **not code-signed yet**, so your operating system may warn when
you install or first run the app:

- **Windows:** SmartScreen may show "Windows protected your PC" and list the
  publisher as unknown. Choose **More info → Run anyway** if you trust the
  download. The publisher name in the installer's properties comes from the
  signing certificate.
- **macOS:** Gatekeeper may block the app because it isn't signed and
  notarized. Right-click the app and choose **Open**, or allow it under
  System Settings → Privacy & Security.
- **Linux:** no signing is needed.

Only download releases from this repository's
[Releases](https://github.com/XSamuraiCoder/modapp/releases) page.

Signing certificates and their passwords must never be committed to the repo;
provide them to release builds as secrets.

## Project layout

```
public/js/mods.js           fallback mod manifest registry
<app data>/mods/            writable live mods and mod state at runtime
<app data>/mod-data/<id>/   private data folder for each mod
mods/core/                  ships with modsite: Settings; core by name
mods/<id>/...                any other mod you add
public/index.html            loads mods.js, bootstrap.js, then site.js
public/js/bootstrap.js       the engine: loads mods, defines ModAPI
public/js/site.js            the bare site: topbar + blank content
public/js/native-api.js      Electron API bridge (ModAPI.native / window.appAPI)
public/css/site.css          all core styling
electron/                    Electron main process, preload, scoped APIs, and update-notes.js
```
