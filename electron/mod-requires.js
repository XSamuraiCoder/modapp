// What a mod needs, from its mod.json:
//   "requires":     { "engine": "3.9.3" }   the oldest modapp it works with ("minApp" is the older spelling)
//   "dependencies": { "core": "1.2.1" }     other mods, each with the oldest version that will do
// A dependency that isn't in the mod index says where to get it (a GitHub repository or a .zip, https only):
//   "dependencies": { "shared": { "version": "1.0.0", "url": "https://github.com/me/shared" } }
'use strict';

const { MOD_ID_PATTERN } = require('./mod-manager');

const VERSION = /^\d+\.\d+\.\d+$/;

const requiredEngine = (manifest) => {
  const value = manifest?.requires?.engine || manifest?.minApp;
  return VERSION.test(value || '') ? value : '';
};

// Always { id: { version, url } }, url being '' when the mod is expected to be in the index.
const dependencies = (manifest) => Object.fromEntries(Object.entries(
  manifest?.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {},
).map(([id, value]) => {
  const { version, url } = typeof value === 'string' ? { version: value } : value || {};
  return [id, { version, url: typeof url === 'string' && /^https:\/\//i.test(url) && url.length <= 500 ? url : '' }];
}).filter(([id, { version }]) => MOD_ID_PATTERN.test(id) && VERSION.test(version || '')).slice(0, 20));

// Turns off (with the reason in `blocked`) every mod whose needs aren't met, including those that depend on
// one, and returns the list in load order: a mod's dependencies come before it. Core is never turned off.
function resolve(mods, appVersion, compare) {
  const byId = new Map(mods.map((mod) => [mod.id, mod]));
  const problem = (mod) => {
    const engine = requiredEngine(mod);
    if (engine && compare(appVersion, engine) < 0) return `Needs modapp ${engine} or newer`;
    for (const [id, { version }] of Object.entries(dependencies(mod))) {
      const needed = byId.get(id);
      if (!needed) return `Needs the ${id} mod`;
      if (compare(needed.version || '0', version) < 0) return `Needs ${needed.name || id} ${version} or newer`;
      if (!needed.enabled) return `Needs ${needed.name || id}, which is off`;
    }
    return '';
  };
  // Repeats so that turning one mod off reaches the mods that depend on it.
  for (let changed = true; changed;) {
    changed = false;
    for (const mod of mods) {
      if (mod.core || mod.blocked) continue;
      const blocked = problem(mod);
      if (!blocked) continue;
      Object.assign(mod, { blocked, enabled: false });
      changed = true;
    }
  }
  const ordered = [];
  const seen = new Set();
  const add = (mod) => {
    if (!mod || seen.has(mod.id)) return; // also stops a circle of dependencies
    seen.add(mod.id);
    for (const id of Object.keys(dependencies(mod))) add(byId.get(id));
    ordered.push(mod);
  };
  mods.forEach(add);
  return ordered;
}

module.exports = { requiredEngine, dependencies, resolve };
