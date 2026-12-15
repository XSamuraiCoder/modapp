modapp documentation
====================

A lightweight Electron desktop app whose engine is genuinely bare: a top bar and an empty page. Everything you
see, from the Home tab to the browser, is a mod.

The app loads its pages from local files; there is no web server. It is built in layers:

============  ====================================================================
Engine        ``bootstrap.js`` loads the enabled mods and exposes ``ModAPI``.
Shell         ``site.js`` draws the top bar and an empty content area.
Mods          Register tabs, widgets and Home cards, and call native APIs through
              permissions.
============  ====================================================================

Only **Core** (the Home page and Settings) ships with the app. Other mods are installed from the
:doc:`mod index <mod-index>`.

.. toctree::
   :maxdepth: 2
   :caption: Using modapp

   install
   managing-mods
   the-mods
   site-permissions
   updates

.. toctree::
   :maxdepth: 2
   :caption: Writing mods

   writing-mods
   modapi
   native-apis
   mod-index

.. toctree::
   :maxdepth: 2
   :caption: The project

   development
   security
   changelog
