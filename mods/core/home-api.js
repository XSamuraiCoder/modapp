/**
 * Home API: how mods put cards on Core's Home page. Defined by Core (like settings-api.js), so it loads
 * before any mod script. script.js draws the cards.
 *
 *   ModAPI.registerHomeWidget({ id, title, icon, wide, render }) -> { refresh() }
 *     render(container) fills the card. It runs each time Home is shown and after refresh(), may be async,
 *                       and gets an empty element every time. Return false to hide the card.
 *     title / icon      the card's heading
 *     wide: true        the card spans the whole row
 *
 *   ModAPI.openTab(id)     switches to a tab
 *   ModAPI.openWidget(id)  clicks a topbar widget's button (so it closes the panel if it is already open)
 */
(function () {
  'use strict';

  const widgets = new Map(); // "<mod>/<id>" -> entry
  const changed = () => document.dispatchEvent(new CustomEvent('mods:home-widgets-changed'));

  function registerHomeWidget({ id, title, icon, wide, render } = {}) {
    if (!id || typeof render !== 'function') {
      console.warn('[home] registerHomeWidget needs an id and a render(container) function.');
      return { refresh() {} };
    }
    const owner = window.ModAPI.modId;
    const key = `${owner}/${id}`;
    const entry = { key, id, title: title || id, icon: icon || 'widgets', wide: !!wide, render, source: owner };
    // Take the card back out if the mod that registered it is unloaded.
    window.ModAPI.onUnload?.(() => {
      if (widgets.get(key) !== entry) return;
      widgets.delete(key);
      changed();
    });
    widgets.set(key, entry);
    changed();
    return {
      refresh() {
        if (widgets.get(key) !== entry) return;
        document.dispatchEvent(new CustomEvent('mods:home-widget-refresh', { detail: { key } }));
      },
    };
  }

  function openTab(id) {
    document.querySelector(`.tab[data-id="${CSS.escape(id)}"]`)?.click();
  }

  function openWidget(id) {
    // The topbar's buttons are in the same order as the registered widgets.
    const index = [...window.ModAPI._widgets.keys()].indexOf(id);
    if (index >= 0) document.querySelectorAll('.widget-bar > button')[index]?.click();
  }

  Object.assign(window.ModAPI, {
    registerHomeWidget,
    getHomeWidgets: () => [...widgets.values()],
    openTab,
    openWidget,
  });
})();
