Development
===========

Run and build
-------------

::

   npm install
   npm start                 # launch in development
   npm test                  # node --test electron/*.test.js
   npm run build:windows     # NSIS installer
   npm run build:linux       # AppImage, deb, rpm, tar.gz

A development run loads mods from the project's ``mods/`` folder and keeps its settings, mod data and Chromium
caches in ``.dev-data/``, so it never touches an installed copy. It never offers updates. Set
``MODAPP_DEBUG_WEBVIEW=1`` for webview and DRM diagnostics.

An installed app keeps its mods in a writable ``userData/mods`` folder. Only Core ships inside the app; it is
copied there on every launch, so edits to Core are reset on the next start. Every other mod comes from the mod
index and is left alone. All platforms use ``electron/icon.png`` (square PNG, at least 512×512) and
electron-builder converts it.

Running from source, or with **Settings → Developer → Auto-refresh mods** on, **Ctrl+R** or **F5** reloads only the mods that changed, and **Ctrl+Shift+R** reloads
everything.

Project layout
--------------

+--------------------------------------------------+---------------------------------------------------------+
| Path                                             | Purpose                                                 |
+==================================================+=========================================================+
| ``electron/main.js``                             | Main process: windows, right-click menu, IPC handlers,  |
|                                                  | permission checks, updater, terminals.                  |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/preload.js``                          | The bridge exposed to the page as ``electronAPI``.      |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/mod-fs.js``                           | Per-mod file sandbox, with tests in                     |
|                                                  | ``electron/*.test.js``.                                 |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/mod-manager.js``                      | Installing (zip, folder, zip URL, GitHub), deleting and |
|                                                  | ordering mods. Needs ``adm-zip``.                       |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/site-permissions.js``                 | Per-site permissions, device pickers, screen sharing    |
|                                                  | and content settings for web views.                     |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/downloads.js``, ``guest-browsing.js`` | Downloads from web views, new-tab requests and browser  |
|                                                  | shortcuts.                                              |
+--------------------------------------------------+---------------------------------------------------------+
| ``build/linux/install.sh``                       | The Linux installer. It ships inside the tar.gz, and a  |
|                                                  | copy is served from this site as ``install.sh``; keep   |
|                                                  | them the same.                                          |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/tarball-update.js``                   | Updates tar.gz installs, which electron-updater can't:  |
|                                                  | download, SHA-256 check, unpack, swap the folder after  |
|                                                  | quitting.                                               |
+--------------------------------------------------+---------------------------------------------------------+
| ``scripts/build-mod-index.js``                   | Zips every mod except Core and writes ``index.json``;   |
|                                                  | ``--publish`` pushes it to the ``index`` branch.        |
+--------------------------------------------------+---------------------------------------------------------+
| ``electron/update-notes.js``                     | Fetches release notes from GitHub and converts HTML to  |
|                                                  | markdown.                                               |
+--------------------------------------------------+---------------------------------------------------------+
| ``public/js/bootstrap.js``                       | The engine: loads mods, defines ``ModAPI``.             |
+--------------------------------------------------+---------------------------------------------------------+
| ``public/js/site.js``                            | The bare site: top bar plus blank content.              |
+--------------------------------------------------+---------------------------------------------------------+
| ``public/js/mods.js``                            | Fallback mod manifest registry.                         |
+--------------------------------------------------+---------------------------------------------------------+
| ``mods/core/``                                   | Core, the only mod kept in the repository and the only  |
|                                                  | one packaged into the app.                              |
+--------------------------------------------------+---------------------------------------------------------+
| ``.dev-data/``                                   | Settings, mod data and caches of development runs       |
|                                                  | (git-ignored).                                          |
+--------------------------------------------------+---------------------------------------------------------+
| ``build/evs-sign.js``                            | afterSign hook that VMP-signs Windows builds.           |
+--------------------------------------------------+---------------------------------------------------------+
| ``index`` branch                                 | The mod index: ``index.json`` and                       |
|                                                  | ``mods/<id>-<version>.zip``. Generated, never edited by |
|                                                  | hand.                                                   |
+--------------------------------------------------+---------------------------------------------------------+
| ``docs`` branch                                  | This site, published by GitHub Pages: the docs          |
|                                                  | (``index.html``) and the mod site                       |
|                                                  | (``mods/index.html``).                                  |
+--------------------------------------------------+---------------------------------------------------------+
| ``src-tauri/``, ``scripts/``                     | The retired Tauri backend (last used in v1.2.1) and     |
|                                                  | helper scripts.                                         |
+--------------------------------------------------+---------------------------------------------------------+

Releases and CI
---------------

#. Set the same version in ``package.json`` and the tag. The workflow refuses a tag that does not match.
#. Push a ``v*`` tag. GitHub Actions runs the tests, then builds Windows (NSIS) and Linux (AppImage, deb,
   rpm).
#. Packages are attached to a draft release. Write the notes in markdown (kept in
   ``release-notes/v<version>.md``), then publish it. Users are offered the update only after that.

Windows builds are VMP-signed through castLabs EVS in the ``afterSign`` hook, which needs the
``EVS_ACCOUNT_NAME`` and ``EVS_PASSWD`` repository secrets. Builds are not Authenticode-signed yet, so Windows
SmartScreen may warn on first run. On Linux, a newly installed Widevine component needs a restart, so the app
restarts itself once after installing it.

Mods are published separately; see :doc:`mod-index`.
