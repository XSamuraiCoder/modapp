Updates
=======

App updates and mod updates are separate.

Mods
----

Most changes arrive as mod updates, Core included. **Settings, Mods, Get mods** shows **Update** when the index
has a newer version; press **Refresh** to check now. Updating Core reloads the window. GitHub caches the index
for about five minutes.

The app
-------

A new app version is published only when the app itself has to change, such as for new mod APIs.

modapp updates itself with ``electron-updater`` from published GitHub releases (drafts are never offered).

- On startup, and from **Settings, Updates**, an in-app dialog shows the version change, date and the release
  notes rendered as markdown.
- **Install and restart** downloads with a progress bar, then restarts. **Later** closes the dialog; **View on
  GitHub** opens the release page.
- The startup pop-up can be switched off (**Show update pop-up**). A small notice then appears in the
  bottom-right corner, and also after you pick **Later**. Click it to reopen the dialog.
- Release notes come from the GitHub release body for tag ``v<version>``. If GitHub is unreachable, the
  updater's own text is used.
