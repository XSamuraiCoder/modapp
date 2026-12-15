ModAPI
======

Every mod script runs with a global ``ModAPI``.

::

   ModAPI.registerTab({
     id: 'my-tab', label: 'My Tab', icon: 'star',   // Material Symbols Outlined name
     fullBleed: true,                                // no padding or max-width, fills the height
     render(container) { container.textContent = 'Hello'; },
   });

   ModAPI.registerWidget({
     id: 'my-widget', label: 'My Widget', icon: 'bolt',
     center: false, draggable: true, overlay: false,
     width: '420px', height: null, noChrome: false,
     mount(container, close) { container.textContent = 'In a panel'; },
   });

   ModAPI.overrideTab('my-tab', (container) => { /* replace how a tab renders */ });
   ModAPI.onTabActivate('my-tab', (container) => { /* layer something on top */ });
   ModAPI.setIdentity({ title: 'My App', icon: '★' });
   ModAPI.registerSettingsSection({ id: 'mine', label: 'Mine', icon: 'tune', render(container) {} });
   ModAPI.setMarkdown(element, markdownText);   // safe markdown into an element

- ``render`` runs once, the first time a tab opens. After that the view is shown and hidden.
- ``overlay: true`` dims the page and closes on click-outside or Esc. ``center`` plus ``overlay`` gives a
  settings-dialog look.
- The last mod to call ``setIdentity`` wins. ``icon`` may be text, an http or file URL, or a data image URL.
- A settings section can set ``width`` and ``height``; the Settings window resizes to them while it is open.
- ``ModAPI.renderMarkdown(text)`` returns escaped HTML. Links are limited to http, https and mailto and open
  in the system browser.
- ``window.Icon(name, { size, color, title })`` builds a Material Symbols icon element.

Home widgets
------------

Core adds cards to the Home page::

   const home = ModAPI.registerHomeWidget?.({
     id: 'my-card', title: 'My Mod', icon: 'star',
     wide: false,                    // true: the card spans the row
     render(container) {},           // may be async; return false to hide the card
   });
   home?.refresh();                  // when what it shows has changed

   ModAPI.openTab('my-tab');
   ModAPI.openWidget('my-widget');

Core styles the classes ``home-row`` (with ``home-row-main`` and ``home-row-sub``), ``home-note``,
``home-actions``, ``home-btn`` and ``home-input``.
