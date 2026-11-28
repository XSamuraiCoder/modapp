/**
 * IDE extensions: .vsix files, used declaratively. A .vsix is a zip; installing one extracts its files into
 * this mod's data folder (extensions/<publisher.name-version>/) and records it in extensions.json. Only what
 * an extension *declares* is used, never its code:
 *   - color themes      -> Monaco editor theme + the IDE's own colors (CSS variables)
 *   - file icon themes  -> icons in the explorer and tabs (image files or icon fonts)
 *   - snippets          -> completion items
 *   - languages         -> file associations, comments, brackets, auto-closing pairs (no TextMate grammars)
 * Built-in themes: Dark Modern, Light Modern, High Contrast.
 */
(function () {
  'use strict';

  const native = () => window.ModAPI.native;
  const REGISTRY = 'extensions.json';
  const SKIP_EXT = /\.(js|mjs|cjs|ts|map|node|wasm|exe|dll|so|dylib)$/i;
  const MAX_TOTAL = 200 * 1024 * 1024;

  // ------------------------------------------------------------------ zip reader
  // Enough of the zip format for .vsix files: stored (0) and deflated (8) entries, no zip64 / encryption.
  async function readZip(arrayBuffer) {
    const dv = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip / .vsix file');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const decoder = new TextDecoder();
    const entries = new Map();
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('damaged .vsix (central directory)');
      const flags = dv.getUint16(p + 8, true);
      const method = dv.getUint16(p + 10, true);
      const compressed = dv.getUint32(p + 20, true);
      const size = dv.getUint32(p + 24, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      let name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      if (/%[0-9A-Fa-f]{2}/.test(name)) { try { name = decodeURIComponent(name); } catch { /* keep */ } }
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;
      if (flags & 1) throw new Error('encrypted .vsix files are not supported');
      entries.set(name, { method, compressed, size, local });
    }
    async function read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const lNameLen = dv.getUint16(e.local + 26, true);
      const lExtraLen = dv.getUint16(e.local + 28, true);
      const start = e.local + 30 + lNameLen + lExtraLen;
      const data = bytes.subarray(start, start + e.compressed);
      if (e.method === 0) return data;
      if (e.method !== 8) throw new Error(`unsupported compression in ${name}`);
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return { names: [...entries.keys()], size: (n) => entries.get(n)?.size || 0, read };
  }

  // ------------------------------------------------------------------ JSONC
  // VS Code's JSON files allow comments and trailing commas.
  function parseJsonc(text) {
    let out = '';
    let i = 0;
    let inString = false;
    while (i < text.length) {
      const c = text[i];
      if (inString) {
        out += c;
        if (c === '\\') { out += text[i + 1] || ''; i += 2; continue; }
        if (c === '"') inString = false;
        i++;
        continue;
      }
      if (c === '"') { inString = true; out += c; i++; continue; }
      if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
      if (c === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
      out += c;
      i++;
    }
    out = out.replace(/,(\s*[}\]])/g, '$1');
    return JSON.parse(out.charCodeAt(0) === 0xfeff ? out.slice(1) : out);
  }

  const joinPath = (...parts) => parts.join('/').replace(/\/+/g, '/').replace(/\/\.\//g, '/');
  function normalize(p) {
    const out = [];
    for (const part of String(p).replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return out.join('/');
  }
  const dirOf = (p) => p.split('/').slice(0, -1).join('/');

  // ------------------------------------------------------------------ registry
  let registry = null;
  async function loadRegistry() {
    if (registry) return registry;
    try { registry = JSON.parse(await native().fs.readFile(REGISTRY)); } catch { registry = []; }
    if (!Array.isArray(registry)) registry = [];
    return registry;
  }
  const saveRegistry = () => native().fs.writeFile(REGISTRY, JSON.stringify(registry, null, 2));

  // Install from a File (file picker / drag and drop). Returns the registry entry.
  async function install(file, onProgress) {
    const zip = await readZip(await file.arrayBuffer());
    const pkgBytes = await zip.read('extension/package.json');
    if (!pkgBytes) throw new Error('this .vsix has no extension/package.json');
    const pkg = parseJsonc(new TextDecoder().decode(pkgBytes));
    if (!pkg.name || !pkg.publisher) throw new Error('this .vsix has no name/publisher');
    const id = `${pkg.publisher}.${pkg.name}`.toLowerCase();
    const version = String(pkg.version || '0.0.0');
    const dir = `extensions/${id.replace(/[^a-z0-9._-]/g, '_')}-${version.replace(/[^0-9A-Za-z.+-]/g, '_')}`;
    const files = zip.names.filter((n) => n.startsWith('extension/') && !n.includes('/node_modules/') && !SKIP_EXT.test(n));
    const total = files.reduce((s, n) => s + zip.size(n), 0);
    if (total > MAX_TOTAL) throw new Error('this extension is too large');
    await loadRegistry();
    const old = registry.find((e) => e.id === id);
    if (old) await removeFiles(old);
    await native().fs.ensureDir(dir);
    let done = 0;
    for (const name of files) {
      const rel = normalize(name.slice('extension/'.length));
      if (!rel || rel.startsWith('..')) continue;
      const data = await zip.read(name);
      const target = joinPath(dir, rel);
      await native().fs.ensureDir(dirOf(target));
      await native().fs.writeBytes(target, data);
      done++;
      onProgress?.(done, files.length);
    }
    const c = pkg.contributes || {};
    const entry = {
      id,
      name: pkg.name,
      publisher: pkg.publisher,
      displayName: pkg.displayName || pkg.name,
      description: pkg.description || '',
      version,
      dir,
      icon: pkg.icon ? normalize(pkg.icon) : '',
      enabled: true,
      installedAt: Date.now(),
      contributes: {
        themes: (c.themes || []).map((t) => ({ id: t.id || t.label, label: t.label || t.id, uiTheme: t.uiTheme || 'vs-dark', path: normalize(t.path || '') })),
        iconThemes: (c.iconThemes || []).map((t) => ({ id: t.id, label: t.label || t.id, path: normalize(t.path || '') })),
        snippets: (c.snippets || []).map((s) => ({ language: s.language, path: normalize(s.path || '') })),
        languages: (c.languages || []).map((l) => ({
          id: l.id, extensions: l.extensions || [], filenames: l.filenames || [], aliases: l.aliases || [],
          configuration: l.configuration ? normalize(l.configuration) : '',
        })),
        grammars: (c.grammars || []).length,
        code: !!(pkg.main || pkg.browser),
      },
    };
    registry = registry.filter((e) => e.id !== id);
    registry.push(entry);
    await saveRegistry();
    return entry;
  }

  async function removeFiles(entry) {
    try { await native().fs.removeDir(entry.dir); } catch { /* already gone */ }
  }
  async function uninstall(id) {
    await loadRegistry();
    const entry = registry.find((e) => e.id === id);
    if (!entry) return;
    await removeFiles(entry);
    registry = registry.filter((e) => e.id !== id);
    await saveRegistry();
  }
  async function setEnabled(id, enabled) {
    await loadRegistry();
    const entry = registry.find((e) => e.id === id);
    if (entry) { entry.enabled = !!enabled; await saveRegistry(); }
  }
  const readExtFile = (entry, rel) => native().fs.readFile(joinPath(entry.dir, rel));
  const extFileUrl = (entry, rel) => native().fs.toFileUrl(joinPath(entry.dir, rel));

  // ------------------------------------------------------------------ themes
  // Workbench colors -> the IDE's CSS variables. Fallbacks are each base theme's defaults.
  const BASE_COLORS = {
    'vs-dark': {
      'editor.background': '#1f1f1f', 'editor.foreground': '#cccccc', 'sideBar.background': '#181818', 'activityBar.background': '#181818',
      'activityBar.foreground': '#d7d7d7', 'activityBar.inactiveForeground': '#868686', 'activityBarBadge.background': '#0078d4',
      'statusBar.background': '#181818', 'statusBar.foreground': '#cccccc', 'statusBar.border': '#2b2b2b', 'panel.background': '#181818',
      'panel.border': '#2b2b2b', 'sideBar.border': '#2b2b2b', 'tab.activeBackground': '#1f1f1f', 'tab.inactiveBackground': '#181818',
      'tab.activeForeground': '#ffffff', 'tab.inactiveForeground': '#9d9d9d', 'tab.border': '#2b2b2b', 'tab.activeBorderTop': '#0078d4',
      'editorGroupHeader.tabsBackground': '#181818', 'focusBorder': '#0078d4', 'foreground': '#cccccc', 'descriptionForeground': '#9d9d9d',
      'list.hoverBackground': '#2a2d2e', 'list.activeSelectionBackground': '#04395e', 'list.inactiveSelectionBackground': '#37373d',
      'input.background': '#313131', 'input.border': '#3c3c3c', 'input.foreground': '#cccccc', 'button.background': '#0078d4',
      'button.foreground': '#ffffff', 'badge.background': '#616161', 'sideBarSectionHeader.background': '#181818',
      'titleBar.activeBackground': '#181818', 'widget.shadow': '#0000005c', 'editorWidget.background': '#202020', 'menu.background': '#1f1f1f',
      'gitDecoration.modifiedResourceForeground': '#e2c08d', 'gitDecoration.untrackedResourceForeground': '#73c991',
      'gitDecoration.deletedResourceForeground': '#c74e39', 'errorForeground': '#f85149', 'editorWarning.foreground': '#cca700',
      'textLink.foreground': '#4daafc', 'scrollbarSlider.background': '#79797966',
    },
    vs: {
      'editor.background': '#ffffff', 'editor.foreground': '#3b3b3b', 'sideBar.background': '#f8f8f8', 'activityBar.background': '#f8f8f8',
      'activityBar.foreground': '#1f1f1f', 'activityBar.inactiveForeground': '#616161', 'activityBarBadge.background': '#005fb8',
      'statusBar.background': '#f8f8f8', 'statusBar.foreground': '#3b3b3b', 'statusBar.border': '#e5e5e5', 'panel.background': '#f8f8f8',
      'panel.border': '#e5e5e5', 'sideBar.border': '#e5e5e5', 'tab.activeBackground': '#ffffff', 'tab.inactiveBackground': '#f8f8f8',
      'tab.activeForeground': '#3b3b3b', 'tab.inactiveForeground': '#868686', 'tab.border': '#e5e5e5', 'tab.activeBorderTop': '#005fb8',
      'editorGroupHeader.tabsBackground': '#f8f8f8', 'focusBorder': '#005fb8', 'foreground': '#3b3b3b', 'descriptionForeground': '#717171',
      'list.hoverBackground': '#f2f2f2', 'list.activeSelectionBackground': '#e8e8e8', 'list.inactiveSelectionBackground': '#e4e6f1',
      'input.background': '#ffffff', 'input.border': '#cecece', 'input.foreground': '#3b3b3b', 'button.background': '#005fb8',
      'button.foreground': '#ffffff', 'badge.background': '#cccccc', 'sideBarSectionHeader.background': '#f8f8f8',
      'titleBar.activeBackground': '#f8f8f8', 'widget.shadow': '#00000029', 'editorWidget.background': '#f8f8f8', 'menu.background': '#ffffff',
      'gitDecoration.modifiedResourceForeground': '#895503', 'gitDecoration.untrackedResourceForeground': '#007100',
      'gitDecoration.deletedResourceForeground': '#ad0707', 'errorForeground': '#e51400', 'editorWarning.foreground': '#bf8803',
      'textLink.foreground': '#005fb8', 'scrollbarSlider.background': '#64646466',
    },
  };
  BASE_COLORS['hc-black'] = {
    ...BASE_COLORS['vs-dark'],
    'editor.background': '#000000', 'sideBar.background': '#000000', 'activityBar.background': '#000000', 'statusBar.background': '#000000',
    'panel.background': '#000000', 'tab.activeBackground': '#000000', 'tab.inactiveBackground': '#000000', 'editorGroupHeader.tabsBackground': '#000000',
    'focusBorder': '#f38518', 'sideBar.border': '#6fc3df', 'panel.border': '#6fc3df', 'tab.border': '#6fc3df', 'statusBar.border': '#6fc3df',
    'list.activeSelectionBackground': '#000000', 'list.hoverBackground': '#000000', 'foreground': '#ffffff', 'tab.activeBorderTop': '#f38518',
    'input.background': '#000000', 'input.border': '#6fc3df', 'button.background': '#000000',
  };
  BASE_COLORS['hc-light'] = BASE_COLORS.vs;

  const BUILTIN_THEMES = [
    { id: 'Default Dark Modern', label: 'Dark Modern', uiTheme: 'vs-dark', builtin: true },
    { id: 'Default Light Modern', label: 'Light Modern', uiTheme: 'vs', builtin: true },
    { id: 'Default High Contrast', label: 'Dark High Contrast', uiTheme: 'hc-black', builtin: true },
  ];

  async function themes() {
    await loadRegistry();
    const out = [...BUILTIN_THEMES];
    for (const e of registry) if (e.enabled) for (const t of e.contributes.themes) out.push({ ...t, ext: e.id, extName: e.displayName });
    return out;
  }
  async function iconThemes() {
    await loadRegistry();
    const out = [{ id: 'default', label: 'Default (codicons)', builtin: true }];
    for (const e of registry) if (e.enabled) for (const t of e.contributes.iconThemes) out.push({ ...t, ext: e.id, extName: e.displayName });
    return out;
  }

  // A VS Code theme file, with its "include" chain merged (parent first).
  async function loadThemeJson(entry, rel, depth = 0) {
    const json = parseJsonc(await readExtFile(entry, rel));
    let merged = { colors: {}, tokenColors: [], semanticTokenColors: {} };
    if (json.include && depth < 5) merged = await loadThemeJson(entry, normalize(joinPath(dirOf(rel), json.include)), depth + 1);
    Object.assign(merged.colors, json.colors || {});
    if (Array.isArray(json.tokenColors)) merged.tokenColors.push(...json.tokenColors);
    else if (typeof json.tokenColors === 'string' && /\.json$/i.test(json.tokenColors)) {
      try {
        const extra = parseJsonc(await readExtFile(entry, normalize(joinPath(dirOf(rel), json.tokenColors))));
        merged.tokenColors.push(...(Array.isArray(extra) ? extra : extra.tokenColors || []));
      } catch { /* missing */ }
    }
    if (json.type) merged.type = json.type;
    return merged;
  }

  // TextMate scopes -> Monaco's Monarch token names (approximate; Monaco doesn't run TextMate grammars).
  const SCOPE_MAP = [
    [/^comment/, ['comment']],
    [/^string\.regexp/, ['regexp']],
    [/^string/, ['string']],
    [/^constant\.character\.escape/, ['string.escape']],
    [/^constant\.numeric/, ['number']],
    [/^constant\.language/, ['keyword', 'constant']],
    [/^constant/, ['constant']],
    [/^keyword\.operator/, ['operator', 'delimiter']],
    [/^keyword/, ['keyword']],
    [/^storage\.type/, ['keyword', 'type']],
    [/^storage/, ['keyword']],
    [/^entity\.name\.type|^support\.type|^support\.class|^entity\.name\.class|^entity\.other\.inherited-class/, ['type', 'type.identifier']],
    [/^entity\.name\.tag/, ['tag']],
    [/^entity\.other\.attribute-name/, ['attribute.name']],
    [/^entity\.name\.function|^support\.function/, ['function', 'predefined']],
    [/^variable\.language/, ['variable.predefined', 'keyword']],
    [/^variable/, ['variable', 'identifier']],
    [/^support\.type\.property-name/, ['attribute.name', 'string.key']],
    [/^punctuation\.definition\.tag/, ['delimiter.html']],
    [/^punctuation/, ['delimiter']],
    [/^meta\.tag/, ['tag']],
    [/^markup\.heading/, ['keyword.md']],
    [/^invalid/, ['invalid']],
  ];
  const hex = (c) => {
    if (typeof c !== 'string') return null;
    let v = c.trim();
    if (!/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return null;
    if (v.length === 4 || v.length === 5) v = '#' + [...v.slice(1)].map((x) => x + x).join('');
    return v.toLowerCase();
  };

  function monacoThemeFrom(merged, uiTheme) {
    const base = uiTheme === 'vs' || uiTheme === 'hc-light' ? (uiTheme === 'hc-light' ? 'hc-light' : 'vs') : uiTheme === 'hc-black' ? 'hc-black' : 'vs-dark';
    const rules = [];
    const seen = new Map();
    for (const tc of merged.tokenColors) {
      const s = tc.settings || {};
      const fg = hex(s.foreground);
      if (!fg && !s.fontStyle) continue;
      if (!tc.scope) {
        if (fg) rules.push({ token: '', foreground: fg.slice(1, 7) });
        continue;
      }
      const scopes = Array.isArray(tc.scope) ? tc.scope : String(tc.scope).split(',');
      for (const raw of scopes) {
        const scope = raw.trim().split(/\s+/).pop(); // the most specific part of a selector
        for (const [re, tokens] of SCOPE_MAP) {
          if (!re.test(scope)) continue;
          for (const token of tokens) {
            const rule = { token };
            if (fg) rule.foreground = fg.slice(1, 7);
            if (s.fontStyle !== undefined) rule.fontStyle = String(s.fontStyle);
            seen.set(token, rule); // later, more specific entries win
          }
          break;
        }
      }
    }
    rules.push(...seen.values());
    const colors = {};
    for (const [k, v] of Object.entries(merged.colors)) { const h = hex(v); if (h) colors[k] = h; }
    return { base, inherit: true, rules, colors };
  }

  function cssVarsFrom(colors, uiTheme) {
    const base = BASE_COLORS[uiTheme] || BASE_COLORS['vs-dark'];
    const c = (k, ...fallbacks) => {
      for (const key of [k, ...fallbacks]) { const v = hex(colors[key]) || hex(base[key]); if (v) return v; }
      return 'transparent';
    };
    return {
      '--ide-bg': c('editor.background'),
      '--ide-fg': c('foreground', 'editor.foreground'),
      '--ide-editor-fg': c('editor.foreground', 'foreground'),
      '--ide-muted': c('descriptionForeground', 'tab.inactiveForeground'),
      '--ide-sidebar': c('sideBar.background'),
      '--ide-sidebar-fg': c('sideBar.foreground', 'foreground'),
      '--ide-section': c('sideBarSectionHeader.background', 'sideBar.background'),
      '--ide-activity': c('activityBar.background'),
      '--ide-activity-fg': c('activityBar.foreground'),
      '--ide-activity-muted': c('activityBar.inactiveForeground'),
      '--ide-badge': c('activityBarBadge.background', 'button.background'),
      '--ide-border': c('sideBar.border', 'panel.border', 'tab.border'),
      '--ide-tabs': c('editorGroupHeader.tabsBackground', 'tab.inactiveBackground'),
      '--ide-tab': c('tab.inactiveBackground'),
      '--ide-tab-active': c('tab.activeBackground', 'editor.background'),
      '--ide-tab-fg': c('tab.inactiveForeground'),
      '--ide-tab-active-fg': c('tab.activeForeground'),
      '--ide-tab-border-top': c('tab.activeBorderTop', 'focusBorder'),
      '--ide-panel': c('panel.background', 'sideBar.background'),
      '--ide-status': c('statusBar.background'),
      '--ide-status-fg': c('statusBar.foreground'),
      '--ide-status-border': c('statusBar.border', 'panel.border'),
      '--ide-focus': c('focusBorder'),
      '--ide-hover': c('list.hoverBackground'),
      '--ide-selected': c('list.activeSelectionBackground'),
      '--ide-selected-inactive': c('list.inactiveSelectionBackground'),
      '--ide-input': c('input.background'),
      '--ide-input-border': c('input.border', 'panel.border'),
      '--ide-input-fg': c('input.foreground', 'foreground'),
      '--ide-button': c('button.background'),
      '--ide-button-fg': c('button.foreground'),
      '--ide-widget': c('editorWidget.background', 'menu.background'),
      '--ide-shadow': c('widget.shadow'),
      '--ide-modified': c('gitDecoration.modifiedResourceForeground'),
      '--ide-untracked': c('gitDecoration.untrackedResourceForeground'),
      '--ide-deleted': c('gitDecoration.deletedResourceForeground'),
      '--ide-error': c('errorForeground', 'editorError.foreground'),
      '--ide-warning': c('editorWarning.foreground'),
      '--ide-link': c('textLink.foreground', 'focusBorder'),
      '--ide-scrollbar': c('scrollbarSlider.background'),
    };
  }

  // Applies a theme by id to Monaco and returns the CSS variables for the IDE root.
  async function applyTheme(monaco, themeId) {
    const all = await themes();
    const theme = all.find((t) => t.id === themeId) || all[0];
    let merged = { colors: {}, tokenColors: [] };
    if (!theme.builtin) {
      const entry = registry.find((e) => e.id === theme.ext);
      try { merged = await loadThemeJson(entry, theme.path); } catch (e) { console.warn('[ide] theme failed', theme.id, e); }
    }
    const def = monacoThemeFrom(merged, theme.uiTheme);
    if (theme.builtin && theme.uiTheme === 'vs-dark') Object.assign(def.colors, { 'editor.background': '#1f1f1f', 'editorGutter.background': '#1f1f1f', 'editor.lineHighlightBorder': '#282828' });
    const name = `ide-${String(theme.id).replace(/[^A-Za-z0-9-]/g, '-')}`;
    monaco.editor.defineTheme(name, def);
    monaco.editor.setTheme(name);
    return { theme, vars: cssVarsFrom(merged.colors, theme.uiTheme), dark: theme.uiTheme !== 'vs' && theme.uiTheme !== 'hc-light' };
  }

  // ------------------------------------------------------------------ file icon themes
  // Returns { iconFor(name, { folder, expanded, languageId }) -> Node|null, fontCss } for the chosen theme.
  async function loadIconTheme(themeId, dark = true) {
    if (!themeId || themeId === 'default') return null;
    const all = await iconThemes();
    const t = all.find((x) => x.id === themeId);
    if (!t || t.builtin) return null;
    const entry = registry.find((e) => e.id === t.ext);
    let json;
    try { json = parseJsonc(await readExtFile(entry, t.path)); } catch (e) { console.warn('[ide] icon theme failed', e); return null; }
    const base = dirOf(t.path);
    const defs = json.iconDefinitions || {};
    const variant = !dark && json.light ? { ...json, ...json.light, fileExtensions: { ...json.fileExtensions, ...json.light.fileExtensions }, fileNames: { ...json.fileNames, ...json.light.fileNames }, folderNames: { ...json.folderNames, ...json.light.folderNames }, folderNamesExpanded: { ...json.folderNamesExpanded, ...json.light.folderNamesExpanded } } : json;
    const urls = new Map();
    const urlFor = async (rel) => {
      if (!urls.has(rel)) urls.set(rel, await extFileUrl(entry, normalize(joinPath(base, rel))).catch(() => ''));
      return urls.get(rel);
    };
    // Resolve every image up front so iconFor stays synchronous.
    for (const def of Object.values(defs)) if (def.iconPath) def.url = await urlFor(def.iconPath);
    const fonts = [];
    for (const f of json.fonts || []) {
      const src = (f.src || [])[0];
      if (!src) continue;
      const url = await urlFor(src.path);
      fonts.push(`@font-face { font-family: "ide-icons-${f.id}"; src: url("${url}") format("${src.format || 'woff'}"); font-weight: ${f.weight || 'normal'}; font-style: ${f.style || 'normal'}; }`);
    }
    const defaultFont = (json.fonts || [])[0]?.id;
    const fontSize = (json.fonts || [])[0]?.size || '150%';
    function node(defId) {
      const def = defs[defId];
      if (!def) return null;
      if (def.url) {
        const img = document.createElement('img');
        img.className = 'ide-icon-img';
        img.src = def.url;
        img.alt = '';
        img.draggable = false;
        return img;
      }
      if (def.fontCharacter) {
        const span = document.createElement('span');
        span.className = 'ide-icon-font';
        span.style.fontFamily = `"ide-icons-${def.fontId || defaultFont}"`;
        span.style.fontSize = def.fontSize || fontSize;
        if (def.fontColor) span.style.color = def.fontColor;
        span.textContent = def.fontCharacter.startsWith('\\') ? String.fromCharCode(parseInt(def.fontCharacter.slice(1), 16)) : def.fontCharacter;
        return span;
      }
      return null;
    }
    function iconFor(name, { folder = false, expanded = false, languageId = '' } = {}) {
      const lower = name.toLowerCase();
      if (folder) {
        const byName = expanded ? (variant.folderNamesExpanded || {})[lower] : (variant.folderNames || {})[lower];
        return node(byName || (expanded ? variant.folderExpanded || variant.folder : variant.folder));
      }
      let id = (variant.fileNames || {})[lower];
      if (!id) {
        const parts = lower.split('.');
        for (let i = 1; i < parts.length && !id; i++) id = (variant.fileExtensions || {})[parts.slice(i).join('.')];
      }
      if (!id && languageId) id = (variant.languageIds || {})[languageId];
      return node(id || variant.file);
    }
    return { iconFor, fontCss: fonts.join('\n'), hidesExplorerArrows: !!json.hidesExplorerArrows };
  }

  // ------------------------------------------------------------------ snippets + languages
  let disposables = [];
  async function activateContributions(monaco) {
    for (const d of disposables) { try { d.dispose(); } catch { /* gone */ } }
    disposables = [];
    await loadRegistry();
    const known = new Set(monaco.languages.getLanguages().map((l) => l.id));
    for (const e of registry) {
      if (!e.enabled) continue;
      for (const lang of e.contributes.languages) {
        if (!lang.id) continue;
        if (!known.has(lang.id) || lang.extensions.length || lang.filenames.length) {
          monaco.languages.register({ id: lang.id, extensions: lang.extensions, filenames: lang.filenames, aliases: lang.aliases });
        }
        if (lang.configuration && !known.has(lang.id)) {
          try {
            const conf = parseJsonc(await readExtFile(e, lang.configuration));
            disposables.push(monaco.languages.setLanguageConfiguration(lang.id, languageConfig(conf)));
          } catch (err) { console.warn('[ide] language configuration failed', lang.id, err); }
        }
        known.add(lang.id);
      }
      for (const sn of e.contributes.snippets) {
        let json;
        try { json = parseJsonc(await readExtFile(e, sn.path)); } catch { continue; }
        const items = Object.entries(json).filter(([, s]) => s && s.body !== undefined).map(([label, s]) => ({
          label,
          prefixes: Array.isArray(s.prefix) ? s.prefix : [s.prefix || label],
          body: Array.isArray(s.body) ? s.body.join('\n') : String(s.body),
          description: s.description || label,
        }));
        const languages = sn.language ? [sn.language] : [...known];
        for (const language of languages) {
          disposables.push(monaco.languages.registerCompletionItemProvider(language, {
            provideCompletionItems(model, position) {
              const word = model.getWordUntilPosition(position);
              const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
              const suggestions = [];
              for (const s of items) for (const prefix of s.prefixes) {
                suggestions.push({
                  label: { label: prefix, description: s.label },
                  kind: monaco.languages.CompletionItemKind.Snippet,
                  insertText: s.body,
                  insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                  documentation: s.description,
                  detail: `${e.displayName} snippet`,
                  range,
                });
              }
              return { suggestions };
            },
          }));
        }
      }
    }
  }

  function languageConfig(conf) {
    const re = (v) => {
      if (!v) return undefined;
      if (typeof v === 'string') { try { return new RegExp(v); } catch { return undefined; } }
      if (v.pattern) { try { return new RegExp(v.pattern, v.flags || ''); } catch { return undefined; } }
      return undefined;
    };
    const out = {};
    if (conf.comments) out.comments = conf.comments;
    if (conf.brackets) out.brackets = conf.brackets;
    const pairs = (list) => (list || []).map((p) => (Array.isArray(p) ? { open: p[0], close: p[1] } : p));
    if (conf.autoClosingPairs) out.autoClosingPairs = pairs(conf.autoClosingPairs);
    if (conf.surroundingPairs) out.surroundingPairs = pairs(conf.surroundingPairs);
    if (conf.wordPattern) out.wordPattern = re(conf.wordPattern);
    if (conf.indentationRules) {
      out.indentationRules = {
        increaseIndentPattern: re(conf.indentationRules.increaseIndentPattern) || /^$/,
        decreaseIndentPattern: re(conf.indentationRules.decreaseIndentPattern) || /^$/,
      };
    }
    if (conf.folding?.markers) {
      out.folding = { markers: { start: re(conf.folding.markers.start) || /^$/, end: re(conf.folding.markers.end) || /^$/ }, offSide: !!conf.folding.offSide };
    }
    return out;
  }

  window.ModAPI.ideMod = Object.assign(window.ModAPI.ideMod || {}, {
    ext: {
      install, uninstall, setEnabled, list: async () => (await loadRegistry()).slice(),
      themes, iconThemes, applyTheme, loadIconTheme, activateContributions, extFileUrl, readZip, parseJsonc,
      BUILTIN_THEMES,
    },
  });
})();
