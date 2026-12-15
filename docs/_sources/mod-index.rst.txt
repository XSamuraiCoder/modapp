Mod index and modapp:// links
=============================

The mod index lives on the repository's ``index`` branch and is read from
``https://raw.githubusercontent.com/XSamuraiCoder/modapp/index/index.json``:

::

   {
     "version": 1,
     "updated": "2026-11-30T02:20:10.578Z",
     "mods": [
       { "id": "notes", "name": "Notes", "version": "1.1.0", "author": "modapp",
         "description": "A floating notepad with tabs.", "icon": "sticky_note_2",
         "permissions": ["fs.read", "fs.write"],
         "file": "mods/notes-1.1.0.zip", "size": 5162, "sha256": "…" }
     ]
   }

- ``file`` is relative to ``index.json`` and must be on the same host. The app downloads it, checks the
  ``size`` and ``sha256``, and installs it under the index's ``id`` through the usual confirmation dialog
  listing the mod's permissions.
- A mod shows **Update** when the index's ``version`` is newer than the installed ``mod.json`` version, so
  bump ``version`` whenever you change a mod.
- The index is cached for five minutes; **Refresh** fetches it again. ``MODAPP_MOD_INDEX=<url>`` points the
  app at another index.

Publishing
~~~~~~~~~~

::

   npm run publish:mods                    # every published mod you have changed
   npm run publish:mods -- files           # just these; naming a new mod adds it
   npm run publish:mods -- --remove notes  # take one out of the index

The build starts from what is already on the branch, so a mod missing from your ``mods/`` folder stays
published. A changed mod whose version you didn't raise gets its patch number bumped.

modapp:// links
~~~~~~~~~~~~~~~

The installed app registers the ``modapp`` scheme. ``modapp://install/<id>`` (or ``modapp://install?id=<id>``)
opens modapp, or the window that is already running, and installs that mod from the index after you confirm.
Links name an index id, never a download address, so a web page can't point the app at arbitrary code. The
`mod site <https://xsamuraicoder.github.io/modapp/mods/>`__ uses these links for its Install buttons.

Development runs leave the scheme alone, so they never take links away from an installed copy.
``MODAPP_PROTOCOL_DEV=1 npm start`` registers the checkout instead, for testing links.
