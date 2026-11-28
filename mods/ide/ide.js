/**
 * IDE: a VS Code-style workbench built on Monaco (bundled in vendor/monaco, no network) and the app's
 * workspace folders ("workspace.access": you pick a folder, the IDE can then read and write inside it).
 *
 *   activity bar + sidebar (Explorer, Search, Source Control, Extensions) | editor groups with tabs | panel
 *   (Terminal, Problems, Output) | status bar. Quick Open (Ctrl+P), Command Palette (Ctrl+Shift+P),
 *   VS Code's default keybindings, settings.json, themes/icon themes/snippets from .vsix files (vsix.js),
 *   auto save, unsaved work kept across restarts, files changed outside reloaded, Git (ide-views.js).
 */
(function () {
  'use strict';

  const ASSET_BASE = new URL('.', document.currentScript.src).href;
  const { core, ext } = window.ModAPI.ideMod;
  const { el, icon, settings } = core;
  const native = () => window.ModAPI.native;
  const SESSION_FILE = 'session.json';
  const BACKUP_FILE = 'backups.json';
  const ws = () => native().workspace;

  // ---------------------------------------------------------------- Monaco
  let monacoPromise = null;
  function loadMonaco() {
    if (window.monaco?.editor) return Promise.resolve(window.monaco);
    monacoPromise ||= new Promise((resolve, reject) => {
      const base = `${ASSET_BASE}vendor/monaco/vs`;
      // Workers load from the bundled files; a blob worker that imports them works from file:// pages.
      window.MonacoEnvironment = {
        getWorkerUrl(_moduleId, _label) {
          const code = `self.MonacoEnvironment = { baseUrl: ${JSON.stringify(`${base}/../`)} }; importScripts(${JSON.stringify(`${base}/base/worker/workerMain.js`)});`;
          return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        },
      };
      const prevRequire = window.require;
      const prevDefine = window.define;
      const loader = document.createElement('script');
      loader.src = `${base}/loader.js`;
      loader.onload = () => {
        const amdRequire = window.require;
        amdRequire.config({ paths: { vs: base } });
        amdRequire(['vs/editor/editor.main'], () => {
          // Keep Monaco's loader to itself, so UMD scripts of other mods don't think they're in an AMD app.
          window.__ideAmdRequire = amdRequire;
          if (window.define?.amd) { window.__ideAmd = window.define.amd; window.define.amd = undefined; }
          if (prevRequire === undefined) delete window.require; else window.require = prevRequire;
          if (prevDefine !== undefined) window.define = prevDefine;
          resolve(window.monaco);
        }, (err) => { monacoPromise = null; reject(err); });
      };
      loader.onerror = () => { monacoPromise = null; reject(new Error('Monaco failed to load')); };
      document.head.appendChild(loader);
    });
    return monacoPromise;
  }

  function loadScriptNoAmd(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      const amd = window.define && window.define.amd;
      if (amd) window.define.amd = undefined;
      const restore = () => { if (amd && window.define) window.define.amd = amd; };
      s.onload = () => { restore(); resolve(); };
      s.onerror = () => { restore(); reject(new Error(`failed to load ${src}`)); };
      document.head.appendChild(s);
    });
  }

  // ---------------------------------------------------------------- the workbench (built once)
  let wb = null;

  async function render(container) {
    if (wb) { if (wb.root.parentNode !== container) container.replaceChildren(wb.root); wb.layoutSoon(); return; }
    const loading = el('div', 'ide-loading', el('div', 'ide-spinner'), 'Loading the IDE…');
    container.replaceChildren(loading);
    try {
      await settings.load();
      const monaco = await loadMonaco();
      wb = await createWorkbench(monaco);
      container.replaceChildren(wb.root);
      wb.layoutSoon();
      await wb.restore();
    } catch (e) {
      console.error('[ide]', e);
      container.replaceChildren(el('div', 'ide-loading', `The IDE couldn't start: ${e.message || e}`));
    }
  }

  async function createWorkbench(monaco) {
    const {
      registerCommand, runCommand, quickInput, closeQuickInput, prompt, pick, contextMenu, dialog, notify, fuzzy, globTester, excludedNames,
    } = core;

    // ---- state
    const state = {
      ws: null,            // { id, name, path }
      sidebarVisible: true,
      sidebarWidth: 260,
      sidebarView: 'explorer',
      panelVisible: false,
      panelHeight: 240,
      panelView: 'terminal',
      zoom: 0,
    };
    const docs = new Map();   // key -> doc
    const groups = [];        // editor groups
    let activeGroup = null;
    const closedEditors = [];
    const mru = [];
    let untitledCounter = 1;

    // ---- DOM skeleton
    const root = el('div', 'ide-root');
    const activityBar = el('div', { class: 'ide-activity', role: 'toolbar', 'aria-label': 'Activity Bar' });
    const sidebar = el('div', 'ide-sidebar');
    const sidebarSash = el('div', 'ide-sash ide-sash-v');
    const editorArea = el('div', 'ide-editor-area');
    const groupsRow = el('div', 'ide-groups');
    const welcome = el('div', 'ide-welcome');
    const panelSash = el('div', 'ide-sash ide-sash-h');
    const panel = el('div', 'ide-panel');
    const center = el('div', 'ide-center');
    const statusBar = el('div', { class: 'ide-status', role: 'status' });
    const toasts = el('div', 'ide-toasts');
    const iconStyle = el('style');
    editorArea.append(groupsRow, welcome);
    center.append(editorArea, panelSash, panel);
    const mainRow = el('div', 'ide-main', activityBar, sidebar, sidebarSash, center);
    root.append(mainRow, statusBar, toasts, iconStyle);
    core.setToastHost(toasts);

    // ---- theme
    let iconTheme = null;
    let appliedVars = [];
    async function applyTheme(id) {
      // The default dark theme keeps the app's own look for the workbench chrome; any other theme (built-in
      // light/high contrast or one installed from a .vsix) colors the whole workbench, as in VS Code.
      const { theme, vars, dark } = await ext.applyTheme(monaco, id || settings.get('workbench.colorTheme'));
      for (const name of appliedVars) root.style.removeProperty(name);
      appliedVars = [];
      if (!(theme.builtin && theme.uiTheme === 'vs-dark')) {
        const all = { ...vars, '--ide-shell-tint': vars['--ide-sidebar'], '--ide-shell-raised': vars['--ide-tab-active'], '--ide-accent': vars['--ide-focus'] || vars['--ide-button'] };
        for (const [name, value] of Object.entries(all)) if (value) { root.style.setProperty(name, value); appliedVars.push(name); }
      }
      root.classList.toggle('ide-light', !dark);
      for (const t of terminals) t.term.options.theme = terminalTheme();
      return dark;
    }
    async function applyIconTheme() {
      const dark = !root.classList.contains('ide-light');
      iconTheme = await ext.loadIconTheme(settings.get('workbench.iconTheme'), dark);
      iconStyle.textContent = iconTheme?.fontCss || '';
      explorer.repaint();
      for (const g of groups) renderTabs(g);
    }

    // Default file icons (no icon theme): Material Symbols + a color per kind.
    const FILE_ICONS = [
      [/\.(m?js|cjs|jsx)$/i, 'javascript', '#e8d44d'], [/\.(ts|tsx|mts|cts)$/i, 'code', '#3178c6'], [/\.json$/i, 'data_object', '#cbcb41'],
      [/\.(md|markdown)$/i, 'markdown', '#519aba'], [/\.(css|scss|less)$/i, 'css', '#42a5f5'], [/\.html?$/i, 'html', '#e44d26'],
      [/\.(png|jpe?g|gif|svg|webp|ico|bmp)$/i, 'image', '#a074c4'], [/\.(py)$/i, 'code', '#4b8bbe'], [/\.(sh|ps1|bat|cmd)$/i, 'terminal', '#89e051'],
      [/\.(ya?ml|toml|ini|env)$/i, 'settings', '#cb6d51'], [/^(license|licence)/i, 'license', '#d4b830'], [/\.(lock)$/i, 'lock', '#888'],
      [/^\.git/i, 'commit', '#f14e32'], [/\.(txt|log)$/i, 'description', '#9aa0a6'],
    ];
    function fileIcon(name, { folder = false, expanded = false, languageId } = {}) {
      const themed = iconTheme?.iconFor(name, { folder, expanded, languageId });
      if (themed) return el('span', 'ide-file-icon', themed);
      if (folder) return el('span', 'ide-file-icon', icon(expanded ? 'folder_open' : 'folder', 'ide-folder-icon'));
      const hit = FILE_ICONS.find(([re]) => re.test(name));
      const node = icon(hit ? hit[1] : 'draft');
      node.style.color = hit ? hit[2] : 'var(--ide-muted)';
      return el('span', 'ide-file-icon', node);
    }

    // ---- languages
    function languageFor(name) {
      const lower = name.toLowerCase();
      let best = null;
      for (const lang of monaco.languages.getLanguages()) {
        if ((lang.filenames || []).some((f) => f.toLowerCase() === lower)) return lang.id;
        for (const e of lang.extensions || []) {
          if (lower.endsWith(e.toLowerCase()) && (!best || e.length > best.len)) best = { id: lang.id, len: e.length };
        }
      }
      return best?.id || 'plaintext';
    }
    const languageName = (id) => {
      const lang = monaco.languages.getLanguages().find((l) => l.id === id);
      return lang?.aliases?.[0] || id;
    };
    monaco.languages.typescript.typescriptDefaults.setCompilerOptions({
      target: monaco.languages.typescript.ScriptTarget.ESNext, allowNonTsExtensions: true, allowJs: true, jsx: monaco.languages.typescript.JsxEmit.React,
      moduleResolution: monaco.languages.typescript.ModuleResolutionKind.NodeJs, module: monaco.languages.typescript.ModuleKind.ESNext, esModuleInterop: true,
    });
    monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({ diagnosticCodesToIgnore: [2307, 2792, 7016] });
    monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    const SETTINGS_URI = monaco.Uri.parse('ide-settings:/settings.json');
    monaco.languages.json.jsonDefaults.setDiagnosticsOptions({
      validate: true, allowComments: true, trailingCommas: 'ignore',
      schemas: [{ uri: 'ide://schemas/settings', fileMatch: [SETTINGS_URI.toString()], schema: core.SETTINGS_SCHEMA }],
    });

    // ---- editor options from settings
    function editorOptions() {
      const s = (k) => settings.get(k);
      return {
        fontSize: s('editor.fontSize') + state.zoom,
        fontFamily: s('editor.fontFamily'),
        lineHeight: s('editor.lineHeight') || 0,
        wordWrap: s('editor.wordWrap'),
        minimap: { enabled: !!s('editor.minimap.enabled') },
        lineNumbers: s('editor.lineNumbers'),
        renderWhitespace: s('editor.renderWhitespace'),
        cursorBlinking: s('editor.cursorBlinking'),
        cursorStyle: s('editor.cursorStyle'),
        bracketPairColorization: { enabled: !!s('editor.bracketPairColorization.enabled') },
        guides: { bracketPairs: !!s('editor.guides.bracketPairs'), indentation: true },
        stickyScroll: { enabled: !!s('editor.stickyScroll.enabled') },
        smoothScrolling: !!s('editor.smoothScrolling'),
        mouseWheelZoom: !!s('editor.mouseWheelZoom'),
        rulers: Array.isArray(s('editor.rulers')) ? s('editor.rulers') : [],
        automaticLayout: false,
        fixedOverflowWidgets: true,
        renderLineHighlight: 'all',
        padding: { top: 4 },
        scrollbar: { verticalScrollbarSize: 14, horizontalScrollbarSize: 12 },
      };
    }
    function applyModelOptions(model) {
      const tabSize = Number(settings.get('editor.tabSize')) || 4;
      const insertSpaces = !!settings.get('editor.insertSpaces');
      if (settings.get('editor.detectIndentation')) model.detectIndentation(insertSpaces, tabSize);
      else model.updateOptions({ tabSize, insertSpaces });
    }

    // ================================================================ documents
    const isDirty = (doc) => doc.model && doc.model.getAlternativeVersionId() !== doc.savedVersion;
    const docName = (doc) => doc.name || (doc.path ? doc.path.split('/').pop() : 'Untitled');
    const fileKey = (rel) => `file:${rel}`;
    const fileUri = (rel) => monaco.Uri.from({ scheme: 'file', path: `/${rel}` });

    function createDoc(key, props) {
      const doc = { key, kind: 'file', path: '', name: '', model: null, savedVersion: 0, mtime: 0, bom: false, readonly: false, ...props };
      docs.set(key, doc);
      if (doc.model) {
        doc.savedVersion = doc.model.getAlternativeVersionId();
        doc.model.onDidChangeContent(() => onDocChanged(doc));
      }
      return doc;
    }

    async function loadFileDoc(rel) {
      const key = fileKey(rel);
      if (docs.has(key)) return docs.get(key);
      const res = await ws().readFile(state.ws.id, rel);
      const name = rel.split('/').pop();
      if (res.binary || res.tooLarge) {
        return createDoc(key, { kind: 'binary', path: rel, name, mtime: res.mtime, size: res.size, tooLarge: !!res.tooLarge });
      }
      const uri = fileUri(rel);
      monaco.editor.getModel(uri)?.dispose();
      const model = monaco.editor.createModel(res.content, languageFor(name), uri);
      applyModelOptions(model);
      return createDoc(key, { kind: 'file', path: rel, name, model, mtime: res.mtime, bom: !!res.bom });
    }

    function onDocChanged(doc) {
      for (const g of groups) {
        const tab = g.tabs.find((t) => t.key === doc.key);
        if (tab && tab.preview) { tab.preview = false; }
        if (tab) renderTabs(g);
      }
      explorer.markDirty(doc.path, isDirty(doc));
      scheduleBackup();
      scheduleAutoSave(doc);
      updateStatus();
    }

    let autoSaveTimers = new Map();
    function scheduleAutoSave(doc) {
      if (settings.get('files.autoSave') !== 'afterDelay' || doc.kind !== 'file' || !isDirty(doc)) return;
      clearTimeout(autoSaveTimers.get(doc.key));
      autoSaveTimers.set(doc.key, setTimeout(() => { if (isDirty(doc)) saveDoc(doc).catch(() => {}); }, Number(settings.get('files.autoSaveDelay')) || 1000));
    }

    async function saveDoc(doc, { saveAs = false } = {}) {
      if (!doc?.model || doc.readonly) return false;
      if (doc.kind === 'settings') {
        const ok = await settings.saveText(doc.model.getValue());
        doc.savedVersion = doc.model.getAlternativeVersionId();
        refreshDocUi(doc);
        if (!ok) notify('settings.json has errors; the last valid settings stay in use.', 'warning');
        return true;
      }
      if (doc.kind === 'untitled' || saveAs) {
        if (!state.ws) { notify('Open a folder first: files are saved inside the open folder.', 'warning'); return false; }
        const suggested = doc.kind === 'untitled' ? `${docName(doc)}${doc.languageId && doc.languageId !== 'plaintext' ? extensionFor(doc.languageId) : '.txt'}` : doc.path;
        const target = await prompt(root, { placeholder: 'File path inside the folder', value: suggested, prompt: `Save as (relative to ${state.ws.name})`, validate: validateRel, selection: [suggested.lastIndexOf('/') + 1, suggested.lastIndexOf('.') > suggested.lastIndexOf('/') ? suggested.lastIndexOf('.') : suggested.length] });
        if (!target) return false;
        const rel = normalizeRel(target);
        const st = await ws().stat(state.ws.id, rel);
        if (st.exists) {
          const choice = await dialog(root, { title: `${rel} already exists. Do you want to replace it?`, buttons: ['Replace', 'Cancel'], severity: 'warning' });
          if (choice !== 0) return false;
        }
        const content = await prepareForSave(doc);
        await ws().writeFile(state.ws.id, rel, content);
        const newDoc = await reopenAs(doc, rel);
        newDoc.mtime = (await ws().stat(state.ws.id, rel)).mtime;
        explorer.refreshParent(rel);
        return true;
      }
      const content = await prepareForSave(doc);
      const res = await ws().writeFile(state.ws.id, doc.path, content, { bom: doc.bom });
      doc.mtime = res.mtime;
      doc.savedVersion = doc.model.getAlternativeVersionId();
      doc.conflict = false;
      refreshDocUi(doc);
      scheduleBackup();
      views.scm?.refreshSoon();
      return true;
    }
    function extensionFor(languageId) {
      const lang = monaco.languages.getLanguages().find((l) => l.id === languageId);
      return lang?.extensions?.[0] || '.txt';
    }
    async function prepareForSave(doc) {
      const model = doc.model;
      if (settings.get('editor.formatOnSave') && doc.kind === 'file') {
        const g = groups.find((x) => x.activeKey === doc.key && x.editor);
        if (g) { try { await g.editor.getAction('editor.action.formatDocument')?.run(); } catch { /* no formatter */ } }
      }
      const edits = [];
      if (settings.get('files.trimTrailingWhitespace')) {
        for (let i = 1; i <= model.getLineCount(); i++) {
          const line = model.getLineContent(i);
          const trimmed = line.replace(/\s+$/, '');
          if (trimmed.length !== line.length) edits.push({ range: new monaco.Range(i, trimmed.length + 1, i, line.length + 1), text: '' });
        }
      }
      if (settings.get('files.insertFinalNewline')) {
        const last = model.getLineCount();
        if (model.getLineContent(last) !== '') edits.push({ range: new monaco.Range(last, model.getLineMaxColumn(last), last, model.getLineMaxColumn(last)), text: model.getEOL() });
      }
      if (edits.length) model.pushEditOperations([], edits, () => null);
      return model.getValue();
    }
    // An untitled doc saved to `rel`: same content, now a file doc in the same tabs.
    async function reopenAs(oldDoc, rel) {
      const key = fileKey(rel);
      const name = rel.split('/').pop();
      const existing = docs.get(key);
      let doc = existing;
      if (!doc) {
        const uri = fileUri(rel);
        monaco.editor.getModel(uri)?.dispose();
        const model = monaco.editor.createModel(oldDoc.model.getValue(), languageFor(name), uri);
        applyModelOptions(model);
        doc = createDoc(key, { kind: 'file', path: rel, name, model });
      } else {
        doc.model.setValue(oldDoc.model.getValue());
        doc.savedVersion = doc.model.getAlternativeVersionId();
      }
      for (const g of groups) {
        for (const tab of g.tabs) if (tab.key === oldDoc.key) tab.key = key;
        if (g.activeKey === oldDoc.key) g.activeKey = key;
        g.tabs = g.tabs.filter((t, i, arr) => arr.findIndex((x) => x.key === t.key) === i);
      }
      if (oldDoc !== doc) { docs.delete(oldDoc.key); oldDoc.model?.dispose(); }
      for (const g of groups) { renderTabs(g); if (g.activeKey === key) showInGroup(g, key); }
      scheduleBackup();
      saveSessionSoon();
      return doc;
    }

    function refreshDocUi(doc) {
      for (const g of groups) if (g.tabs.some((t) => t.key === doc.key)) renderTabs(g);
      explorer.markDirty(doc.path, isDirty(doc));
      updateStatus();
    }

    // ---- hot exit: unsaved work is backed up in the mod's data and restored next time
    let backupTimer = null;
    function scheduleBackup() {
      clearTimeout(backupTimer);
      backupTimer = setTimeout(writeBackups, 800);
    }
    async function writeBackups() {
      const out = {};
      for (const doc of docs.values()) {
        if (!doc.model || doc.kind === 'diff') continue;
        if (doc.kind === 'untitled' ? doc.model.getValueLength() > 0 || isDirty(doc) : isDirty(doc)) {
          out[doc.key] = { kind: doc.kind, path: doc.path, name: doc.name, languageId: doc.model.getLanguageId(), content: doc.model.getValue(), ws: state.ws?.id || null };
        }
      }
      try { await native().fs.writeFile(BACKUP_FILE, JSON.stringify(out)); } catch (e) { console.warn('[ide] backup failed', e); }
    }
    async function restoreBackups() {
      let saved = {};
      try { saved = JSON.parse(await native().fs.readFile(BACKUP_FILE)); } catch { return; }
      for (const [key, b] of Object.entries(saved || {})) {
        try {
          if (b.kind === 'untitled') {
            const doc = newUntitled(b.languageId, b.name);
            doc.model.setValue(b.content);
            doc.savedVersion = -1;
          } else if (b.kind === 'file' && state.ws && b.ws === state.ws.id) {
            const doc = await loadFileDoc(b.path);
            if (doc.model && doc.model.getValue() !== b.content) {
              doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: b.content }], () => null);
            }
            if (!groups.some((g) => g.tabs.some((t) => t.key === doc.key))) openDoc(doc, { preview: false, focus: false });
            refreshDocUi(doc);
          }
        } catch (e) { console.warn('[ide] could not restore', key, e); }
      }
    }

    // ================================================================ editor groups
    function createGroup(index = groups.length) {
      const g = { id: Math.random().toString(36).slice(2), tabs: [], activeKey: null, editor: null, diffEditor: null, viewStates: new Map() };
      g.el = el('div', 'ide-group');
      g.tabsEl = el('div', { class: 'ide-tabs', role: 'tablist' });
      g.actionsEl = el('div', 'ide-tab-actions');
      g.header = el('div', 'ide-group-header', g.tabsEl, g.actionsEl);
      g.breadcrumbs = el('div', 'ide-breadcrumbs');
      g.host = el('div', 'ide-editor-host');
      g.placeholder = el('div', 'ide-binary');
      g.placeholder.hidden = true;
      g.el.append(g.header, g.breadcrumbs, g.host, g.placeholder);
      g.el.addEventListener('mousedown', () => setActiveGroup(g), true);
      const split = el('button', { class: 'ide-icon-btn', title: `Split Editor Right (${core.prettyKey('ctrl+\\')})`, onclick: () => splitEditor(g) }, icon('splitscreen_right'));
      const more = el('button', { class: 'ide-icon-btn', title: 'More Actions…', onclick: (e) => groupMenu(g, e) }, icon('more_horiz'));
      g.actionsEl.append(split, more);
      g.tabsEl.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-ide-tab')) { e.preventDefault(); g.tabsEl.classList.add('drop'); } });
      g.tabsEl.addEventListener('dragleave', () => g.tabsEl.classList.remove('drop'));
      g.tabsEl.addEventListener('drop', (e) => {
        g.tabsEl.classList.remove('drop');
        const data = e.dataTransfer.getData('application/x-ide-tab');
        if (!data) return;
        e.preventDefault();
        const { key, from } = JSON.parse(data);
        moveEditor(groups.find((x) => x.id === from), g, key);
      });
      groups.splice(index, 0, g);
      layoutGroups();
      return g;
    }
    function layoutGroups() {
      groupsRow.replaceChildren(...groups.flatMap((g, i) => (i ? [el('div', 'ide-group-sash'), g.el] : [g.el])));
      updateWelcome();
      layoutSoon();
    }
    function setActiveGroup(g) {
      if (!g || activeGroup === g) return;
      activeGroup = g;
      for (const x of groups) x.el.classList.toggle('active', x === g);
      updateStatus();
      explorer.revealActive();
    }
    function ensureGroup() {
      if (!groups.length) createGroup();
      if (!activeGroup || !groups.includes(activeGroup)) setActiveGroup(groups[0]);
      return activeGroup;
    }

    function editorFor(g) {
      if (!g.editor) {
        g.editor = monaco.editor.create(g.host, { ...editorOptions(), model: null });
        bindEditorKeys(g.editor);
        g.editor.onDidChangeCursorSelection(() => { if (activeGroup === g) updateStatus(); });
        g.editor.onDidFocusEditorText(() => setActiveGroup(g));
        g.editor.onDidBlurEditorText(() => {
          if (settings.get('files.autoSave') === 'onFocusChange') {
            const doc = docs.get(g.activeKey);
            if (doc && doc.kind === 'file' && isDirty(doc)) saveDoc(doc).catch(() => {});
          }
        });
      }
      return g.editor;
    }
    function diffEditorFor(g) {
      if (!g.diffEditor) {
        g.diffHost = el('div', 'ide-editor-host');
        g.el.insertBefore(g.diffHost, g.placeholder);
        g.diffEditor = monaco.editor.createDiffEditor(g.diffHost, { ...editorOptions(), renderSideBySide: true, originalEditable: false, readOnly: false });
        bindEditorKeys(g.diffEditor.getModifiedEditor());
      }
      return g.diffEditor;
    }

    // Shows `key` in group g (the tab must exist).
    function showInGroup(g, key, { focus = true, selection } = {}) {
      const doc = docs.get(key);
      if (!doc) return;
      if (g.activeKey && g.activeKey !== key && g.editor && docs.get(g.activeKey)?.model && g.editor.getModel() === docs.get(g.activeKey).model) {
        g.viewStates.set(g.activeKey, g.editor.saveViewState());
      }
      g.activeKey = key;
      const kind = doc.kind;
      g.host.hidden = !(doc.model && kind !== 'diff');
      if (g.diffHost) g.diffHost.hidden = kind !== 'diff';
      g.placeholder.hidden = !(kind === 'binary');
      if (kind === 'diff') {
        const d = diffEditorFor(g);
        d.setModel({ original: doc.original, modified: doc.modified });
        if (focus) d.getModifiedEditor().focus();
      } else if (doc.model) {
        const editor = editorFor(g);
        editor.setModel(doc.model);
        editor.updateOptions({ readOnly: !!doc.readonly });
        const vs = g.viewStates.get(key);
        if (vs) editor.restoreViewState(vs);
        if (selection) { editor.setSelection(selection); editor.revealRangeInCenterIfOutsideViewport(selection); }
        if (focus) editor.focus();
      } else if (kind === 'binary') {
        g.placeholder.replaceChildren(el('div', 'ide-binary-box', icon('block'), el('div', null, doc.tooLarge
          ? `${doc.name} is too large to open in the editor.`
          : `${doc.name} is not displayed in the text editor because it is either binary or uses an unsupported text encoding.`)));
      }
      const i = mru.indexOf(key);
      if (i >= 0) mru.splice(i, 1);
      mru.unshift(key);
      renderTabs(g);
      renderBreadcrumbs(g);
      layoutSoon();
      updateStatus();
      explorer.revealActive();
      saveSessionSoon();
    }

    function openDoc(doc, { group, preview = true, focus = true, selection, pinned = false } = {}) {
      const g = group || ensureGroup();
      let tab = g.tabs.find((t) => t.key === doc.key);
      if (!tab) {
        const previewTab = preview && !pinned ? g.tabs.find((t) => t.preview) : null;
        tab = { key: doc.key, preview: preview && !pinned };
        if (previewTab) {
          const i = g.tabs.indexOf(previewTab);
          g.tabs.splice(i, 1, tab);
          maybeDisposeDoc(previewTab.key);
        } else {
          const at = g.activeKey ? g.tabs.findIndex((t) => t.key === g.activeKey) + 1 : g.tabs.length;
          g.tabs.splice(at, 0, tab);
        }
      } else if (pinned) tab.preview = false;
      setActiveGroup(g);
      showInGroup(g, doc.key, { focus, selection });
      updateWelcome();
      return g;
    }

    async function openFile(rel, opts = {}) {
      if (!state.ws) return null;
      try {
        const doc = await loadFileDoc(rel);
        openDoc(doc, opts);
        return doc;
      } catch (e) {
        notify(`Unable to open '${rel.split('/').pop()}': ${e.message || e}`, 'error');
        return null;
      }
    }

    function newUntitled(languageId = 'plaintext', name) {
      const n = name || `Untitled-${untitledCounter++}`;
      const uri = monaco.Uri.from({ scheme: 'untitled', path: `/${n}` });
      monaco.editor.getModel(uri)?.dispose();
      const model = monaco.editor.createModel('', languageId, uri);
      applyModelOptions(model);
      const doc = createDoc(`untitled:${n}`, { kind: 'untitled', name: n, model, languageId });
      openDoc(doc, { preview: false });
      return doc;
    }

    function openDiff({ key, title, original, modified, originalLanguage, path: rel, modifiedModel }) {
      let doc = docs.get(key);
      const lang = originalLanguage || languageFor(rel || title);
      if (!doc) {
        const originalModel = monaco.editor.createModel(original, lang);
        const mod = modifiedModel || monaco.editor.createModel(modified ?? '', lang);
        doc = createDoc(key, { kind: 'diff', name: title, original: originalModel, modified: mod, ownsModified: !modifiedModel, path: rel || '' });
      } else {
        doc.original.setValue(original);
        if (!modifiedModel && modified !== undefined) doc.modified.setValue(modified);
      }
      openDoc(doc, { preview: true });
      return doc;
    }

    function maybeDisposeDoc(key) {
      if (groups.some((g) => g.tabs.some((t) => t.key === key))) return;
      const doc = docs.get(key);
      if (!doc) return;
      if (doc.kind === 'diff') { doc.original?.dispose(); if (doc.ownsModified) doc.modified?.dispose(); docs.delete(key); return; }
      if (isDirty(doc) || (doc.kind === 'untitled' && doc.model?.getValueLength())) return; // still needs saving
      doc.model?.dispose();
      docs.delete(key);
    }

    async function closeEditor(g, key, { force = false } = {}) {
      const doc = docs.get(key);
      const stillOpenElsewhere = groups.some((x) => x !== g && x.tabs.some((t) => t.key === key));
      if (!force && doc && !stillOpenElsewhere && (isDirty(doc) || (doc.kind === 'untitled' && doc.model?.getValueLength()))) {
        const choice = await dialog(root, {
          title: `Do you want to save the changes you made to ${docName(doc)}?`,
          message: 'Your changes will be lost if you don\'t save them.',
          buttons: ['Save', 'Don\'t Save', 'Cancel'], cancelIndex: 2, severity: 'warning',
        });
        if (choice === 2) return false;
        if (choice === 0 && !(await saveDoc(doc))) return false;
        if (choice === 1 && doc.model) {
          if (doc.kind === 'file') {
            // Discard: back to what's on disk.
            try { const res = await ws().readFile(state.ws.id, doc.path); doc.model.setValue(res.content || ''); } catch { /* gone */ }
          } else doc.model.setValue('');
          doc.savedVersion = doc.model.getAlternativeVersionId();
          explorer.markDirty(doc.path, false);
        }
      }
      const i = g.tabs.findIndex((t) => t.key === key);
      if (i < 0) return true;
      g.tabs.splice(i, 1);
      g.viewStates.delete(key);
      if (doc && doc.kind === 'file') closedEditors.push({ path: doc.path });
      if (g.activeKey === key) {
        const next = g.tabs.slice().sort((a, b) => mru.indexOf(a.key) - mru.indexOf(b.key))[0];
        g.activeKey = null;
        if (next) showInGroup(g, next.key, { focus: true });
        else { g.editor?.setModel(null); g.diffEditor?.setModel(null); g.host.hidden = true; g.placeholder.hidden = true; if (g.diffHost) g.diffHost.hidden = true; }
      }
      maybeDisposeDoc(key);
      if (!g.tabs.length && groups.length > 1) removeGroup(g);
      renderTabs(g);
      renderBreadcrumbs(g);
      updateWelcome();
      updateStatus();
      scheduleBackup();
      saveSessionSoon();
      return true;
    }
    async function closeAll(g, { except } = {}) {
      for (const t of g.tabs.slice()) { if (t.key !== except && !(await closeEditor(g, t.key))) return false; }
      return true;
    }
    function removeGroup(g) {
      const i = groups.indexOf(g);
      if (i < 0) return;
      g.editor?.dispose();
      g.diffEditor?.dispose();
      groups.splice(i, 1);
      if (activeGroup === g) activeGroup = null;
      layoutGroups();
      setActiveGroup(groups[Math.max(0, i - 1)]);
    }
    function splitEditor(g = activeGroup) {
      if (!g?.activeKey || groups.length >= 3) return;
      const ng = createGroup(groups.indexOf(g) + 1);
      openDoc(docs.get(g.activeKey), { group: ng, preview: false });
    }
    function moveEditor(from, to, key) {
      if (!from || !to || from === to) return;
      const doc = docs.get(key);
      if (!doc) return;
      const tab = from.tabs.find((t) => t.key === key);
      from.tabs = from.tabs.filter((t) => t.key !== key);
      if (from.activeKey === key) {
        from.activeKey = null;
        if (from.tabs[0]) showInGroup(from, from.tabs[0].key, { focus: false });
        else { from.editor?.setModel(null); from.host.hidden = true; }
      }
      openDoc(doc, { group: to, preview: !!tab?.preview });
      if (!from.tabs.length && groups.length > 1) removeGroup(from);
      renderTabs(from);
    }

    function renderTabs(g) {
      const nodes = g.tabs.map((tab) => {
        const doc = docs.get(tab.key);
        if (!doc) return null;
        const active = tab.key === g.activeKey;
        const dirty = isDirty(doc) || (doc.kind === 'untitled' && doc.model?.getValueLength() > 0 && doc.savedVersion !== doc.model.getAlternativeVersionId());
        const node = el('div', { class: `ide-tab${active ? ' active' : ''}${tab.preview ? ' preview' : ''}${dirty ? ' dirty' : ''}`, role: 'tab', draggable: 'true', title: doc.path || docName(doc), 'aria-selected': String(active) });
        const label = el('span', 'ide-tab-label', docName(doc));
        if (doc.kind === 'diff') node.append(el('span', 'ide-file-icon', icon('difference')));
        else if (doc.kind === 'settings') node.append(el('span', 'ide-file-icon', icon('settings')));
        else node.append(fileIcon(docName(doc), { languageId: doc.model?.getLanguageId() }));
        node.append(label);
        if (doc.conflict) node.append(el('span', { class: 'ide-tab-warn', title: 'Changed on disk' }, icon('warning')));
        const close = el('button', { class: 'ide-tab-close', type: 'button', title: `Close (${core.prettyKey('ctrl+w')})`, tabindex: '-1' }, icon('close'));
        close.addEventListener('click', (e) => { e.stopPropagation(); closeEditor(g, tab.key); });
        node.append(close);
        node.addEventListener('click', () => { setActiveGroup(g); showInGroup(g, tab.key); });
        node.addEventListener('dblclick', () => { tab.preview = false; renderTabs(g); });
        node.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeEditor(g, tab.key); } });
        node.addEventListener('contextmenu', (e) => { e.preventDefault(); tabMenu(g, tab, e); });
        node.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-ide-tab', JSON.stringify({ key: tab.key, from: g.id })); e.dataTransfer.effectAllowed = 'move'; });
        node.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-ide-tab')) { e.preventDefault(); node.classList.add('drop-before'); } });
        node.addEventListener('dragleave', () => node.classList.remove('drop-before'));
        node.addEventListener('drop', (e) => {
          node.classList.remove('drop-before');
          const data = e.dataTransfer.getData('application/x-ide-tab');
          if (!data) return;
          e.preventDefault();
          e.stopPropagation();
          const { key, from } = JSON.parse(data);
          const src = groups.find((x) => x.id === from);
          if (src === g) {
            const moving = g.tabs.find((t) => t.key === key);
            g.tabs = g.tabs.filter((t) => t.key !== key);
            g.tabs.splice(g.tabs.indexOf(tab), 0, moving);
            renderTabs(g);
            saveSessionSoon();
          } else moveEditor(src, g, key);
        });
        return node;
      }).filter(Boolean);
      g.tabsEl.replaceChildren(...nodes);
      g.tabsEl.querySelector('.ide-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    function renderBreadcrumbs(g) {
      const doc = docs.get(g.activeKey);
      g.breadcrumbs.replaceChildren();
      if (!doc || !doc.path || doc.kind === 'diff') { g.breadcrumbs.hidden = true; return; }
      g.breadcrumbs.hidden = false;
      const parts = doc.path.split('/');
      parts.forEach((part, i) => {
        if (i) g.breadcrumbs.append(icon('chevron_right', 'ide-crumb-sep'));
        const isFile = i === parts.length - 1;
        const crumb = el('span', 'ide-crumb', isFile ? fileIcon(part) : null, part);
        crumb.addEventListener('click', () => { if (!isFile) { showSidebar('explorer'); explorer.reveal(parts.slice(0, i + 1).join('/'), true); } });
        g.breadcrumbs.append(crumb);
      });
    }

    function tabMenu(g, tab, e) {
      const doc = docs.get(tab.key);
      contextMenu(e.clientX, e.clientY, [
        { label: 'Close', keybinding: 'ctrl+w', run: () => closeEditor(g, tab.key) },
        { label: 'Close Others', run: () => closeAll(g, { except: tab.key }) },
        { label: 'Close to the Right', run: async () => { const i = g.tabs.indexOf(tab); for (const t of g.tabs.slice(i + 1)) if (!(await closeEditor(g, t.key))) return; } },
        { label: 'Close Saved', run: async () => { for (const t of g.tabs.slice()) { const d = docs.get(t.key); if (d && !isDirty(d)) await closeEditor(g, t.key); } } },
        { label: 'Close All', keybinding: 'ctrl+k ctrl+w', run: () => closeAll(g) },
        { separator: true },
        doc?.path && { label: 'Copy Path', run: async () => navigator.clipboard.writeText(await ws().absolutePath(state.ws.id, doc.path)) },
        doc?.path && { label: 'Copy Relative Path', run: () => navigator.clipboard.writeText(doc.path) },
        doc?.path && { label: 'Reveal in File Explorer', run: () => ws().reveal(state.ws.id, doc.path) },
        doc?.path && { label: 'Reveal in Explorer View', run: () => { showSidebar('explorer'); explorer.reveal(doc.path, true); } },
        { separator: true },
        { label: tab.preview ? 'Keep Open' : 'Pinned', disabled: !tab.preview, run: () => { tab.preview = false; renderTabs(g); } },
        { label: 'Split Right', keybinding: 'ctrl+\\', disabled: groups.length >= 3, run: () => { showInGroup(g, tab.key); splitEditor(g); } },
      ]);
    }
    function groupMenu(g, e) {
      const r = e.currentTarget.getBoundingClientRect();
      contextMenu(r.left, r.bottom, [
        { label: 'Close All', keybinding: 'ctrl+k ctrl+w', run: () => closeAll(g) },
        { label: 'Close Saved', run: async () => { for (const t of g.tabs.slice()) { const d = docs.get(t.key); if (d && !isDirty(d)) await closeEditor(g, t.key); } } },
        { separator: true },
        { label: 'Split Editor Right', keybinding: 'ctrl+\\', disabled: groups.length >= 3 || !g.activeKey, run: () => splitEditor(g) },
        { label: 'Toggle Word Wrap', keybinding: 'alt+z', run: () => runCommand('editor.action.toggleWordWrap') },
      ]);
    }

    function updateWelcome() {
      const any = groups.some((g) => g.tabs.length);
      welcome.hidden = any;
      groupsRow.hidden = !any;
      if (!any) renderWelcome();
    }
    async function renderWelcome() {
      let recent = [];
      try { recent = (await ws().list()).filter((f) => f.exists).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0)).slice(0, 8); } catch { /* none */ }
      const start = el('div', 'ide-welcome-section', el('h3', null, 'Start'),
        el('button', { class: 'ide-link', type: 'button', onclick: () => runCommand('workbench.action.files.newUntitledFile') }, icon('note_add'), 'New File…'),
        el('button', { class: 'ide-link', type: 'button', onclick: () => runCommand('workbench.action.files.openFolder') }, icon('folder_open'), 'Open Folder…'),
        state.ws ? el('button', { class: 'ide-link', type: 'button', onclick: () => runCommand('workbench.action.quickOpen') }, icon('search'), 'Go to File…') : null);
      const rec = el('div', 'ide-welcome-section', el('h3', null, 'Recent'),
        recent.length ? recent.map((f) => el('button', { class: 'ide-link ide-recent', type: 'button', onclick: () => openWorkspace(f) }, el('span', null, f.name), el('span', 'ide-muted', f.path))) : el('div', 'ide-muted', 'No recent folders.'));
      const keys = el('div', 'ide-welcome-keys', ...[
        ['Show All Commands', 'ctrl+shift+p'], ['Go to File', 'ctrl+p'], ['Find in Files', 'ctrl+shift+f'], ['Toggle Terminal', 'ctrl+`'], ['Open Folder', 'ctrl+k ctrl+o'],
      ].map(([label, key]) => el('div', 'ide-welcome-key', el('span', null, label), el('kbd', null, core.prettyKey(key)))));
      welcome.replaceChildren(el('div', 'ide-welcome-inner',
        el('div', 'ide-welcome-title', el('h1', null, state.ws ? state.ws.name : 'IDE'), el('p', 'ide-muted', 'Editing evolved')),
        el('div', 'ide-welcome-cols', el('div', null, start, rec), keys)));
    }

    // ================================================================ sidebar + activity bar
    const views = {};
    const viewDefs = [
      { id: 'explorer', title: 'Explorer', icon: 'content_copy', key: 'ctrl+shift+e' },
      { id: 'search', title: 'Search', icon: 'search', key: 'ctrl+shift+f' },
      { id: 'scm', title: 'Source Control', icon: 'account_tree', key: 'ctrl+shift+g' },
      { id: 'extensions', title: 'Extensions', icon: 'extension', key: 'ctrl+shift+x' },
    ];
    const activityButtons = new Map();
    for (const v of viewDefs) {
      const b = el('button', { class: 'ide-activity-btn', type: 'button', title: `${v.title} (${core.prettyKey(v.key)})`, 'aria-label': v.title }, icon(v.icon), el('span', 'ide-badge'));
      b.querySelector('.ide-badge').hidden = true;
      b.addEventListener('click', () => {
        if (state.sidebarVisible && state.sidebarView === v.id) toggleSidebar(false);
        else showSidebar(v.id);
      });
      activityButtons.set(v.id, b);
      activityBar.append(b);
    }
    activityBar.append(el('div', 'ide-activity-spacer'));
    const gear = el('button', { class: 'ide-activity-btn', type: 'button', title: 'Manage', 'aria-label': 'Manage' }, icon('settings'));
    gear.addEventListener('click', (e) => {
      const r = gear.getBoundingClientRect();
      contextMenu(r.right + 4, r.top - 180, [
        { label: 'Command Palette…', keybinding: 'ctrl+shift+p', run: () => runCommand('workbench.action.showCommands') },
        { separator: true },
        { label: 'Settings', keybinding: 'ctrl+,', run: () => runCommand('workbench.action.openSettings') },
        { label: 'Extensions', keybinding: 'ctrl+shift+x', run: () => runCommand('workbench.view.extensions') },
        { label: 'Keyboard Shortcuts', keybinding: 'ctrl+k ctrl+s', run: () => runCommand('workbench.action.openKeybindings') },
        { separator: true },
        { label: 'Themes: Color Theme', keybinding: 'ctrl+k ctrl+t', run: () => runCommand('workbench.action.selectTheme') },
        { label: 'Themes: File Icon Theme', run: () => runCommand('workbench.action.selectIconTheme') },
      ]);
      e.stopPropagation();
    });
    activityBar.append(gear);
    function setBadge(viewId, count) {
      const badge = activityButtons.get(viewId)?.querySelector('.ide-badge');
      if (!badge) return;
      badge.hidden = !count;
      badge.textContent = count > 99 ? '99+' : String(count);
    }

    const sidebarTitle = el('div', 'ide-sidebar-title');
    const sidebarActions = el('div', 'ide-sidebar-actions');
    const sidebarBody = el('div', 'ide-sidebar-body');
    sidebar.append(el('div', 'ide-sidebar-header', sidebarTitle, sidebarActions), sidebarBody);

    function showSidebar(viewId) {
      state.sidebarView = viewId;
      state.sidebarVisible = true;
      const def = viewDefs.find((v) => v.id === viewId);
      sidebarTitle.textContent = def.title.toUpperCase();
      for (const [id, b] of activityButtons) b.classList.toggle('active', id === viewId);
      const view = views[viewId];
      sidebarActions.replaceChildren(...(view.actions ? view.actions() : []));
      sidebarBody.replaceChildren(view.el);
      view.onShow?.();
      applyLayout();
      saveSessionSoon();
    }
    function toggleSidebar(force) {
      state.sidebarVisible = force === undefined ? !state.sidebarVisible : force;
      for (const [id, b] of activityButtons) b.classList.toggle('active', state.sidebarVisible && id === state.sidebarView);
      applyLayout();
      saveSessionSoon();
    }

    // ================================================================ explorer
    const explorer = createExplorer();
    views.explorer = explorer;

    function createExplorer() {
      const viewEl = el('div', { class: 'ide-explorer', tabindex: '0' });
      const nodes = new Map(); // rel -> { rel, name, type, expanded, children: [rel] | null }
      let selected = '';
      let isExcluded = globTester(settings.get('files.exclude'));
      const dirty = new Set();
      let gitDecorations = new Map(); // rel -> 'M' | 'U' | 'A' | 'D'
      let editing = null; // { parent, type, rename }
      const ROOT = '';

      const sortEntries = (a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.type === 'dir' ? -1 : 1);
      async function loadChildren(rel) {
        const node = nodes.get(rel);
        if (!node || !state.ws) return;
        let entries = [];
        try { entries = await ws().readDir(state.ws.id, rel); } catch { entries = []; }
        entries = entries.filter((e) => e.type === 'dir' || e.type === 'file').sort(sortEntries);
        node.children = [];
        for (const e of entries) {
          const childRel = rel ? `${rel}/${e.name}` : e.name;
          if (isExcluded(childRel)) continue;
          const existing = nodes.get(childRel);
          nodes.set(childRel, { rel: childRel, name: e.name, type: e.type, expanded: existing?.expanded || false, children: existing?.type === e.type ? existing.children : null });
          node.children.push(childRel);
        }
      }
      async function reset() {
        nodes.clear();
        selected = '';
        isExcluded = globTester(settings.get('files.exclude'));
        if (!state.ws) { repaint(); return; }
        nodes.set(ROOT, { rel: ROOT, name: state.ws.name, type: 'dir', expanded: true, children: null });
        await loadChildren(ROOT);
        repaint();
      }
      async function refreshDir(rel) {
        const node = nodes.get(rel);
        if (!node || node.type !== 'dir' || node.children === null) return;
        await loadChildren(rel);
        for (const c of node.children) {
          const child = nodes.get(c);
          if (child?.type === 'dir' && child.expanded) await refreshDir(c);
        }
      }
      async function refreshAll() { if (!state.ws) return; await refreshDir(ROOT); repaint(); }
      const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ROOT);
      async function refreshParent(rel) { await refreshDir(parentOf(rel)); repaint(); }

      async function toggle(rel, force) {
        const node = nodes.get(rel);
        if (!node || node.type !== 'dir') return;
        node.expanded = force === undefined ? !node.expanded : force;
        if (node.expanded && node.children === null) await loadChildren(rel);
        repaint();
      }

      function row(node, depth) {
        const isDir = node.type === 'dir';
        const git = gitDecorations.get(node.rel);
        const r = el('div', {
          class: `ide-tree-row${node.rel === selected ? ' selected' : ''}${git ? ` git-${git}` : ''}${dirty.has(node.rel) ? ' dirty' : ''}`,
          role: 'treeitem', 'aria-expanded': isDir ? String(!!node.expanded) : undefined, draggable: 'true', title: node.rel,
          style: { paddingLeft: `${8 + depth * 8}px` },
        });
        r.dataset.rel = node.rel;
        const twistie = el('span', 'ide-twistie', isDir && !iconTheme?.hidesExplorerArrows ? icon(node.expanded ? 'expand_more' : 'chevron_right') : null);
        r.append(twistie, fileIcon(node.name, { folder: isDir, expanded: node.expanded, languageId: isDir ? undefined : languageFor(node.name) }), el('span', 'ide-tree-label', node.name));
        if (git) r.append(el('span', 'ide-tree-badge', git === '?' ? 'U' : git));
        else if (dirty.has(node.rel)) r.append(el('span', 'ide-tree-dot', '●'));
        r.addEventListener('click', (e) => {
          selected = node.rel;
          if (isDir) toggle(node.rel);
          else { openFile(node.rel, { preview: true, focus: false }); repaintSelection(); }
          if (e.detail === 2 && !isDir) openFile(node.rel, { preview: false, pinned: true, focus: true });
        });
        r.addEventListener('contextmenu', (e) => { e.preventDefault(); selected = node.rel; repaintSelection(); itemMenu(node, e); });
        r.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-ide-path', node.rel); e.dataTransfer.effectAllowed = 'move'; });
        r.addEventListener('dragover', (e) => {
          if (!e.dataTransfer.types.includes('application/x-ide-path')) return;
          e.preventDefault();
          r.classList.add('drop-target');
        });
        r.addEventListener('dragleave', () => r.classList.remove('drop-target'));
        r.addEventListener('drop', async (e) => {
          r.classList.remove('drop-target');
          const from = e.dataTransfer.getData('application/x-ide-path');
          if (!from) return;
          e.preventDefault();
          const targetDir = isDir ? node.rel : parentOf(node.rel);
          await moveItem(from, targetDir);
        });
        return r;
      }

      function inputRow(depth, initial, onDone) {
        const input = el('input', { class: 'ide-tree-input', type: 'text', spellcheck: 'false', value: initial || '' });
        const wrap = el('div', { class: 'ide-tree-row editing', style: { paddingLeft: `${8 + depth * 8 + 16}px` } }, editing?.type === 'dir' ? fileIcon('', { folder: true }) : fileIcon(initial || 'file'), input);
        let finished = false;
        const finish = (commit) => {
          if (finished) return;
          finished = true;
          editing = null;
          onDone(commit ? input.value.trim() : '');
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); finish(true); }
          else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
          e.stopPropagation();
        });
        input.addEventListener('blur', () => finish(true));
        requestAnimationFrame(() => {
          input.focus();
          const dot = (initial || '').lastIndexOf('.');
          input.setSelectionRange(0, dot > 0 ? dot : (initial || '').length);
        });
        return wrap;
      }

      function repaint() {
        const container = el('div', { class: 'ide-tree', role: 'tree' });
        if (!state.ws) {
          viewEl.replaceChildren(el('div', 'ide-explorer-empty',
            el('p', null, 'You have not yet opened a folder.'),
            el('button', { class: 'ide-btn primary block', type: 'button', onclick: () => runCommand('workbench.action.files.openFolder') }, 'Open Folder'),
            el('p', 'ide-muted', 'Opening a folder lets the IDE read and write the files in it, and nothing else.')));
          return;
        }
        const rootNode = nodes.get(ROOT);
        const header = el('div', 'ide-section-header', icon(rootNode?.expanded ? 'expand_more' : 'chevron_right'), el('span', null, state.ws.name.toUpperCase()));
        header.addEventListener('click', () => toggle(ROOT));
        header.addEventListener('contextmenu', (e) => { e.preventDefault(); itemMenu(rootNode, e); });
        header.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-ide-path')) e.preventDefault(); });
        header.addEventListener('drop', (e) => { const from = e.dataTransfer.getData('application/x-ide-path'); if (from) { e.preventDefault(); moveItem(from, ROOT); } });
        const walk = (rel, depth) => {
          const node = nodes.get(rel);
          if (!node?.children) return;
          if (editing && editing.parent === rel && !editing.rename) container.append(inputRow(depth, '', editing.done));
          for (const c of node.children) {
            const child = nodes.get(c);
            if (!child) continue;
            if (editing?.rename === c) container.append(inputRow(depth, child.name, editing.done));
            else container.append(row(child, depth));
            if (child.type === 'dir' && child.expanded) walk(c, depth + 1);
          }
        };
        if (rootNode?.expanded) walk(ROOT, 0);
        viewEl.replaceChildren(header, container);
      }
      function repaintSelection() {
        for (const r of viewEl.querySelectorAll('.ide-tree-row')) r.classList.toggle('selected', r.dataset.rel === selected);
      }

      function selectedDir() {
        const node = nodes.get(selected);
        if (!node) return ROOT;
        return node.type === 'dir' ? node.rel : parentOf(node.rel);
      }
      async function newItem(type, parent = selectedDir()) {
        if (!state.ws) return;
        await toggle(parent, true);
        editing = {
          parent, type,
          done: async (name) => {
            repaint();
            if (!name) return;
            const err = validateName(name);
            if (err) { notify(err, 'error'); return; }
            const rel = normalizeRel(parent ? `${parent}/${name}` : name);
            const st = await ws().stat(state.ws.id, rel);
            if (st.exists) { notify(`A file or folder ${name} already exists at this location.`, 'error'); return; }
            if (type === 'dir') await ws().mkdir(state.ws.id, rel);
            else await ws().writeFile(state.ws.id, rel, '');
            await refreshParent(rel);
            selected = rel;
            repaint();
            if (type === 'file') openFile(rel, { preview: false, pinned: true });
          },
        };
        repaint();
      }
      async function renameItem(rel = selected) {
        const node = nodes.get(rel);
        if (!node || rel === ROOT) return;
        editing = {
          rename: rel,
          done: async (name) => {
            repaint();
            if (!name || name === node.name) return;
            const err = validateName(name);
            if (err) { notify(err, 'error'); return; }
            const parent = parentOf(rel);
            const to = parent ? `${parent}/${name}` : name;
            try {
              await ws().rename(state.ws.id, rel, to);
              await afterMove(rel, to);
            } catch (e) { notify(e.message || String(e), 'error'); }
          },
        };
        repaint();
      }
      async function moveItem(from, targetDir) {
        const name = from.split('/').pop();
        const to = targetDir ? `${targetDir}/${name}` : name;
        if (to === from || to.startsWith(`${from}/`)) return;
        try {
          await ws().rename(state.ws.id, from, to);
          await afterMove(from, to);
        } catch (e) { notify(e.message || String(e), 'error'); }
      }
      // Open editors follow a moved / renamed file.
      async function afterMove(from, to) {
        for (const doc of [...docs.values()]) {
          if (doc.kind !== 'file' || !(doc.path === from || doc.path.startsWith(`${from}/`))) continue;
          const newRel = to + doc.path.slice(from.length);
          const content = doc.model.getValue();
          const wasDirty = isDirty(doc);
          const oldKey = doc.key;
          const newDoc = await loadFileDoc(newRel);
          if (wasDirty && newDoc.model) newDoc.model.setValue(content);
          for (const g of groups) {
            for (const t of g.tabs) if (t.key === oldKey) t.key = newDoc.key;
            if (g.activeKey === oldKey) { g.activeKey = null; showInGroup(g, newDoc.key, { focus: false }); }
            renderTabs(g);
          }
          docs.delete(oldKey);
          doc.model.dispose();
        }
        await refreshDir(parentOf(from));
        await refreshDir(parentOf(to));
        selected = to;
        repaint();
        saveSessionSoon();
        views.scm?.refreshSoon();
      }
      async function deleteItem(rel = selected) {
        const node = nodes.get(rel);
        if (!node || rel === ROOT) return;
        if (settings.get('explorer.confirmDelete')) {
          const choice = await dialog(root, {
            title: `Are you sure you want to delete '${node.name}'${node.type === 'dir' ? ' and its contents' : ''}?`,
            message: 'You can restore it from the Recycle Bin.', buttons: ['Move to Recycle Bin', 'Cancel'], severity: 'warning',
          });
          if (choice !== 0) return;
        }
        try {
          await ws().delete(state.ws.id, rel);
          for (const g of groups) for (const t of g.tabs.slice()) {
            const d = docs.get(t.key);
            if (d?.kind === 'file' && (d.path === rel || d.path.startsWith(`${rel}/`))) { d.savedVersion = d.model?.getAlternativeVersionId(); await closeEditor(g, t.key, { force: true }); }
          }
          await refreshParent(rel);
          views.scm?.refreshSoon();
        } catch (e) { notify(e.message || String(e), 'error'); }
      }
      function itemMenu(node, e) {
        const isDir = node.type === 'dir';
        const isRoot = node.rel === ROOT;
        contextMenu(e.clientX, e.clientY, [
          isDir && { label: 'New File…', run: () => newItem('file', node.rel) },
          isDir && { label: 'New Folder…', run: () => newItem('dir', node.rel) },
          !isDir && { label: 'Open to the Side', keybinding: 'ctrl+enter', run: async () => { const doc = await loadFileDoc(node.rel); const g = groups.length < 3 ? createGroup(groups.indexOf(ensureGroup()) + 1) : groups[groups.length - 1]; openDoc(doc, { group: g, preview: false }); } },
          { label: 'Reveal in File Explorer', run: () => ws().reveal(state.ws.id, node.rel) },
          { label: 'Open in Integrated Terminal', run: () => newTerminal(isDir ? node.rel : parentOf(node.rel)) },
          isDir && { label: 'Find in Folder…', run: () => { showSidebar('search'); views.search?.setInclude(node.rel ? `${node.rel}/**` : ''); } },
          { separator: true },
          { label: 'Copy Path', run: async () => navigator.clipboard.writeText(await ws().absolutePath(state.ws.id, node.rel)) },
          { label: 'Copy Relative Path', run: () => navigator.clipboard.writeText(node.rel) },
          { separator: true },
          !isRoot && { label: 'Rename…', keybinding: 'f2', run: () => renameItem(node.rel) },
          !isRoot && { label: 'Delete', keybinding: 'delete', run: () => deleteItem(node.rel) },
          isRoot && { label: 'Refresh Explorer', run: refreshAll },
          isRoot && { label: 'Close Folder', run: () => runCommand('workbench.action.closeFolder') },
        ]);
      }

      viewEl.addEventListener('keydown', async (e) => {
        if (e.target !== viewEl) return;
        const rows = [...viewEl.querySelectorAll('.ide-tree-row[data-rel]')];
        const i = rows.findIndex((r) => r.dataset.rel === selected);
        const node = nodes.get(selected);
        if (e.key === 'ArrowDown') { e.preventDefault(); selected = rows[Math.min(rows.length - 1, i + 1)]?.dataset.rel ?? selected; repaintSelection(); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); selected = rows[Math.max(0, i - 1)]?.dataset.rel ?? selected; repaintSelection(); }
        else if (e.key === 'ArrowRight' && node?.type === 'dir') { e.preventDefault(); toggle(selected, true); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); if (node?.type === 'dir' && node.expanded) toggle(selected, false); else { selected = parentOf(selected); repaint(); } }
        else if (e.key === 'Enter' && node) { e.preventDefault(); if (node.type === 'dir') toggle(selected); else openFile(selected, { preview: false, pinned: true }); }
        else if (e.key === 'F2') { e.preventDefault(); renameItem(); }
        else if (e.key === 'Delete') { e.preventDefault(); deleteItem(); }
        rows.find((r) => r.dataset.rel === selected)?.scrollIntoView({ block: 'nearest' });
      });

      async function reveal(rel, focus = false) {
        if (!state.ws || !rel) return;
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join('/');
          const node = nodes.get(dir);
          if (!node) await refreshDir(parentOf(dir));
          const n = nodes.get(dir);
          if (n && n.type === 'dir') { n.expanded = true; if (n.children === null) await loadChildren(dir); }
        }
        selected = rel;
        repaint();
        viewEl.querySelector(`.ide-tree-row[data-rel="${CSS.escape(rel)}"]`)?.scrollIntoView({ block: 'nearest' });
        if (focus) viewEl.focus();
      }
      let revealTimer = null;
      function revealActive() {
        clearTimeout(revealTimer);
        revealTimer = setTimeout(() => {
          const doc = docs.get(activeGroup?.activeKey);
          if (doc?.path && doc.kind === 'file' && state.sidebarView === 'explorer') reveal(doc.path);
        }, 60);
      }
      function markDirty(rel, isDirtyNow) {
        if (!rel) return;
        if (isDirtyNow === dirty.has(rel)) return;
        if (isDirtyNow) dirty.add(rel); else dirty.delete(rel);
        const r = viewEl.querySelector(`.ide-tree-row[data-rel="${CSS.escape(rel)}"]`);
        if (r) r.replaceWith(row(nodes.get(rel), Number.parseInt(r.style.paddingLeft, 10) ? (Number.parseInt(r.style.paddingLeft, 10) - 8) / 8 : 0));
      }
      function setGitDecorations(map) {
        gitDecorations = map;
        // A folder shows the strongest change below it.
        for (const [rel, s] of [...map]) {
          let p = parentOf(rel);
          while (p) { if (!gitDecorations.has(`${p}`)) gitDecorations.set(p, s === 'D' ? 'M' : s); p = parentOf(p); }
        }
        repaint();
      }
      settings.onChange(() => { const before = isExcluded; isExcluded = globTester(settings.get('files.exclude')); if (before !== isExcluded) refreshAll(); });

      return {
        el: viewEl,
        actions: () => state.ws ? [
          el('button', { class: 'ide-icon-btn', type: 'button', title: 'New File…', onclick: () => newItem('file') }, icon('note_add')),
          el('button', { class: 'ide-icon-btn', type: 'button', title: 'New Folder…', onclick: () => newItem('dir') }, icon('create_new_folder')),
          el('button', { class: 'ide-icon-btn', type: 'button', title: 'Refresh Explorer', onclick: refreshAll }, icon('refresh')),
          el('button', { class: 'ide-icon-btn', type: 'button', title: 'Collapse Folders in Explorer', onclick: () => { for (const n of nodes.values()) if (n.rel) n.expanded = false; repaint(); } }, icon('unfold_less')),
        ] : [],
        onShow: () => revealActive(),
        reset, refreshAll, refreshParent, refreshDir, reveal, revealActive, repaint, markDirty, setGitDecorations, newItem,
      };
    }

    function validateName(name) {
      if (!name.trim()) return 'A file or folder name must be provided.';
      if (/[<>:"\\|?*\x00-\x1f]/.test(name)) return `The name ${name} is not valid as a file or folder name.`;
      if (/(^|\/)\.\.?(\/|$)/.test(name)) return 'That name is not allowed.';
      return '';
    }
    function validateRel(value) {
      const v = (value || '').trim();
      if (!v) return 'A file path must be provided.';
      if (/^[a-zA-Z]:|^[\\/]/.test(v)) return 'Use a path inside the open folder (no drive letter or leading slash).';
      if (v.split(/[\\/]/).some((p) => p === '..')) return 'The path can\'t leave the open folder.';
      if (/[<>:"|?*\x00-\x1f]/.test(v)) return 'That path contains characters that aren\'t allowed.';
      return '';
    }
    const normalizeRel = (v) => v.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/\/$/, '');

    // ================================================================ panel: terminal, problems, output
    const panelTabs = el('div', { class: 'ide-panel-tabs', role: 'tablist' });
    const panelActions = el('div', 'ide-panel-actions');
    const panelBody = el('div', 'ide-panel-body');
    panel.append(el('div', 'ide-panel-header', panelTabs, panelActions), panelBody);
    const panelViews = {
      problems: { title: 'Problems', el: el('div', 'ide-problems') },
      output: { title: 'Output', el: el('pre', 'ide-output') },
      terminal: { title: 'Terminal', el: el('div', 'ide-terminals') },
    };
    function renderPanelTabs() {
      panelTabs.replaceChildren(...Object.entries(panelViews).map(([id, v]) => {
        const count = id === 'problems' ? problemCount() : 0;
        const b = el('button', { class: `ide-panel-tab${state.panelView === id ? ' active' : ''}`, type: 'button', role: 'tab' }, v.title.toUpperCase(), count ? el('span', 'ide-count', String(count)) : null);
        b.addEventListener('click', () => showPanel(id));
        return b;
      }));
      panelActions.replaceChildren(...(state.panelView === 'terminal' ? terminalActions() : []),
        el('button', { class: 'ide-icon-btn', type: 'button', title: 'Maximize Panel Size', onclick: () => { state.panelHeight = state.panelHeight > center.clientHeight * 0.7 ? 240 : center.clientHeight - 80; applyLayout(); } }, icon('expand_less')),
        el('button', { class: 'ide-icon-btn', type: 'button', title: `Close Panel (${core.prettyKey('ctrl+j')})`, onclick: () => togglePanel(false) }, icon('close')));
    }
    function showPanel(id) {
      state.panelView = id;
      state.panelVisible = true;
      panelBody.replaceChildren(panelViews[id].el);
      renderPanelTabs();
      if (id === 'problems') renderProblems();
      if (id === 'terminal') { if (!terminals.length) newTerminal(); else activateTerminal(activeTerminal || terminals[0]); }
      applyLayout();
      saveSessionSoon();
    }
    function togglePanel(force) {
      state.panelVisible = force === undefined ? !state.panelVisible : force;
      if (state.panelVisible) showPanel(state.panelView);
      else { applyLayout(); activeGroup?.editor?.focus(); }
      saveSessionSoon();
    }

    // -- problems
    const problemCount = () => monaco.editor.getModelMarkers({}).filter((m) => m.severity >= monaco.MarkerSeverity.Warning).length;
    function renderProblems() {
      const markers = monaco.editor.getModelMarkers({}).filter((m) => m.severity >= monaco.MarkerSeverity.Info);
      const byUri = new Map();
      for (const m of markers) { const k = m.resource.toString(); if (!byUri.has(k)) byUri.set(k, []); byUri.get(k).push(m); }
      const view = panelViews.problems.el;
      view.replaceChildren();
      if (!markers.length) { view.append(el('div', 'ide-muted ide-pad', 'No problems have been detected in the workspace.')); return; }
      for (const [uri, list] of byUri) {
        const doc = [...docs.values()].find((d) => d.model && d.model.uri.toString() === uri);
        const name = doc ? (doc.path || docName(doc)) : uri;
        view.append(el('div', 'ide-problem-file', fileIcon(name.split('/').pop()), el('span', null, name.split('/').pop()), el('span', 'ide-muted', name), el('span', 'ide-count', String(list.length))));
        for (const m of list.sort((a, b) => a.startLineNumber - b.startLineNumber)) {
          const sev = m.severity === monaco.MarkerSeverity.Error ? 'error' : m.severity === monaco.MarkerSeverity.Warning ? 'warning' : 'info';
          const r = el('div', 'ide-problem', icon(sev, `sev-${sev}`), el('span', null, m.message), el('span', 'ide-muted', `${m.source || ''}${m.code ? `(${typeof m.code === 'object' ? m.code.value : m.code})` : ''} [Ln ${m.startLineNumber}, Col ${m.startColumn}]`));
          r.addEventListener('click', () => {
            if (!doc) return;
            const g = groups.find((x) => x.tabs.some((t) => t.key === doc.key)) || ensureGroup();
            openDoc(doc, { group: g, selection: new monaco.Selection(m.startLineNumber, m.startColumn, m.endLineNumber, m.endColumn) });
          });
          view.append(r);
        }
      }
    }
    monaco.editor.onDidChangeMarkers(() => {
      updateStatus();
      if (state.panelVisible && state.panelView === 'problems') renderProblems();
      renderPanelTabs();
    });

    // -- output (Git commands and messages)
    function output(text) {
      const pre = panelViews.output.el;
      pre.textContent += `${text}\n`;
      if (pre.textContent.length > 200000) pre.textContent = pre.textContent.slice(-150000);
      pre.scrollTop = pre.scrollHeight;
    }

    // -- terminals (xterm.js + the app's terminals, started in the open folder)
    const terminals = [];
    let activeTerminal = null;
    let xtermReady = null;
    let shells = [];
    function terminalTheme() {
      const cs = getComputedStyle(root);
      const v = (n) => cs.getPropertyValue(n).trim();
      const light = root.classList.contains('ide-light');
      return { background: v('--ide-panel') || '#181818', foreground: v('--ide-fg') || '#cccccc', cursor: v('--ide-fg') || '#cccccc', selectionBackground: light ? '#add6ff' : '#264f78', black: light ? '#000000' : '#000000' };
    }
    async function ensureXterm() {
      xtermReady ||= (async () => {
        if (!document.querySelector('link[data-ide-xterm]')) {
          document.head.append(el('link', { rel: 'stylesheet', href: `${ASSET_BASE}vendor/xterm.css`, 'data-ide-xterm': 'true' }));
        }
        if (!window.Terminal) await loadScriptNoAmd(`${ASSET_BASE}vendor/xterm.js`);
        if (!window.FitAddon) await loadScriptNoAmd(`${ASSET_BASE}vendor/addon-fit.js`);
        try { shells = await native().pty.shells(); } catch { shells = []; }
      })();
      return xtermReady;
    }
    async function newTerminal(subdir = '', shellId) {
      await ensureXterm();
      const TerminalCtor = typeof window.Terminal === 'function' ? window.Terminal : window.Terminal?.Terminal;
      const FitCtor = typeof window.FitAddon === 'function' ? window.FitAddon : window.FitAddon?.FitAddon;
      const profile = shellId || settings.get('terminal.integrated.defaultProfile') || shells[0]?.id;
      const host = el('div', 'ide-terminal');
      const term = new TerminalCtor({ fontFamily: settings.get('editor.fontFamily'), fontSize: settings.get('terminal.integrated.fontSize') + state.zoom, cursorBlink: true, allowProposedApi: true, theme: terminalTheme(), scrollback: 5000 });
      const fit = new FitCtor();
      term.loadAddon(fit);
      const t = { id: Math.random().toString(36).slice(2), term, fit, host, session: null, title: shells.find((s) => s.id === profile)?.label || 'terminal', exited: false };
      terminals.push(t);
      panelViews.terminal.el.append(host);
      term.open(host);
      term.attachCustomKeyEventHandler((e) => {
        if (e.type !== 'keydown') return true;
        const k = core.eventKey(e);
        if (k === 'ctrl+shift+c') { navigator.clipboard.writeText(term.getSelection()); return false; }
        if (k === 'ctrl+shift+v' || (k === 'ctrl+v')) { navigator.clipboard.readText().then((x) => term.paste(x)); return false; }
        if (k === 'ctrl+c' && term.hasSelection()) { navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); return false; }
        // Workbench shortcuts work from the terminal too (like VS Code's "commands to skip shell").
        if (core.KEYBINDINGS.some(([key]) => key === k || key.startsWith(`${k} `)) && !['ctrl+w'].includes(k)) return false;
        return true;
      });
      term.onData((data) => { if (t.session) native().pty.write(t.session.session, data).catch(() => {}); else if (t.exited) restartTerminal(t); });
      term.onResize(({ cols, rows }) => { if (t.session) native().pty.resize(t.session.session, cols, rows).catch(() => {}); });
      activateTerminal(t);
      state.panelVisible = true;
      state.panelView = 'terminal';
      panelBody.replaceChildren(panelViews.terminal.el);
      renderPanelTabs();
      applyLayout();
      await startShell(t, profile, subdir);
      return t;
    }
    async function startShell(t, profile, subdir = '') {
      try { t.fit.fit(); } catch { /* hidden */ }
      try {
        t.session = await native().pty.open({
          shell: profile, cols: t.term.cols, rows: t.term.rows,
          workspace: state.ws ? { id: state.ws.id, path: subdir } : undefined,
          onData: (data) => t.term.write(data),
          onExit: (code) => {
            t.session = null;
            t.exited = true;
            t.term.write(`\r\n\x1b[90mThe terminal process exited with code ${code}. Press any key to start it again.\x1b[0m\r\n`);
          },
        });
        t.profile = profile;
        t.subdir = subdir;
      } catch (e) { t.term.write(`\x1b[31m${e.message || e}\x1b[0m\r\n`); }
    }
    function restartTerminal(t) { t.exited = false; t.term.reset(); startShell(t, t.profile, t.subdir); }
    function activateTerminal(t) {
      activeTerminal = t;
      for (const x of terminals) x.host.hidden = x !== t;
      renderPanelTabs();
      requestAnimationFrame(() => { try { t.fit.fit(); } catch { /* hidden */ } t.term.focus(); });
    }
    async function killTerminal(t = activeTerminal) {
      if (!t) return;
      await t.session?.close().catch(() => {});
      t.term.dispose();
      t.host.remove();
      terminals.splice(terminals.indexOf(t), 1);
      activeTerminal = terminals[terminals.length - 1] || null;
      if (activeTerminal) activateTerminal(activeTerminal);
      else togglePanel(false);
      renderPanelTabs();
    }
    function terminalActions() {
      const select = el('select', { class: 'ide-select', title: 'Terminals' });
      terminals.forEach((t, i) => select.append(el('option', { value: t.id, selected: t === activeTerminal || undefined }, `${i + 1}: ${t.title}`)));
      select.addEventListener('change', () => activateTerminal(terminals.find((t) => t.id === select.value)));
      const profileBtn = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Launch Profile…' }, icon('expand_more'));
      profileBtn.addEventListener('click', async (e) => {
        await ensureXterm();
        const r = e.currentTarget.getBoundingClientRect();
        contextMenu(r.left, r.bottom, shells.map((s) => ({ label: s.label, run: () => newTerminal('', s.id) })));
      });
      return [
        terminals.length ? select : null,
        el('button', { class: 'ide-icon-btn', type: 'button', title: `New Terminal (${core.prettyKey('ctrl+shift+`')})`, onclick: () => newTerminal() }, icon('add')),
        profileBtn,
        el('button', { class: 'ide-icon-btn', type: 'button', title: 'Clear', onclick: () => activeTerminal?.term.clear() }, icon('mop')),
        el('button', { class: 'ide-icon-btn', type: 'button', title: 'Kill Terminal', onclick: () => killTerminal() }, icon('delete')),
      ].filter(Boolean);
    }

    // ================================================================ status bar
    const sbLeft = el('div', 'ide-status-left');
    const sbRight = el('div', 'ide-status-right');
    const sbMessage = el('span', 'ide-status-message');
    statusBar.append(sbLeft, sbMessage, sbRight);
    core.setStatusSink((text) => { sbMessage.textContent = text; });
    let branchInfo = null; // { branch, ahead, behind }
    function sbItem(content, title, onClick) {
      const b = el('button', { class: 'ide-status-item', type: 'button', title: title || '' }, ...content);
      if (onClick) b.addEventListener('click', onClick); else b.disabled = true;
      return b;
    }
    function updateStatus() {
      const markers = monaco.editor.getModelMarkers({});
      const errors = markers.filter((m) => m.severity === monaco.MarkerSeverity.Error).length;
      const warnings = markers.filter((m) => m.severity === monaco.MarkerSeverity.Warning).length;
      sbLeft.replaceChildren(...[
        branchInfo?.branch ? sbItem([icon('account_tree'), `${branchInfo.branch}${branchInfo.dirty ? '*' : ''}`, branchInfo.ahead || branchInfo.behind ? ` ${branchInfo.behind ? `${branchInfo.behind}↓` : ''} ${branchInfo.ahead ? `${branchInfo.ahead}↑` : ''}` : ''], 'Checkout branch…', () => runCommand('git.checkout')) : null,
        sbItem([icon('error'), String(errors), icon('warning'), String(warnings)], 'No Problems', () => { togglePanel(true); showPanel('problems'); }),
      ].filter(Boolean));
      const doc = docs.get(activeGroup?.activeKey);
      const editor = activeGroup?.editor;
      const items = [];
      if (doc?.model && doc.kind !== 'diff' && editor?.getModel() === doc.model) {
        const sel = editor.getSelection();
        const selLen = sel ? doc.model.getValueInRange(sel).length : 0;
        items.push(sbItem([`Ln ${sel?.positionLineNumber || 1}, Col ${sel?.positionColumn || 1}${selLen ? ` (${selLen} selected)` : ''}`], 'Go to Line/Column', () => runCommand('workbench.action.gotoLine')));
        const opts = doc.model.getOptions();
        items.push(sbItem([`${opts.insertSpaces ? 'Spaces' : 'Tab Size'}: ${opts.tabSize}`], 'Select Indentation', () => pickIndentation(doc)));
        items.push(sbItem([doc.bom ? 'UTF-8 with BOM' : 'UTF-8'], 'Select Encoding', () => toggleBom(doc)));
        items.push(sbItem([doc.model.getEOL() === '\r\n' ? 'CRLF' : 'LF'], 'Select End of Line Sequence', () => toggleEol(doc)));
        items.push(sbItem([languageName(doc.model.getLanguageId())], 'Select Language Mode', () => pickLanguage(doc)));
      }
      items.push(sbItem([icon('notifications')], 'Notifications'));
      sbRight.replaceChildren(...items);
    }
    async function pickIndentation(doc) {
      const choice = await pick(root, [
        { label: 'Indent Using Spaces', id: 'spaces' }, { label: 'Indent Using Tabs', id: 'tabs' }, { separator: true },
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ label: `Tab Size: ${n}`, id: `size:${n}` })),
        { separator: true }, { label: 'Detect Indentation from Content', id: 'detect' },
      ], { placeholder: 'Select Action' });
      if (!choice) return;
      if (choice.id === 'spaces') doc.model.updateOptions({ insertSpaces: true });
      else if (choice.id === 'tabs') doc.model.updateOptions({ insertSpaces: false });
      else if (choice.id === 'detect') doc.model.detectIndentation(true, 4);
      else doc.model.updateOptions({ tabSize: Number(choice.id.split(':')[1]) });
      updateStatus();
    }
    function toggleEol(doc) {
      doc.model.pushEOL(doc.model.getEOL() === '\r\n' ? monaco.editor.EndOfLineSequence.LF : monaco.editor.EndOfLineSequence.CRLF);
      updateStatus();
    }
    async function toggleBom(doc) {
      const choice = await pick(root, [{ label: 'Save with Encoding: UTF-8', id: 'utf8' }, { label: 'Save with Encoding: UTF-8 with BOM', id: 'bom' }], { placeholder: 'Select Action' });
      if (!choice) return;
      doc.bom = choice.id === 'bom';
      await saveDoc(doc);
      updateStatus();
    }
    async function pickLanguage(doc) {
      const langs = monaco.languages.getLanguages().map((l) => ({ label: l.aliases?.[0] || l.id, description: `(${l.id})`, id: l.id })).sort((a, b) => a.label.localeCompare(b.label));
      const choice = await pick(root, langs, { placeholder: 'Select Language Mode' });
      if (!choice) return;
      monaco.editor.setModelLanguage(doc.model, choice.id);
      doc.languageId = choice.id;
      updateStatus();
    }

    // ================================================================ layout + sashes
    function applyLayout() {
      sidebar.hidden = !state.sidebarVisible;
      sidebarSash.hidden = !state.sidebarVisible;
      root.style.setProperty('--ide-sidebar-width', `${state.sidebarWidth}px`);
      panel.hidden = !state.panelVisible;
      panelSash.hidden = !state.panelVisible;
      root.style.setProperty('--ide-panel-height', `${state.panelHeight}px`);
      layoutSoon();
    }
    let layoutFrame = 0;
    function layoutSoon() {
      if (layoutFrame) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        for (const g of groups) { try { g.editor?.layout(); g.diffEditor?.layout(); } catch { /* hidden */ } }
        if (activeTerminal && state.panelVisible) { try { activeTerminal.fit.fit(); } catch { /* hidden */ } }
      });
    }
    new ResizeObserver(() => layoutSoon()).observe(root);
    function dragSash(sash, onMove) {
      sash.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        sash.setPointerCapture(e.pointerId);
        sash.classList.add('active');
        const move = (ev) => { onMove(ev); applyLayout(); };
        const up = () => { sash.removeEventListener('pointermove', move); sash.classList.remove('active'); saveSessionSoon(); };
        sash.addEventListener('pointermove', move);
        sash.addEventListener('pointerup', up, { once: true });
      });
    }
    dragSash(sidebarSash, (e) => { state.sidebarWidth = Math.max(170, Math.min(root.clientWidth * 0.6, e.clientX - activityBar.getBoundingClientRect().right)); });
    dragSash(panelSash, (e) => { const r = center.getBoundingClientRect(); state.panelHeight = Math.max(80, Math.min(r.height - 80, r.bottom - e.clientY)); });

    // ================================================================ workspace (open folder)
    let unwatch = null;
    let fileListCache = null;
    async function openWorkspace(folder) {
      if (state.ws?.id === folder.id) return;
      if (state.ws && !(await closeWorkspace())) return;
      state.ws = { id: folder.id, name: folder.name, path: folder.path };
      await ws().touch(folder.id).catch(() => {});
      await ws().watch(folder.id).catch(() => {});
      unwatch?.();
      unwatch = ws().onChanged(({ id, paths }) => { if (id === state.ws?.id) onFilesChanged(paths); });
      fileListCache = null;
      await explorer.reset();
      showSidebar(state.sidebarView || 'explorer');
      for (const v of Object.values(views)) v.onWorkspace?.();
      renderWelcome();
      saveSessionSoon();
    }
    async function closeWorkspace() {
      for (const g of groups.slice()) { if (!(await closeAll(g))) return false; }
      if (state.ws) await ws().unwatch(state.ws.id).catch(() => {});
      unwatch?.();
      unwatch = null;
      state.ws = null;
      fileListCache = null;
      branchInfo = null;
      await explorer.reset();
      for (const v of Object.values(views)) v.onWorkspace?.();
      for (const t of terminals.slice()) await killTerminal(t);
      updateStatus();
      renderWelcome();
      saveSessionSoon();
      return true;
    }
    async function pickFolder() {
      const folder = await ws().pick('Open Folder');
      if (folder) await openWorkspace(folder);
    }

    // Files changed on disk (by us or by other programs).
    let changeTimer = null;
    const changedPaths = new Set();
    function onFilesChanged(paths) {
      for (const p of paths) changedPaths.add(p);
      clearTimeout(changeTimer);
      changeTimer = setTimeout(async () => {
        const list = [...changedPaths];
        changedPaths.clear();
        fileListCache = null;
        const dirs = new Set(list.map((p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')));
        for (const d of dirs) await explorer.refreshDir(d);
        explorer.repaint();
        for (const rel of list) {
          const doc = docs.get(fileKey(rel));
          if (!doc?.model) continue;
          const st = await ws().stat(state.ws.id, rel).catch(() => ({ exists: false }));
          if (!st.exists) { doc.deletedOnDisk = true; continue; }
          if (Math.abs(st.mtime - doc.mtime) < 1) continue; // our own save
          if (!isDirty(doc)) {
            const res = await ws().readFile(state.ws.id, rel).catch(() => null);
            if (res && typeof res.content === 'string' && res.content !== doc.model.getValue()) {
              doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text: res.content }], () => null);
              doc.savedVersion = doc.model.getAlternativeVersionId();
            }
            doc.mtime = st.mtime;
            refreshDocUi(doc);
          } else if (!doc.conflict) {
            doc.conflict = true;
            refreshDocUi(doc);
            notify(`${doc.name} was changed on disk, and you have unsaved changes.`, 'warning', [
              { label: 'Compare', run: async () => { const res = await ws().readFile(state.ws.id, rel); openDiff({ key: `diff:disk:${rel}`, title: `${doc.name} (on disk) ↔ (yours)`, original: res.content || '', modifiedModel: doc.model, path: rel }); } },
              { label: 'Use the File on Disk', run: async () => { const res = await ws().readFile(state.ws.id, rel); doc.model.setValue(res.content || ''); doc.savedVersion = doc.model.getAlternativeVersionId(); doc.mtime = res.mtime; doc.conflict = false; refreshDocUi(doc); } },
              { label: 'Keep Mine', run: () => { doc.mtime = st.mtime; doc.conflict = false; refreshDocUi(doc); } },
            ], 0);
          }
        }
        views.scm?.refreshSoon();
      }, 250);
    }

    async function fileList() {
      if (!state.ws) return [];
      fileListCache ||= ws().listFiles(state.ws.id, excludedNames()).catch(() => []);
      return fileListCache;
    }

    // ================================================================ quick open + palette + go to line
    function quickOpen(initial = '') {
      quickInput(root, {
        placeholder: state.ws ? 'Search files by name (append : to go to line, > for commands)' : 'Type > for commands, or open a folder to search files',
        value: initial,
        selectValue: !initial,
        prefixes: { '>': commandItems, ':': lineItems },
        provider: async (value) => {
          const q = value.trim().replace(/\\/g, '/');
          if (!q) {
            const recent = mru.map((k) => docs.get(k)).filter((d) => d && d.kind !== 'diff').slice(0, 12)
              .map((d) => ({ label: docName(d), description: d.path ? d.path.split('/').slice(0, -1).join('/') : '', iconNode: fileIcon(docName(d)), doc: d }));
            return recent.length ? [{ separator: true, label: 'recently opened' }, ...recent] : [];
          }
          const [query, line] = q.split(':');
          const files = await fileList();
          const scored = [];
          for (const rel of files) {
            const name = rel.slice(rel.lastIndexOf('/') + 1);
            const m = fuzzy(query, name);
            const mp = m ? null : fuzzy(query, rel);
            if (!m && !mp) continue;
            const score = m ? m.score + 50 : mp.score;
            scored.push({ rel, name, score, positions: m ? m.positions : [] });
            if (scored.length > 5000) break;
          }
          scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
          return scored.slice(0, 80).map((s) => ({ label: s.name, positions: s.positions, description: s.rel.includes('/') ? s.rel.slice(0, s.rel.lastIndexOf('/')) : '', iconNode: fileIcon(s.name), rel: s.rel, line: line ? Number(line) : 0 }));
        },
        onAccept: (item) => {
          if (item.command) return runCommand(item.command);
          if (item.lineNumber) return gotoLine(item.lineNumber, item.column);
          if (item.doc) return openDoc(item.doc, { preview: false, pinned: true });
          if (item.rel) openFile(item.rel, { preview: false, pinned: true, selection: item.line ? new monaco.Selection(item.line, 1, item.line, 1) : undefined });
        },
      });
    }
    function commandItems(value) {
      const list = [...core.commands.values()].filter((c) => !c.when || c.when())
        .map((c) => ({ label: c.category ? `${c.category}: ${c.title}` : c.title, command: c.id, keybinding: core.keyForCommand(c.id) }));
      // The active editor's own actions (Format Document, Fold All, Change All Occurrences...).
      const editor = activeGroup?.editor;
      if (editor && editor.getModel()) {
        for (const a of editor.getSupportedActions()) {
          if (!a.label || list.some((x) => x.label === a.label)) continue;
          const id = `__editor:${a.id}`;
          if (!core.commands.has(id)) registerCommand(id, a.label, () => { const ed = activeGroup?.editor; ed?.focus(); return ed?.getAction(a.id)?.run(); }, { when: () => false });
          list.push({ label: a.label, command: id });
        }
      }
      const q = value.trim();
      if (!q) return list.sort((a, b) => a.label.localeCompare(b.label));
      return list.map((it) => { const m = fuzzy(q, it.label); return m ? { ...it, positions: m.positions, _s: m.score } : null; }).filter(Boolean).sort((a, b) => b._s - a._s);
    }
    function lineItems(value) {
      const editor = activeGroup?.editor;
      const model = editor?.getModel();
      if (!model) return [{ label: 'Open a text editor first to go to a line.', disabled: true }];
      const [l, c] = value.split(/[:,]/).map((x) => Number.parseInt(x, 10));
      const lines = model.getLineCount();
      if (!l) return [{ label: `Current Line: ${editor.getPosition().lineNumber}, Character: ${editor.getPosition().column}. Type a line number between 1 and ${lines} to navigate to.`, lineNumber: 0 }];
      const line = Math.max(1, Math.min(lines, l));
      return [{ label: `Go to line ${line}${c ? `, character ${c}` : ''}.`, lineNumber: line, column: c || 1 }];
    }
    function gotoLine(line, column = 1) {
      const editor = activeGroup?.editor;
      if (!editor || !line) return;
      editor.setPosition({ lineNumber: line, column });
      editor.revealLineInCenter(line);
      editor.focus();
    }

    // ================================================================ settings + keybindings editors
    async function openSettings() {
      let doc = docs.get('settings:');
      if (!doc) {
        monaco.editor.getModel(SETTINGS_URI)?.dispose();
        const model = monaco.editor.createModel(settings.text || '{\n}\n', 'json', SETTINGS_URI);
        model.updateOptions({ tabSize: 2, insertSpaces: true });
        doc = createDoc('settings:', { kind: 'settings', name: 'settings.json', model });
      }
      openDoc(doc, { preview: false, pinned: true });
    }
    function openKeybindings() {
      const text = ['// Keyboard shortcuts (read-only). Monaco\'s own editing shortcuts (Ctrl+D, Alt+Up/Down, Ctrl+/,', '// Shift+Alt+F, F2, F12...) work as in VS Code.', '[',
        ...core.KEYBINDINGS.map(([key, cmd], i, arr) => `  { "key": "${key.replace(/\\/g, '\\\\')}", "command": "${cmd}" }${i < arr.length - 1 ? ',' : ''}  // ${core.commands.get(cmd)?.title || ''}`), ']', ''].join('\n');
      let doc = docs.get('keybindings:');
      if (!doc) {
        const model = monaco.editor.createModel(text, 'jsonc' in {} ? 'jsonc' : 'json', monaco.Uri.parse('ide-settings:/keybindings.json'));
        doc = createDoc('keybindings:', { kind: 'settings-ro', name: 'Keyboard Shortcuts', model, readonly: true });
      }
      openDoc(doc, { preview: false, pinned: true });
    }
    settings.onChange(async () => {
      const opts = editorOptions();
      for (const g of groups) { g.editor?.updateOptions(opts); g.diffEditor?.updateOptions(opts); }
      for (const d of docs.values()) if (d.model && d.kind === 'file') applyModelOptions(d.model);
      for (const t of terminals) { t.term.options.fontSize = settings.get('terminal.integrated.fontSize') + state.zoom; t.term.options.fontFamily = settings.get('editor.fontFamily'); try { t.fit.fit(); } catch { /* hidden */ } }
      await applyTheme();
      await applyIconTheme();
    });

    // ================================================================ theme pickers
    async function selectTheme() {
      const all = await ext.themes();
      const current = settings.get('workbench.colorTheme');
      const groupsByUi = [['vs', 'light themes'], ['vs-dark', 'dark themes'], ['hc-black', 'high contrast themes'], ['hc-light', 'high contrast themes']];
      const items = [];
      for (const [ui, label] of groupsByUi) {
        const list = all.filter((t) => t.uiTheme === ui);
        if (!list.length) continue;
        if (!items.some((i) => i.separator && i.label === label)) items.push({ separator: true, label });
        for (const t of list) items.push({ label: t.label, description: t.extName || '', id: t.id });
      }
      const choice = await pick(root, items, { placeholder: 'Select Color Theme (Up/Down Keys to Preview)', onFocus: (item) => applyTheme(item.id) });
      if (choice) await settings.set('workbench.colorTheme', choice.id);
      else await applyTheme(current);
    }
    async function selectIconTheme() {
      const all = await ext.iconThemes();
      const choice = await pick(root, all.map((t) => ({ label: t.label, description: t.extName || '', id: t.id })), { placeholder: 'Select File Icon Theme' });
      if (choice) await settings.set('workbench.iconTheme', choice.id);
    }

    // ================================================================ keybindings inside Monaco
    // Monaco gets our workbench shortcuts as its own commands, so they win over its defaults (e.g. F1) and
    // chords like Ctrl+K Ctrl+O work while typing.
    function toMonacoKey(part) {
      const KM = monaco.KeyMod;
      const KC = monaco.KeyCode;
      const bits = part.split('+');
      const key = bits.pop();
      let code = 0;
      if (/^[a-z]$/.test(key)) code = KC[`Key${key.toUpperCase()}`];
      else if (/^\d$/.test(key)) code = KC[`Digit${key}`];
      else if (/^numpad\d$/.test(key)) code = KC[`Numpad${key.slice(6)}`];
      else if (/^f\d+$/.test(key)) code = KC[`F${key.slice(1)}`];
      else code = ({ '`': KC.Backquote, '\\': KC.Backslash, ',': KC.Comma, '=': KC.Equal, '-': KC.Minus, tab: KC.Tab, pageup: KC.PageUp, pagedown: KC.PageDown, enter: KC.Enter, delete: KC.Delete })[key] || 0;
      if (!code) return 0;
      let mods = 0;
      if (bits.includes('ctrl')) mods |= KM.CtrlCmd;
      if (bits.includes('shift')) mods |= KM.Shift;
      if (bits.includes('alt')) mods |= KM.Alt;
      return mods | code;
    }
    function bindEditorKeys(editor) {
      for (const [key, cmd] of core.KEYBINDINGS) {
        const parts = key.split(' ');
        const first = toMonacoKey(parts[0]);
        if (!first) continue;
        const kb = parts.length === 2 ? monaco.KeyMod.chord(first, toMonacoKey(parts[1])) : first;
        editor.addCommand(kb, () => runCommand(cmd));
      }
    }
    // Outside Monaco (explorer, panels, tabs): the dispatcher in ide-core.js.
    root.addEventListener('keydown', (e) => {
      if (e.target.closest?.('.monaco-editor') && !e.target.closest('.ide-qi')) return;
      if (e.target.closest?.('.ide-qi, .ide-dialog-backdrop, .ide-tree-input')) return;
      if (e.target.closest?.('.xterm') && !e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d/.test(e.key)) return;
      core.handleKey(e);
    }, true);

    // ================================================================ commands
    const C = registerCommand;
    C('workbench.action.quickOpen', 'Go to File…', () => quickOpen(''));
    C('workbench.action.showCommands', 'Show All Commands', () => quickOpen('>'));
    C('workbench.action.gotoLine', 'Go to Line/Column…', () => quickOpen(':'), { category: 'Go' });
    C('workbench.action.files.newUntitledFile', 'New Untitled Text File', () => newUntitled(), { category: 'File' });
    C('workbench.action.files.openFile', 'Open File…', () => (state.ws ? quickOpen('') : pickFolder()), { category: 'File' });
    C('workbench.action.files.openFolder', 'Open Folder…', pickFolder, { category: 'File' });
    C('workbench.action.openRecent', 'Open Recent…', async () => {
      const list = (await ws().list()).filter((f) => f.exists).sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0));
      const choice = await pick(root, list.map((f) => ({ label: f.name, description: f.path, folder: f, iconNode: icon('folder') })), { placeholder: 'Select to open (Escape to close)', matchOnDescription: true });
      if (choice) openWorkspace(choice.folder);
    }, { category: 'File' });
    C('workbench.action.closeFolder', 'Close Folder', closeWorkspace, { category: 'Workspaces', when: () => !!state.ws });
    C('workbench.action.files.save', 'Save', () => { const d = docs.get(activeGroup?.activeKey); return d && saveDoc(d); }, { category: 'File' });
    C('workbench.action.files.saveAs', 'Save As…', () => { const d = docs.get(activeGroup?.activeKey); return d && saveDoc(d, { saveAs: true }); }, { category: 'File' });
    C('workbench.action.files.saveAll', 'Save All', async () => { for (const d of docs.values()) if (d.kind === 'file' && isDirty(d)) await saveDoc(d); }, { category: 'File' });
    C('workbench.action.files.revert', 'Revert File', async () => {
      const d = docs.get(activeGroup?.activeKey);
      if (d?.kind !== 'file') return;
      const res = await ws().readFile(state.ws.id, d.path);
      d.model.setValue(res.content || '');
      d.savedVersion = d.model.getAlternativeVersionId();
      refreshDocUi(d);
    }, { category: 'File' });
    C('workbench.action.closeActiveEditor', 'Close Editor', () => activeGroup?.activeKey && closeEditor(activeGroup, activeGroup.activeKey), { category: 'View' });
    C('workbench.action.closeAllEditors', 'Close All Editors', async () => { for (const g of groups.slice()) if (!(await closeAll(g))) return; }, { category: 'View' });
    C('workbench.action.reopenClosedEditor', 'Reopen Closed Editor', () => { const last = closedEditors.pop(); if (last) openFile(last.path, { preview: false }); }, { category: 'View' });
    const cycle = (dir, useMru) => {
      const g = activeGroup;
      if (!g?.tabs.length) return;
      if (useMru) {
        const order = g.tabs.map((t) => t.key).sort((a, b) => mru.indexOf(a) - mru.indexOf(b));
        const target = order[dir > 0 ? 1 : order.length - 1] || order[0];
        showInGroup(g, target);
        return;
      }
      const i = g.tabs.findIndex((t) => t.key === g.activeKey);
      showInGroup(g, g.tabs[(i + dir + g.tabs.length) % g.tabs.length].key);
    };
    C('workbench.action.nextEditorMRU', 'Open Next Recently Used Editor', () => cycle(1, true), { category: 'View' });
    C('workbench.action.previousEditorMRU', 'Open Previous Recently Used Editor', () => cycle(-1, true), { category: 'View' });
    C('workbench.action.nextEditor', 'Open Next Editor', () => cycle(1, false), { category: 'View' });
    C('workbench.action.previousEditor', 'Open Previous Editor', () => cycle(-1, false), { category: 'View' });
    C('workbench.action.splitEditor', 'Split Editor', () => splitEditor(), { category: 'View' });
    const focusGroup = (n) => { const g = groups[n]; if (g) { setActiveGroup(g); g.editor?.focus(); } else if (n === groups.length && activeGroup?.activeKey) splitEditor(); };
    C('workbench.action.focusFirstEditorGroup', 'Focus First Editor Group', () => focusGroup(0), { category: 'View' });
    C('workbench.action.focusSecondEditorGroup', 'Focus Second Editor Group', () => focusGroup(1), { category: 'View' });
    C('workbench.action.focusThirdEditorGroup', 'Focus Third Editor Group', () => focusGroup(2), { category: 'View' });
    C('workbench.action.toggleSidebarVisibility', 'Toggle Primary Side Bar Visibility', () => toggleSidebar(), { category: 'View' });
    C('workbench.action.togglePanel', 'Toggle Panel Visibility', () => togglePanel(), { category: 'View' });
    C('workbench.action.terminal.toggleTerminal', 'Toggle Terminal', () => {
      if (state.panelVisible && state.panelView === 'terminal') togglePanel(false); else showPanel('terminal');
    }, { category: 'View' });
    C('workbench.action.terminal.new', 'Create New Terminal', () => newTerminal(), { category: 'Terminal' });
    C('workbench.action.terminal.kill', 'Kill the Active Terminal Instance', () => killTerminal(), { category: 'Terminal' });
    C('workbench.action.terminal.clear', 'Clear', () => activeTerminal?.term.clear(), { category: 'Terminal' });
    C('workbench.view.explorer', 'Show Explorer', () => showSidebar('explorer'), { category: 'View' });
    C('workbench.view.search', 'Show Search', () => { showSidebar('search'); views.search?.focus(activeGroup?.editor); }, { category: 'View' });
    C('workbench.action.replaceInFiles', 'Replace in Files', () => { showSidebar('search'); views.search?.focus(activeGroup?.editor, true); }, { category: 'Search' });
    C('workbench.view.scm', 'Show Source Control', () => showSidebar('scm'), { category: 'View' });
    C('workbench.view.extensions', 'Show Extensions', () => showSidebar('extensions'), { category: 'View' });
    C('workbench.actions.view.problems', 'Focus on Problems View', () => showPanel('problems'), { category: 'View' });
    C('workbench.action.output.toggleOutput', 'Toggle Output', () => showPanel('output'), { category: 'View' });
    C('workbench.action.openSettings', 'Open User Settings (JSON)', openSettings, { category: 'Preferences' });
    C('workbench.action.openKeybindings', 'Open Keyboard Shortcuts', openKeybindings, { category: 'Preferences' });
    C('workbench.action.selectTheme', 'Color Theme', selectTheme, { category: 'Preferences' });
    C('workbench.action.selectIconTheme', 'File Icon Theme', selectIconTheme, { category: 'Preferences' });
    C('workbench.extensions.action.installVSIX', 'Install from VSIX…', () => { showSidebar('extensions'); views.extensions?.installFromFile(); }, { category: 'Extensions' });
    C('editor.action.toggleWordWrap', 'Toggle Word Wrap', () => settings.set('editor.wordWrap', settings.get('editor.wordWrap') === 'off' ? 'on' : 'off'), { category: 'View' });
    C('editor.action.toggleMinimap', 'Toggle Minimap', () => settings.set('editor.minimap.enabled', !settings.get('editor.minimap.enabled')), { category: 'View' });
    const zoom = (d) => {
      state.zoom = d === 0 ? 0 : Math.max(-8, Math.min(20, state.zoom + d));
      const opts = editorOptions();
      for (const g of groups) { g.editor?.updateOptions(opts); g.diffEditor?.updateOptions(opts); }
      for (const t of terminals) { t.term.options.fontSize = settings.get('terminal.integrated.fontSize') + state.zoom; try { t.fit.fit(); } catch { /* hidden */ } }
    };
    C('workbench.action.zoomIn', 'Zoom In', () => zoom(1), { category: 'View' });
    C('workbench.action.zoomOut', 'Zoom Out', () => zoom(-1), { category: 'View' });
    C('workbench.action.zoomReset', 'Reset Zoom', () => zoom(0), { category: 'View' });
    C('explorer.newFile', 'New File…', () => { showSidebar('explorer'); explorer.newItem('file'); }, { category: 'File', when: () => !!state.ws });
    C('explorer.newFolder', 'New Folder…', () => { showSidebar('explorer'); explorer.newItem('dir'); }, { category: 'File', when: () => !!state.ws });
    C('workbench.files.action.refreshFilesExplorer', 'Refresh Explorer', () => explorer.refreshAll(), { category: 'File' });

    // ================================================================ session
    let sessionTimer = null;
    function saveSessionSoon() {
      clearTimeout(sessionTimer);
      sessionTimer = setTimeout(async () => {
        const session = {
          version: 1,
          ws: state.ws?.id || null,
          layout: { sidebarVisible: state.sidebarVisible, sidebarWidth: state.sidebarWidth, sidebarView: state.sidebarView, panelVisible: state.panelVisible, panelHeight: state.panelHeight, panelView: state.panelView },
          groups: groups.map((g) => ({
            active: docs.get(g.activeKey)?.path || null,
            tabs: g.tabs.map((t) => docs.get(t.key)).filter((d) => d?.kind === 'file').map((d) => d.path),
          })),
        };
        try { await native().fs.writeFile(SESSION_FILE, JSON.stringify(session)); } catch { /* data folder unavailable */ }
      }, 500);
    }
    async function restore() {
      let session = null;
      try { session = JSON.parse(await native().fs.readFile(SESSION_FILE)); } catch { session = null; }
      if (session?.layout) Object.assign(state, session.layout);
      state.panelVisible = false; // the panel (and its terminal) opens when you ask for it
      applyLayout();
      showSidebar(state.sidebarView || 'explorer');
      if (session?.ws) {
        const folder = (await ws().list().catch(() => [])).find((f) => f.id === session.ws && f.exists);
        if (folder) {
          await openWorkspace(folder);
          for (const [i, gs] of (session.groups || []).entries()) {
            if (!gs.tabs?.length) continue;
            const g = groups[i] || createGroup();
            for (const rel of gs.tabs) {
              const doc = await loadFileDoc(rel).catch(() => null);
              if (doc) openDoc(doc, { group: g, preview: false, focus: false });
            }
            const active = gs.active && docs.get(fileKey(gs.active));
            if (active) showInGroup(g, active.key, { focus: false });
          }
        }
      }
      await restoreBackups();
      updateWelcome();
      updateStatus();
    }

    // ================================================================ views from ide-views.js
    const api = {
      root, monaco, state, docs, settings, notify, dialog: (o) => dialog(root, o), prompt: (o) => prompt(root, o), pick: (items, o) => pick(root, items, o),
      contextMenu, fileIcon, languageFor, isDirty, openFile, openDoc, openDiff, saveDoc, loadFileDoc, fileKey,
      ws: () => state.ws, wsApi: ws, output, setBadge, refreshExplorer: () => explorer.refreshAll(), setGitDecorations: (m) => explorer.setGitDecorations(m),
      setBranch: (info) => { branchInfo = info; updateStatus(); }, showSidebar, showPanel, ensureGroup, groups: () => groups, activeEditor: () => activeGroup?.editor || null,
      ext, applyTheme, applyIconTheme, reloadContributions: async () => { await ext.activateContributions(monaco); await applyTheme(); await applyIconTheme(); },
      excludedNames, registerCommand, runCommand,
    };
    const factories = window.ModAPI.ideMod.views || {};
    for (const id of ['search', 'scm', 'extensions']) views[id] = factories[id] ? factories[id](api) : { el: el('div', 'ide-pad ide-muted', 'Not available.') };

    // ---- start
    ensureGroup();
    renderPanelTabs();
    await ext.activateContributions(monaco).catch((e) => console.warn('[ide] extensions', e));
    await applyTheme();
    await applyIconTheme();
    updateStatus();

    // Unsaved work is backed up continuously; save the session when the app closes.
    window.addEventListener('beforeunload', () => { writeBackups(); });
    window.ModAPI.onUnload?.(() => {
      writeBackups();
      for (const t of terminals) t.session?.close().catch(() => {});
      if (state.ws) ws().unwatch(state.ws.id).catch(() => {});
      unwatch?.();
    });

    return { root, restore, layoutSoon };
  }

  window.ModAPI.registerTab({ id: 'ide', label: 'IDE', icon: 'terminal', render, fullBleed: true });
})();
