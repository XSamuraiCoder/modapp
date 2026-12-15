Native APIs and permissions
===========================

Desktop mods reach the operating system through ``ModAPI.native``. Each call runs as the mod that made it, and
the main process checks that mod's manifest before doing anything.

+-------------------------------------+-----------------------------------+-----------------------------------+
| API                                 | Permission                        | Notes                             |
+=====================================+===================================+===================================+
| ``fs``: ``ensureDir``,              | none                              | Relative paths inside the mod's   |
| ``readFile``, ``readBytes``,        |                                   | own data folder only, so no       |
| ``writeFile``, ``writeBytes``,      |                                   | permission is needed. Absolute    |
| ``readDir``, ``exists``,            |                                   | paths and ``..`` are rejected,    |
| ``resolvePath``, ``toFileUrl``,     |                                   | symlinks are resolved, 4 GiB      |
| ``removeFile``, ``removeDir``,      |                                   | quota per mod, reads capped at    |
| ``move``                            |                                   | 256 MiB. Older manifests may      |
|                                     |                                   | still list ``fs.*`` names; they   |
|                                     |                                   | are accepted and ignored.         |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``shell.run(command, cwd)``         | ``shell.run``                     | Runs through the system shell, in |
|                                     |                                   | a folder inside the mod's data    |
|                                     |                                   | folder. 30 second timeout, 1 MiB  |
|                                     |                                   | of output.                        |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``net.fetch(url)``                  | ``net.fetch``                     | Fetches from the main process,    |
|                                     |                                   | text only, 1 MiB. Redirects are   |
|                                     |                                   | followed and every hop must be a  |
|                                     |                                   | public address. Used by the       |
|                                     |                                   | Calendar for ICS feeds and by     |
|                                     |                                   | Music for Deezer and Apple Music  |
|                                     |                                   | track lists.                      |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``notifications.send(title, body)`` | ``notifications.send``            | Native desktop notification. At   |
|                                     |                                   | most 10 a minute per mod.         |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``dialog``: ``pickFolder``,         | ``dialog.pick``                   | Cancelling resolves to null or an |
| ``pickFiles``, ``pickSaveFile``     |                                   | empty list.                       |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``pty``: ``shells``, ``open``,      | ``pty.access``                    | Real pseudo-terminals through     |
| ``write``, ``resize``               |                                   | node-pty. ``open`` returns        |
|                                     |                                   | ``{ session, label, close }``. Up |
|                                     |                                   | to 16 sessions per mod.           |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``webview``                         | ``webview.access``                | Embedded pages, http and https    |
|                                     |                                   | only. Each mod gets its own       |
|                                     |                                   | cookie partition.                 |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``settings``: ``read``, ``write``   | ``settings.read``,                | App settings, used by Core.       |
|                                     | ``settings.write``                |                                   |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``mods``: ``list``, ``toggle``      | ``mods.toggle`` to toggle         | Enable or disable a mod.          |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``electronAPI.forMod(id).mods``:    | ``mods.manage``                   | Used by Core's Mods panel.        |
| ``install``, ``installPath``,       |                                   | ``index(force)`` returns the mod  |
| ``installUrl``, ``index``,          |                                   | index with each mod's state       |
| ``installFromIndex``, ``openSite``, |                                   | (``available``, ``installed``,    |
| ``remove``, ``reorder``             |                                   | ``update``). Installs and deletes |
|                                     |                                   | are confirmed in a native dialog, |
|                                     |                                   | so a mod cannot change what is    |
|                                     |                                   | installed silently.               |
+-------------------------------------+-----------------------------------+-----------------------------------+
| ``sitePermissions``, ``downloads``  | ``site.permissions``,             | Read and change per-site          |
|                                     | ``downloads``                     | settings, clear site data; list   |
|                                     |                                   | and control downloads. Used by    |
|                                     |                                   | the Browser.                      |
+-------------------------------------+-----------------------------------+-----------------------------------+

::

   const fs = ModAPI.native.fs;
   await fs.writeFile('notes/today.txt', 'hello');
   const text = await fs.readFile('notes/today.txt');

   const term = await ModAPI.native.pty.open({ cols: 80, rows: 24,
     onData: (chunk) => console.log(chunk), onExit: (code) => console.log(code) });
   await term.close();

The preload bridge also exposes ``electronAPI.openExternal(url)`` (http, https, mailto) and
``electronAPI.onUpdateProgress(callback)``, which returns an unsubscribe function.

App icon
--------

With ``app.icon`` (modapp 3.9.4 and newer), a mod can change the icon in the top bar, window, dock and Linux app
menu. It lasts while that mod is installed and on. Windows shortcuts keep their own icon.

::

   await ModAPI.native.appIcon?.set(canvas.toDataURL('image/png')); // square, 64 to 1024 px
   await ModAPI.native.appIcon?.reset();
   const { custom, dataUrl } = await ModAPI.native.appIcon?.get();

Folders the user picks
----------------------

With ``workspace.access``, ``ModAPI.native.workspace`` lets the user pick folders and the mod work inside them:
``pick``, ``list``, ``forget``, ``readDir``, ``stat``, ``readFile``, ``writeFile``, ``mkdir``, ``rename``,
``copy``, ``delete`` (to the trash), ``reveal``, ``search``, ``watch`` and ``git``.

Separate web sessions
---------------------

A mod needing one login per account declares ``"webviewPartitions": ["persist:msg-"]`` and passes the full name
to ``webview.authorize``. ``webview.browser_session`` shares the Browser's sign-ins.
