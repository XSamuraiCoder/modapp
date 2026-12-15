Changelog
=========

3.9.4 (Dec 14)
--------------

Mods can change the app icon, and a new icon ships with the app. ``mod.json`` gains ``requires`` and
``dependencies``. Updating a mod no longer asks to replace it unless it wants new permissions, and Core is
updated last.

3.9.2 (Dec 13)
--------------

``icon.png`` as a mod's picture; simple symbols back on the tabs.

3.9.0 (Dec 13)
--------------

Home widgets, mod icons, new Mods and Download tabs, smart refresh, one theme everywhere, and Core updates from the index.

3.7.1 (Nov 29)
--------------

Linux ``tar.gz`` builds for distros without deb or rpm, the ``install.sh`` one-line installer, and in-app updates for tar.gz installs.

3.7.0 (Nov 29)
--------------

Only Core ships with the app; the other mods move to the mod index, with Get mods in Settings and on the home page, updates, the `mod site <https://xsamuraicoder.github.io/modapp/mods/>`__ and ``modapp://install`` links. Chrome-style site permissions (local network and apps on this device, sensors, fonts, sound, pop-ups, JavaScript, images, automatic downloads and more). Music: downloads from YouTube, SoundCloud, Bandcamp, Deezer, Apple Music and more through yt-dlp, and a working in-app Spotify sign-in.

3.6.0 (Nov 28)
--------------

Rebuilt IDE on Monaco. Browser downloads, site permissions and device pickers.

3.5.1 (Nov 28)
--------------

Browser sign-in fixes: sign-in pages in an in-app popup, Google sign-in.

3.5.0 (Nov 27)
--------------

New Music mod (playlists, system media controls, spotDL downloads). Browser new tab page, in-app popups, live reload.

3.4.0 (Oct 22)
--------------

macOS builds (Apple Silicon and Intel). Terminal improvements.

3.3.0 (Oct 11)
--------------

Music playback runs on a queue.

3.2.0 (Oct 6)
-------------

Install mods from a zip, folder, zip URL or GitHub repository. Drag and drop to install and reorder. Delete mods. Core always loads first. Bigger Mods tab.

3.1.1 (Oct 6)
-------------

Opening Settings no longer hides the browser webview; audio and video keep playing.

3.1.0 (Oct 6)
-------------

Menu bar replaced by a right-click menu. One PNG icon for all platforms. Linux restarts once after installing Widevine.

3.0.1 (Oct 6)
-------------

Update pop-up can be turned off. Bundled mods live in the writable data folder.

3.0.0 (Oct 5)
-------------

Security fixes V1 to V9. Login removed. Mods must use their assigned ids for permission calls. Electron 44.5.1.

2.2.0 (Oct 4)
-------------

In-app update dialog with markdown release notes.

2.1.0 (Oct 4)
-------------

Browser tabs with sleeping tabs. New Notes mod. New Browser and Music layouts.

2.0.0 (Oct 3)
-------------

Moved from Tauri to Electron. Widevine DRM, electron-updater, automated releases.

1.2.1 (Sep 25)
--------------

Updater wired into the UI. Packages no longer ship an empty mods folder.

1.2.0 (Sep 25)
--------------

Theme presets and per-variable colors. Login leftovers removed.

1.1.0 (Sep 24)
--------------

Calendar mod.

1.0.0 (Sep 18)
--------------

First release, built on Tauri.
