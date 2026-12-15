Managing mods
=============

**Settings, Mods** shows your installed mods with their icons, switches, load order and delete controls, and a search box. Core is always first and
cannot be moved, disabled or deleted. Changes apply when you close Settings, which reloads the app.

Below it, **Get mods** lists the :doc:`mod index <mod-index>`: **Install** for mods you don't have, **Update** when
the index has a newer version (**Update all** for several), **Refresh** and **Mod site**. A fresh install,
with only Core, shows the same list on the home page; mods installed there load straight away.

**Install from file or link…** opens a pop-up with three sources:

+----------+-------------------------------------------------------------------------------------------------+
| Source   | Accepts                                                                                         |
+==========+=================================================================================================+
| Zip file | A ``.zip`` with ``mod.json`` at the top, or zipped as a single folder.                          |
+----------+-------------------------------------------------------------------------------------------------+
| Folder   | A folder that contains ``mod.json``.                                                            |
+----------+-------------------------------------------------------------------------------------------------+
| Zip URL  | An https link to a ``.zip``, or a GitHub repository: ``owner/repo``, ``github.com/owner/repo``, |
|          | ``/tree/<branch>`` or ``/releases/tag/<tag>``. For GitHub the mod must be at the top of the     |
|          | repository. Links to private network addresses are refused.                                     |
+----------+-------------------------------------------------------------------------------------------------+

- You can also drop a ``.zip`` or a folder onto the Mods panel, and drag rows (or use the arrows) to change
  the load order. New mods go to the end.
- The id is the folder name (the zip's file name for a flat zip, the repository name for GitHub). ``core`` is
  reserved.
- Installs show a native confirmation with the name, author, source and requested permissions. Installing over
  an existing id replaces it and keeps its saved data.
- **Update** and **Update all** don't ask again, unless the new version wants more permissions. Core is updated
  last, because updating it reloads the window.
- A mod's :doc:`dependencies <writing-mods>` are installed with it.
- Zips are unpacked to a temporary folder first. Entries that escape the folder are rejected, symlinks are
  skipped, and mods over 256 MB or 5,000 files are refused.
- Deleting removes the mod's folder and keeps its data. Install it again from Get mods whenever you like.

========================================= ==================================================
In ``userData``                           What it holds
========================================= ==================================================
``mods/<id>/``                            The installed mods.
``mods/.settings.json``, ``.config.json`` App settings, and which mods are on or off.
``mods/.order.json``                      The load order (Core is implicit).
``mod-data/<id>/``                        Files a mod saved. The only place a mod can write.
========================================= ==================================================
