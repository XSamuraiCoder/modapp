/**
 * IDE building blocks shared by the workbench (ide.js) and its views (ide-views.js): DOM helpers, settings,
 * commands + keybindings (VS Code defaults, chords like Ctrl+K Ctrl+O), fuzzy matching, the quick input
 * (Quick Open / Command Palette / pickers / prompts), context menus, modal dialogs and notifications.
 */
(function () {
  'use strict';

  const native = () => window.ModAPI.native;

  // ------------------------------------------------------------------ DOM
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (typeof attrs === 'string') node.className = attrs;
    else if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else node.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c));
    return node;
  }
  const icon = (name, cls = '') => el('span', `material-symbols-outlined ide-mi${cls ? ` ${cls}` : ''}`, name);

  // ------------------------------------------------------------------ settings
  const DEFAULT_SETTINGS = {
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.iconTheme': 'default',
    'editor.fontSize': 14,
    'editor.fontFamily': "Consolas, 'Courier New', monospace",
    'editor.lineHeight': 0,
    'editor.tabSize': 4,
    'editor.insertSpaces': true,
    'editor.detectIndentation': true,
    'editor.wordWrap': 'off',
    'editor.minimap.enabled': true,
    'editor.lineNumbers': 'on',
    'editor.renderWhitespace': 'selection',
    'editor.cursorBlinking': 'blink',
    'editor.cursorStyle': 'line',
    'editor.formatOnSave': false,
    'editor.bracketPairColorization.enabled': true,
    'editor.guides.bracketPairs': false,
    'editor.stickyScroll.enabled': true,
    'editor.smoothScrolling': false,
    'editor.mouseWheelZoom': false,
    'editor.rulers': [],
    'files.autoSave': 'off',
    'files.autoSaveDelay': 1000,
    'files.trimTrailingWhitespace': false,
    'files.insertFinalNewline': false,
    'files.exclude': { '**/.git': true, '**/.svn': true, '**/.hg': true, '**/CVS': true, '**/.DS_Store': true, '**/Thumbs.db': true },
    'search.exclude': { '**/node_modules': true, '**/bower_components': true, '**/*.code-search': true },
    'terminal.integrated.fontSize': 14,
    'terminal.integrated.defaultProfile': '',
    'explorer.confirmDelete': true,
    'git.enabled': true,
  };
  const SETTINGS_SCHEMA = {
    type: 'object',
    properties: {
      'workbench.colorTheme': { type: 'string', description: 'The color theme (Ctrl+K Ctrl+T to pick one).' },
      'workbench.iconTheme': { type: 'string', description: 'The file icon theme, or "default".' },
      'editor.fontSize': { type: 'number', minimum: 6, maximum: 100, description: 'Font size in pixels.' },
      'editor.fontFamily': { type: 'string' },
      'editor.lineHeight': { type: 'number', description: '0 = computed from the font size.' },
      'editor.tabSize': { type: 'number', minimum: 1, maximum: 16 },
      'editor.insertSpaces': { type: 'boolean' },
      'editor.detectIndentation': { type: 'boolean' },
      'editor.wordWrap': { enum: ['off', 'on', 'wordWrapColumn', 'bounded'] },
      'editor.minimap.enabled': { type: 'boolean' },
      'editor.lineNumbers': { enum: ['on', 'off', 'relative', 'interval'] },
      'editor.renderWhitespace': { enum: ['none', 'boundary', 'selection', 'trailing', 'all'] },
      'editor.cursorBlinking': { enum: ['blink', 'smooth', 'phase', 'expand', 'solid'] },
      'editor.cursorStyle': { enum: ['line', 'block', 'underline', 'line-thin', 'block-outline', 'underline-thin'] },
      'editor.formatOnSave': { type: 'boolean' },
      'editor.bracketPairColorization.enabled': { type: 'boolean' },
      'editor.guides.bracketPairs': { type: 'boolean' },
      'editor.stickyScroll.enabled': { type: 'boolean' },
      'editor.smoothScrolling': { type: 'boolean' },
      'editor.mouseWheelZoom': { type: 'boolean' },
      'editor.rulers': { type: 'array', items: { type: 'number' } },
      'files.autoSave': { enum: ['off', 'afterDelay', 'onFocusChange'] },
      'files.autoSaveDelay': { type: 'number', minimum: 100 },
      'files.trimTrailingWhitespace': { type: 'boolean' },
      'files.insertFinalNewline': { type: 'boolean' },
      'files.exclude': { type: 'object', additionalProperties: { type: 'boolean' }, description: 'Glob patterns hidden from the Explorer.' },
      'search.exclude': { type: 'object', additionalProperties: { type: 'boolean' }, description: 'Glob patterns skipped by Search and Quick Open.' },
      'terminal.integrated.fontSize': { type: 'number' },
      'terminal.integrated.defaultProfile': { type: 'string', description: 'Shell id, e.g. "pwsh", "powershell", "cmd", "bash".' },
      'explorer.confirmDelete': { type: 'boolean' },
      'git.enabled': { type: 'boolean' },
    },
  };
  const SETTINGS_FILE = 'settings.json';
  const settings = {
    values: { ...DEFAULT_SETTINGS },
    text: '',
    listeners: new Set(),
    get(key) { return this.values[key] ?? DEFAULT_SETTINGS[key]; },
    async load() {
      try { this.text = await native().fs.readFile(SETTINGS_FILE); } catch { this.text = '{\n  // Your IDE settings. Ctrl+Space shows what can be set.\n  "editor.fontSize": 14\n}\n'; }
      this.parse(this.text);
    },
    parse(text) {
      let user = {};
      try { user = window.ModAPI.ideMod.ext.parseJsonc(text) || {}; } catch { return false; }
      this.values = { ...DEFAULT_SETTINGS, ...user };
      for (const fn of this.listeners) { try { fn(); } catch (e) { console.error(e); } }
      return true;
    },
    async saveText(text) {
      this.text = text;
      await native().fs.writeFile(SETTINGS_FILE, text);
      return this.parse(text);
    },
    // Changes one setting in the file (keeps comments elsewhere where possible).
    async set(key, value) {
      const json = JSON.stringify(value);
      const re = new RegExp(`("${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,\\n}]+)`);
      let text = this.text || '{\n}\n';
      if (re.test(text)) text = text.replace(re, `$1${json}`);
      else {
        const close = text.lastIndexOf('}');
        const before = text.slice(0, close).trimEnd();
        const needsComma = !/[{,]$/.test(before);
        text = `${before}${needsComma ? ',' : ''}\n  "${key}": ${json}\n}\n`;
      }
      await this.saveText(text);
    },
    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  };

  // Glob maps like files.exclude -> one test function on relative paths.
  function globTester(map) {
    const patterns = Object.entries(map || {}).filter(([, on]) => on).map(([g]) => g);
    if (!patterns.length) return () => false;
    const toRe = (p) => {
      let re = '';
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*') { if (p[i + 1] === '*') { re += '.*'; i++; if (p[i + 1] === '/') { re += '(?:/)?'; i++; } } else re += '[^/]*'; }
        else if (c === '?') re += '[^/]';
        else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
        else re += c;
      }
      return re;
    };
    const res = patterns.map((p) => new RegExp(`^(?:${toRe(p.replace(/^\*\*\//, ''))})$|(^|/)(?:${toRe(p.replace(/^\*\*\//, ''))})$`, 'i'));
    return (rel) => res.some((r) => r.test(rel));
  }
  // Folder names to skip in Search / Quick Open, from search.exclude + files.exclude "**/name" patterns.
  function excludedNames() {
    const names = new Set();
    for (const map of [settings.get('files.exclude'), settings.get('search.exclude')]) {
      for (const [g, on] of Object.entries(map || {})) {
        const m = /^\*\*\/([^/*?]+)$/.exec(g);
        if (on && m) names.add(m[1]);
      }
    }
    return [...names];
  }

  // ------------------------------------------------------------------ commands + keybindings
  const commands = new Map(); // id -> { id, title, category, run, when? }
  function registerCommand(id, title, run, { category = '', when } = {}) {
    commands.set(id, { id, title, category, run, when });
  }
  async function runCommand(id, ...args) {
    const cmd = commands.get(id);
    if (!cmd) { console.warn('[ide] unknown command', id); return; }
    try { return await cmd.run(...args); } catch (e) { notify(`${cmd.title}: ${e.message || e}`, 'error'); console.error(e); }
  }

  // "ctrl+shift+p", "ctrl+k ctrl+o" (chord). Event -> the same notation from the physical key.
  const KEYBINDINGS = [
    ['ctrl+p', 'workbench.action.quickOpen'], ['ctrl+e', 'workbench.action.quickOpen'],
    ['ctrl+shift+p', 'workbench.action.showCommands'], ['f1', 'workbench.action.showCommands'],
    ['ctrl+g', 'workbench.action.gotoLine'],
    ['ctrl+n', 'workbench.action.files.newUntitledFile'], ['ctrl+o', 'workbench.action.files.openFile'],
    ['ctrl+k ctrl+o', 'workbench.action.files.openFolder'], ['ctrl+k f', 'workbench.action.closeFolder'],
    ['ctrl+s', 'workbench.action.files.save'], ['ctrl+shift+s', 'workbench.action.files.saveAs'], ['ctrl+k s', 'workbench.action.files.saveAll'],
    ['ctrl+w', 'workbench.action.closeActiveEditor'], ['ctrl+f4', 'workbench.action.closeActiveEditor'],
    ['ctrl+k ctrl+w', 'workbench.action.closeAllEditors'], ['ctrl+shift+t', 'workbench.action.reopenClosedEditor'],
    ['ctrl+tab', 'workbench.action.nextEditorMRU'], ['ctrl+shift+tab', 'workbench.action.previousEditorMRU'],
    ['ctrl+pagedown', 'workbench.action.nextEditor'], ['ctrl+pageup', 'workbench.action.previousEditor'],
    ['ctrl+\\', 'workbench.action.splitEditor'], ['ctrl+1', 'workbench.action.focusFirstEditorGroup'],
    ['ctrl+2', 'workbench.action.focusSecondEditorGroup'], ['ctrl+3', 'workbench.action.focusThirdEditorGroup'],
    ['ctrl+b', 'workbench.action.toggleSidebarVisibility'], ['ctrl+j', 'workbench.action.togglePanel'],
    ['ctrl+`', 'workbench.action.terminal.toggleTerminal'], ['ctrl+shift+`', 'workbench.action.terminal.new'],
    ['ctrl+shift+e', 'workbench.view.explorer'], ['ctrl+shift+f', 'workbench.view.search'],
    ['ctrl+shift+g', 'workbench.view.scm'], ['ctrl+shift+x', 'workbench.view.extensions'],
    ['ctrl+shift+m', 'workbench.actions.view.problems'], ['ctrl+shift+h', 'workbench.action.replaceInFiles'],
    ['ctrl+,', 'workbench.action.openSettings'], ['ctrl+k ctrl+t', 'workbench.action.selectTheme'],
    ['alt+z', 'editor.action.toggleWordWrap'], ['ctrl+k ctrl+s', 'workbench.action.openKeybindings'],
    ['ctrl+=', 'workbench.action.zoomIn'], ['ctrl+-', 'workbench.action.zoomOut'], ['ctrl+numpad0', 'workbench.action.zoomReset'],
  ];
  const keyForCommand = (id) => KEYBINDINGS.find(([, c]) => c === id)?.[0] || '';
  const prettyKey = (k) => k.split(' ').map((part) => part.split('+').map((x) => (x.length === 1 ? x.toUpperCase() : x[0].toUpperCase() + x.slice(1))).join('+')).join(' ');

  function eventKey(e) {
    let key = '';
    const code = e.code || '';
    if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
    else if (/^Digit\d$/.test(code)) key = code.slice(5);
    else if (/^Numpad\d$/.test(code)) key = `numpad${code.slice(6)}`;
    else if (/^F\d{1,2}$/.test(code)) key = code.toLowerCase();
    else key = ({ Backquote: '`', Backslash: '\\', Comma: ',', Equal: '=', Minus: '-', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Tab: 'tab', PageUp: 'pageup', PageDown: 'pagedown', Enter: 'enter', Escape: 'escape', Space: 'space', NumpadAdd: '=', NumpadSubtract: '-', Delete: 'delete', Backspace: 'backspace', Home: 'home', End: 'end', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' })[code] || '';
    if (!key || ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return '';
    return [(e.ctrlKey || e.metaKey) && 'ctrl', e.shiftKey && 'shift', e.altKey && 'alt', key].filter(Boolean).join('+');
  }

  // The dispatcher: chords wait 1.5 s for their second key.
  let chordPrefix = '';
  let chordTimer = null;
  function handleKey(e) {
    const k = eventKey(e);
    if (!k) return false;
    const full = chordPrefix ? `${chordPrefix} ${k}` : k;
    const exact = KEYBINDINGS.find(([key]) => key === full);
    const isPrefix = !chordPrefix && KEYBINDINGS.some(([key]) => key.startsWith(`${k} `));
    if (chordPrefix) {
      chordPrefix = '';
      clearTimeout(chordTimer);
      setStatusMessage('');
      if (exact) { e.preventDefault(); e.stopPropagation(); runCommand(exact[1]); return true; }
      return false;
    }
    if (isPrefix) {
      e.preventDefault();
      e.stopPropagation();
      chordPrefix = k;
      setStatusMessage(`(${prettyKey(k)}) was pressed. Waiting for second key of chord...`);
      chordTimer = setTimeout(() => { chordPrefix = ''; setStatusMessage(''); }, 1500);
      return true;
    }
    if (exact) { e.preventDefault(); e.stopPropagation(); runCommand(exact[1]); return true; }
    return false;
  }
  let statusMessageSink = () => {};
  const setStatusMessage = (text) => statusMessageSink(text);

  // ------------------------------------------------------------------ fuzzy matching
  // Returns { score, positions } or null. Rewards matches at word starts and consecutive runs.
  function fuzzy(query, target) {
    if (!query) return { score: 0, positions: [] };
    const q = query.toLowerCase();
    const t = target.toLowerCase();
    let qi = 0;
    let score = 0;
    let last = -2;
    const positions = [];
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] !== q[qi]) continue;
      let s = 1;
      if (ti === 0 || '/\\._- '.includes(t[ti - 1])) s += 8;
      if (target[ti] !== t[ti] && target[ti - 1] === t[ti - 1]) s += 4; // camelCase hump
      if (ti === last + 1) s += 5;
      score += s;
      positions.push(ti);
      last = ti;
      qi++;
    }
    if (qi < q.length) return null;
    return { score: score - t.length * 0.05, positions };
  }
  function highlight(text, positions = [], offset = 0) {
    const frag = document.createDocumentFragment();
    const set = new Set(positions.map((p) => p - offset));
    let run = '';
    let inMatch = false;
    const flush = () => { if (!run) return; frag.append(inMatch ? el('mark', null, run) : run); run = ''; };
    for (let i = 0; i < text.length; i++) {
      const m = set.has(i);
      if (m !== inMatch) { flush(); inMatch = m; }
      run += text[i];
    }
    flush();
    return frag;
  }

  // ------------------------------------------------------------------ quick input
  // show({ placeholder, value, items | provider(value) -> items, onAccept(item, value), onFocus(item), onCancel,
  //        prefixes: { '>': provider, ':': provider } , prompt (input mode, no list), validate(value) -> message })
  let qiRoot = null;
  let qi = null;
  function quickInput(host, options) {
    closeQuickInput(true);
    qiRoot = el('div', { class: 'ide-qi', role: 'dialog' });
    const input = el('input', { class: 'ide-qi-input', type: 'text', spellcheck: 'false', placeholder: options.placeholder || '' });
    const message = el('div', 'ide-qi-message');
    const list = el('div', { class: 'ide-qi-list', role: 'listbox' });
    qiRoot.append(input, message, list);
    host.appendChild(qiRoot);
    qi = { options, items: [], active: 0, input, list, message };
    input.value = options.value || '';
    const render = async () => {
      const value = input.value;
      if (options.prompt) {
        const msg = options.validate ? await options.validate(value) : '';
        message.textContent = msg || options.prompt;
        message.classList.toggle('error', !!msg);
        list.replaceChildren();
        return;
      }
      message.textContent = '';
      let items = [];
      try {
        const prefix = options.prefixes && Object.keys(options.prefixes).find((p) => value.startsWith(p));
        items = prefix ? await options.prefixes[prefix](value.slice(prefix.length)) : options.provider ? await options.provider(value) : options.items || [];
      } catch (e) { message.textContent = e.message || String(e); }
      if (qi?.input !== input || input.value !== value) return; // stale
      qi.items = items;
      qi.active = Math.min(qi.active, Math.max(0, items.length - 1));
      list.replaceChildren(...items.slice(0, 200).map((item, i) => {
        if (item.separator) return el('div', 'ide-qi-sep', item.label || '');
        const row = el('div', { class: `ide-qi-item${i === qi.active ? ' active' : ''}`, role: 'option' });
        if (item.iconNode) row.append(item.iconNode);
        else if (item.icon) row.append(icon(item.icon));
        const label = el('span', 'ide-qi-label');
        label.append(item.positions ? highlight(item.label, item.positions, item.positionsOffset || 0) : item.label);
        row.append(label);
        if (item.description) row.append(el('span', 'ide-qi-desc', item.description));
        if (item.keybinding) row.append(el('span', 'ide-qi-key', prettyKey(item.keybinding)));
        row.addEventListener('mousemove', () => { if (qi.active !== i) { qi.active = i; paint(); } });
        row.addEventListener('mousedown', (e) => { e.preventDefault(); qi.active = i; accept(); });
        return row;
      }));
      if (!items.length) list.append(el('div', 'ide-qi-empty', options.emptyText || 'No matching results'));
      paint();
    };
    const paint = () => {
      const rows = [...list.querySelectorAll('.ide-qi-item')];
      rows.forEach((r, i) => r.classList.toggle('active', i === qi.active));
      rows[qi.active]?.scrollIntoView({ block: 'nearest' });
      const item = qi.items[qi.active];
      if (item && !item.separator) options.onFocus?.(item);
    };
    const move = (d) => {
      const n = qi.items.length;
      if (!n) return;
      let i = qi.active;
      for (let step = 0; step < n; step++) { i = (i + d + n) % n; if (!qi.items[i].separator) break; }
      qi.active = i;
      paint();
    };
    const accept = async () => {
      const value = input.value;
      if (options.prompt) {
        const msg = options.validate ? await options.validate(value) : '';
        if (msg) { message.textContent = msg; message.classList.add('error'); return; }
        closeQuickInput();
        options.onAccept?.(null, value);
        return;
      }
      const item = qi.items[qi.active];
      if (!item || item.separator) { options.onAcceptEmpty?.(value); return; }
      closeQuickInput();
      options.onAccept?.(item, value);
    };
    input.addEventListener('input', () => { qi.active = 0; render(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'PageDown') { e.preventDefault(); move(10); }
      else if (e.key === 'PageUp') { e.preventDefault(); move(-10); }
      else if (e.key === 'Enter') { e.preventDefault(); accept(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeQuickInput(true); }
      else if (e.key === 'Tab' && e.ctrlKey) { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
    });
    input.addEventListener('blur', () => setTimeout(() => { if (qi?.input === input && document.activeElement !== input) closeQuickInput(true); }, 120));
    render();
    requestAnimationFrame(() => { input.focus(); if (options.selectValue !== false) input.select(); if (options.selection) input.setSelectionRange(...options.selection); });
    return { setValue(v) { input.value = v; render(); }, refresh: render };
  }
  function closeQuickInput(cancelled = false) {
    if (!qiRoot) return;
    const opts = qi?.options;
    qiRoot.remove();
    qiRoot = null;
    qi = null;
    if (cancelled) opts?.onCancel?.();
  }
  const quickInputOpen = () => !!qiRoot;
  // A one-line prompt (Save As name, new branch...). Resolves with the value, or null when cancelled.
  function prompt(host, { placeholder, value = '', prompt: text, validate, selection }) {
    return new Promise((resolve) => {
      quickInput(host, { placeholder, value, prompt: text || 'Press Enter to confirm or Escape to cancel', validate, selection, onAccept: (_i, v) => resolve(v), onCancel: () => resolve(null) });
    });
  }
  // A list to pick from. Resolves with the item, or null.
  function pick(host, items, { placeholder, matchOnDescription = false, onFocus } = {}) {
    return new Promise((resolve) => {
      quickInput(host, {
        placeholder,
        onFocus,
        provider: (value) => {
          if (!value) return items;
          return items.filter((it) => !it.separator).map((it) => {
            const m = fuzzy(value, it.label) || (matchOnDescription && it.description && fuzzy(value, it.description) ? { score: -1, positions: [] } : null);
            return m ? { ...it, positions: m.positions, _score: m.score } : null;
          }).filter(Boolean).sort((a, b) => b._score - a._score);
        },
        onAccept: (item) => resolve(item),
        onCancel: () => resolve(null),
      });
    });
  }

  // ------------------------------------------------------------------ context menu
  let menuEl = null;
  function closeMenu() { menuEl?.remove(); menuEl = null; }
  function contextMenu(x, y, items) {
    closeMenu();
    menuEl = el('div', { class: 'ide-menu', role: 'menu' });
    for (const item of items) {
      if (!item) continue;
      if (item.separator) { menuEl.append(el('div', 'ide-menu-sep')); continue; }
      const row = el('button', { class: 'ide-menu-item', type: 'button', role: 'menuitem', disabled: item.disabled || undefined });
      row.append(el('span', 'ide-menu-label', item.label), el('span', 'ide-menu-key', item.keybinding ? prettyKey(item.keybinding) : ''));
      row.addEventListener('click', () => { closeMenu(); item.run?.(); });
      menuEl.append(row);
    }
    (document.querySelector('.ide-root') || document.body).appendChild(menuEl);
    const r = menuEl.getBoundingClientRect();
    menuEl.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
    menuEl.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
    menuEl.querySelector('button:not(:disabled)')?.focus();
    menuEl.addEventListener('keydown', (e) => {
      const buttons = [...menuEl.querySelectorAll('button:not(:disabled)')];
      const i = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); buttons[(i + 1) % buttons.length]?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); buttons[(i - 1 + buttons.length) % buttons.length]?.focus(); }
    });
  }
  document.addEventListener('pointerdown', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
  window.addEventListener('blur', closeMenu);

  // ------------------------------------------------------------------ modal dialog
  // Resolves with the index of the button pressed (Escape = cancelIndex).
  function dialog(host, { title, message, detail, buttons = ['OK'], cancelIndex = buttons.length - 1, primary = 0, severity = 'info' }) {
    return new Promise((resolve) => {
      const backdrop = el('div', 'ide-dialog-backdrop');
      const box = el('div', { class: 'ide-dialog', role: 'alertdialog', 'aria-modal': 'true' });
      box.append(el('div', 'ide-dialog-head', icon(severity === 'warning' ? 'warning' : severity === 'error' ? 'error' : 'info', `sev-${severity}`), el('div', 'ide-dialog-title', title || message)));
      if (title && message) box.append(el('div', 'ide-dialog-message', message));
      if (detail) box.append(el('div', 'ide-dialog-detail', detail));
      const row = el('div', 'ide-dialog-buttons');
      const done = (i) => { backdrop.remove(); resolve(i); };
      buttons.forEach((label, i) => row.append(el('button', { class: `ide-btn${i === primary ? ' primary' : ' secondary'}`, type: 'button', onclick: () => done(i) }, label)));
      box.append(row);
      backdrop.append(box);
      backdrop.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(cancelIndex); } });
      host.appendChild(backdrop);
      requestAnimationFrame(() => row.children[primary]?.focus());
    });
  }

  // ------------------------------------------------------------------ notifications
  let toastHost = null;
  function setToastHost(node) { toastHost = node; }
  function notify(message, severity = 'info', actions = [], timeout = severity === 'error' ? 10000 : 6000) {
    if (!toastHost) { console.log(`[ide] ${message}`); return; }
    const toast = el('div', `ide-toast sev-${severity}`);
    toast.append(icon(severity === 'error' ? 'error' : severity === 'warning' ? 'warning' : 'info', `sev-${severity}`), el('div', 'ide-toast-text', message));
    const row = el('div', 'ide-toast-actions');
    for (const a of actions) row.append(el('button', { class: 'ide-btn secondary', type: 'button', onclick: () => { toast.remove(); a.run(); } }, a.label));
    row.append(el('button', { class: 'ide-icon-btn', type: 'button', title: 'Close', onclick: () => toast.remove() }, icon('close')));
    toast.append(row);
    toastHost.append(toast);
    if (timeout) setTimeout(() => toast.remove(), timeout);
  }

  window.ModAPI.ideMod = Object.assign(window.ModAPI.ideMod || {}, {
    core: {
      el, icon, settings, DEFAULT_SETTINGS, SETTINGS_SCHEMA, globTester, excludedNames,
      commands, registerCommand, runCommand, KEYBINDINGS, keyForCommand, prettyKey, eventKey, handleKey,
      setStatusSink: (fn) => { statusMessageSink = fn; },
      fuzzy, highlight, quickInput, closeQuickInput, quickInputOpen, prompt, pick, contextMenu, closeMenu, dialog, notify, setToastHost,
    },
  });
})();
