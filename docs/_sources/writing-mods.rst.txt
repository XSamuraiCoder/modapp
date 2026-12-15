Writing a mod
=============

Create ``mods/<your-mod-id>/`` with a ``mod.json``. The id is the folder name: letters, digits, ``_`` and
``-``, up to 64 characters.

::

   {
     "name": "My Mod",
     "version": "1.0.0",
     "author": "you",
     "description": "What it does",
     "enabledByDefault": true,
     "apis": ["api.js"],
     "styles": ["style.css"],
     "scripts": ["script.js"],
     "permissions": ["net.fetch", "notifications.send"]
   }

+-----------------+------------------------------------------------------------------------------------------+
| Field           | Meaning                                                                                  |
+=================+==========================================================================================+
| ``apis``        | Scripts loaded first, for every enabled mod, so other mods can use what they define.     |
+-----------------+------------------------------------------------------------------------------------------+
| ``styles``      | Stylesheets, added after all ``apis`` have loaded.                                       |
+-----------------+------------------------------------------------------------------------------------------+
| ``scripts``     | Loaded one after another in the load order, core first, so a mod can rely on earlier     |
|                 | mods having run.                                                                         |
+-----------------+------------------------------------------------------------------------------------------+
| ``permissions`` | Native capabilities the mod may use (see below). Without a permission the call is        |
|                 | refused. Must be a list of strings.                                                      |
+-----------------+------------------------------------------------------------------------------------------+

Asset paths must stay inside the mod's own folder: no absolute paths, no schemes or drive letters, and no
``..`` segments. See `Icons`_ for the mod's picture. To share a mod, zip the folder or push it to a GitHub repository with ``mod.json`` at the top; official
mods go in ``mods/`` and are published to the index.

**Scope:** mod scripts are plain script tags that share one global scope. A top-level ``const`` or ``let``
with the same name in two mods (for example ``MOD_ID``) is a SyntaxError that stops the second script
entirely. Wrap each script in an ``(function () { ... })();`` block.


Icons
-----

::

   "icon": "music_note",
   "iconFile": "icon.svg",
   "color": "#c065d8"

``icon`` is a Material Symbols name, used for tabs, buttons and Home cards. For your own picture in **Settings,
Mods** and **Get mods**, put ``icon.png`` in the mod's folder or name another image with ``iconFile`` (SVG, PNG,
WebP or JPEG). It may be up to 256 KB once installed; keep it under 64 KB to have it show in Get mods.
``color`` tints the mod's card. ``"minApp": "3.9.0"`` stops older apps from installing a mod they can't run.

Theme
-----

Style your mod with the theme's variables so it follows the user's colours: ``--bg``, ``--panel``, ``--panel-2``,
``--border``, ``--text``, ``--muted``, ``--accent``, ``--on-accent``, ``--warm``, ``--danger``, ``--ok``,
``--scrim`` and ``--blur``.
