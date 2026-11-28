/* Search, Git and declarative extension views for the IDE workbench. */
(function () {
  'use strict';
  const { el, icon } = window.ModAPI.ideMod.core;

  function makeSearch(api) {
    const query = el('input', { class: 'ide-input', placeholder: 'Search', 'aria-label': 'Search' });
    const replace = el('input', { class: 'ide-input', placeholder: 'Replace', 'aria-label': 'Replace' });
    const include = el('input', { class: 'ide-input', placeholder: 'files to include (glob)', 'aria-label': 'Files to include' });
    const exclude = el('input', { class: 'ide-input', placeholder: 'files to exclude (glob)', 'aria-label': 'Files to exclude' });
    const matchCase = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Match Case' }, 'Aa');
    const wholeWord = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Match Whole Word' }, 'ab');
    const regex = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Use Regular Expression' }, '.*');
    [matchCase, wholeWord, regex].forEach((b) => b.setAttribute('aria-pressed', 'false'));
    const results = el('div', 'ide-view-results');
    const status = el('div', 'ide-muted ide-pad', 'Enter a search term.');
    const toggle = (b) => { const on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(on)); b.classList.toggle('active', on); return on; };
    let flags = { matchCase: false, wholeWord: false, isRegex: false };
    matchCase.onclick = () => { flags.matchCase = toggle(matchCase); };
    wholeWord.onclick = () => { flags.wholeWord = toggle(wholeWord); };
    regex.onclick = () => { flags.isRegex = toggle(regex); };
    const go = el('button', { class: 'ide-btn', type: 'button', text: 'Search', onclick: run });
    const replaceAll = el('button', { class: 'ide-btn secondary', type: 'button', text: 'Replace All', onclick: doReplace });
    const form = el('div', 'ide-search-form', query, replace, el('div', 'ide-search-toggles', matchCase, wholeWord, regex), include, exclude, el('div', 'ide-row', go, replaceAll));
    const root = el('div', 'ide-search-view', form, status, results);
    query.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    async function run() {
      if (!api.ws() || !query.value) { results.replaceChildren(); status.textContent = api.ws() ? 'Enter a search term.' : 'Open a folder to search.'; return; }
      status.textContent = 'Searching…'; results.replaceChildren();
      try {
        const r = await api.wsApi().search(api.ws().id, searchOptions());
        status.textContent = `${r.total} match${r.total === 1 ? '' : 'es'}${r.capped ? ' (results capped)' : ''}`;
        for (const f of r.files || []) {
          const group = el('div', 'ide-search-file');
          group.append(el('button', { class: 'ide-search-file-title', type: 'button', onclick: () => api.openFile(f.path) }, icon('description'), f.path, el('span', 'ide-muted', String(f.matches.length))));
          for (const m of f.matches) {
            const line = el('button', { class: 'ide-search-match', type: 'button', title: `${f.path}:${m.line}`, onclick: () => api.openFile(f.path, { selection: new api.monaco.Range(m.line, m.column, m.line, m.column + m.length) }) });
            line.append(el('span', 'ide-muted', `${m.line}: `), document.createTextNode(m.preview)); group.append(line);
          }
          results.append(group);
        }
      } catch (e) { status.textContent = e.message || String(e); }
    }
    async function doReplace() {
      if (!api.ws() || !query.value) return;
      const choice = await api.dialog({ title: 'Replace every matching result in the workspace?', buttons: ['Replace All', 'Cancel'], severity: 'warning' });
      if (choice !== 0) return;
      try {
        const r = await api.wsApi().search(api.ws().id, { ...searchOptions(), maxResults: 10000 });
        let source = flags.isRegex ? query.value : query.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (flags.wholeWord) source = `\\b(?:${source})\\b`;
        const re = new RegExp(source, flags.matchCase ? 'g' : 'gi');
        let count = 0;
        for (const f of r.files || []) {
          const doc = api.docs.get(api.fileKey(f.path));
          if (doc?.model) {
            const model = doc.model, matches = model.findMatches(source, true, flags.matchCase, null, null, true);
            model.pushEditOperations([], matches.map((m) => ({ range: m.range, text: replace.value })), () => null); count += matches.length;
          } else {
            const file = await api.wsApi().readFile(api.ws().id, f.path);
            if (!file.binary && !file.tooLarge) { const next = file.content.replace(re, replace.value); if (next !== file.content) { count += (file.content.match(re) || []).length; await api.wsApi().writeFile(api.ws().id, f.path, next, { bom: file.bom }); } }
          }
        }
        status.textContent = `Replaced ${count} occurrence${count === 1 ? '' : 's'}.`; await run();
      } catch (e) { status.textContent = e.message || String(e); }
    }
    function searchOptions() {
      const configured = ['files.exclude', 'search.exclude'].flatMap((key) => {
        const value = api.settings?.get(key) || {};
        return Object.entries(value).filter(([, enabled]) => enabled).map(([pattern]) => pattern);
      });
      return { query: query.value, ...flags, include: include.value, excludes: [...configured, exclude.value].filter(Boolean).join(',') || undefined };
    }
    return {
      el: root, actions: () => [], onShow: () => query.focus(),
      focus(_editor, showReplace = false) { if (showReplace) replace.hidden = false; query.focus(); },
      setInclude(value) { include.value = value; query.focus(); },
    };
  }

  function makeScm(api) {
    const root = el('div', 'ide-scm-view');
    const message = el('textarea', { class: 'ide-input ide-commit-message', placeholder: 'Message (Ctrl+Enter to commit)' });
    const sections = el('div', 'ide-scm-sections');
    const branch = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Switch Branch', text: '⑂', onclick: pickBranch });
    const pull = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Pull', text: '↓', onclick: async () => { try { const r = await git(['pull']); if (r.code) throw new Error(r.stderr || r.stdout); await load(); } catch (e) { api.notify(e.message || String(e), 'error'); } } });
    const push = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Push', text: '↑', onclick: async () => { try { const r = await git(['push']); if (r.code) throw new Error(r.stderr || r.stdout); await load(); } catch (e) { api.notify(e.message || String(e), 'error'); } } });
    const refresh = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Refresh', onclick: load }, icon('refresh'));
    const commit = el('button', { class: 'ide-btn', type: 'button', text: 'Commit', onclick: doCommit });
    root.append(el('div', 'ide-row', message, commit), sections);
    message.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 'Enter') doCommit(); });
    async function git(args, input) { if (!api.ws()) throw new Error('Open a folder first.'); return api.wsApi().git(api.ws().id, args, input); }
    function section(title, rows) { const box = el('section', 'ide-scm-section', el('div', 'ide-section-header', title, el('span', 'ide-muted', String(rows.length)))); for (const row of rows) box.append(row); return box; }
    async function load() {
      if (!api.ws()) { sections.replaceChildren(el('div', 'ide-muted ide-pad', 'Open a folder to use Source Control.')); return; }
      try {
        const r = await git(['status', '--porcelain=v1', '-b', '-z']);
        if (r.code) {
          api.setBranch(null); api.setBadge('scm', 0); api.setGitDecorations(new Map());
          const init = el('button', { class: 'ide-btn', type: 'button', text: 'Initialize Repository', onclick: async () => { const rr = await git(['init']); if (rr.code) api.notify(rr.stderr || rr.stdout, 'error'); load(); } });
          sections.replaceChildren(el('div', 'ide-muted ide-pad', /not a git repository/i.test(r.stderr) ? 'The folder currently open does not have a Git repository.' : (r.stderr || 'Git is not available.')), el('div', 'ide-pad', init));
          return;
        }
        const parts = r.stdout.split('\0').filter(Boolean); let branch = 'HEAD';
        if (parts[0]?.startsWith('## ')) branch = parts.shift().slice(3).split('...')[0];
        api.setBranch({ branch });
        const staged = [], changed = [];
        const entries = [];
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i], x = p.slice(0, 2), path = p.slice(3);
          if (x[0] === 'R' || x[0] === 'C') i++; // -z puts the original path of a rename/copy in the next field
          entries.push([x, path]);
          const addRow = (list, mode, code) => {
            const row = el('div', 'ide-scm-file', el('button', { class: 'ide-link', type: 'button', onclick: () => openGitDiff(path, mode) }, path), el('span', `ide-git-${code === '?' ? 'untracked' : code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified'}`, code));
            row.append(el('button', { class: 'ide-icon-btn', type: 'button', title: mode === 'staged' ? 'Unstage' : 'Stage', text: mode === 'staged' ? '−' : '+', onclick: async () => { const rr = await git(mode === 'staged' ? ['reset', '-q', 'HEAD', '--', path] : ['add', '--', path]); if (rr.code) api.notify(rr.stderr || rr.stdout, 'error'); load(); } }));
            if (mode === 'working') row.append(el('button', { class: 'ide-icon-btn', type: 'button', title: 'Discard Changes', text: '↶', onclick: async () => {
              if (await api.dialog({ title: `Discard working tree changes to ${path}?`, buttons: ['Discard', 'Cancel'], severity: 'warning' }) !== 0) return;
              const rr = code === '?' ? await api.wsApi().delete(api.ws().id, path) : await git(['restore', '--worktree', '--', path]);
              if (rr?.code) api.notify(rr.stderr || rr.stdout, 'error'); load();
            } }));
            list.push(row);
          };
          if (x[0] !== ' ' && x[0] !== '?') addRow(staged, 'staged', x[0]);
          if (x[1] !== ' ' || x === '??') addRow(changed, 'working', x === '??' ? '?' : x[1]);
        }
        sections.replaceChildren(section('Staged Changes', staged), section('Changes', changed));
        api.setBadge('scm', entries.length);
        api.setGitDecorations(new Map(entries.map(([x, path]) => [path, x === '??' ? '?' : x.includes('D') ? 'D' : x.includes('A') ? 'A' : 'M'])));
      } catch (e) { sections.replaceChildren(el('div', 'ide-muted ide-pad', e.message || String(e))); }
    }
    async function doCommit() {
      if (!message.value.trim()) return;
      try {
        let r = await git(['diff', '--cached', '--quiet']);
        if (r.code === 0) { const c = await api.dialog({ title: 'No staged changes. Stage all changes and commit?', buttons: ['Stage All & Commit', 'Cancel'] }); if (c !== 0) return; await git(['add', '-A']); }
        r = await git(['commit', '-m', message.value.trim()]);
        if (r.code) throw new Error(r.stderr || r.stdout || 'Commit failed.');
        api.output(r.stdout); message.value = ''; await load();
      } catch (e) { api.notify(e.message || String(e), 'error'); }
    }
    async function openGitDiff(path, mode) {
      try {
        const staged = mode === 'staged';
        const working = staged ? null : await api.wsApi().readFile(api.ws().id, path);
        if (working?.binary || working?.tooLarge) return api.openFile(path);
        const old = await git(['show', `${staged ? 'HEAD:' : ':0:'}${path}`]);
        const next = staged ? await git(['show', `:0:${path}`]) : null;
        api.openDiff({ key: `git:${path}:${staged ? 'index' : 'worktree'}`, title: `${path} (${staged ? 'Index' : 'Working Tree'})`, path,
          original: old.code ? '' : old.stdout, modified: staged ? (next.code ? '' : next.stdout) : working.content });
      } catch (e) { api.notify(e.message || String(e), 'error'); }
    }
    async function pickBranch() {
      try {
        const r = await git(['branch', '--format=%(refname:short)']);
        const names = r.stdout.split(/\r?\n/).filter(Boolean);
        if (!names.length) return api.notify('No local branches found.', 'warning');
        const chosen = await api.pick(names.map((n) => ({ label: n })), { placeholder: 'Switch Branch' });
        if (chosen?.label) { const out = await git(['switch', chosen.label]); if (out.code) throw new Error(out.stderr || out.stdout); await load(); }
      } catch (e) { api.notify(e.message || String(e), 'error'); }
    }
    api.registerCommand('git.checkout', 'Git: Checkout to…', pickBranch, { category: 'Git' });
    api.registerCommand('git.commit', 'Git: Commit', doCommit, { category: 'Git' });
    api.registerCommand('git.pull', 'Git: Pull', () => pull.click(), { category: 'Git' });
    api.registerCommand('git.push', 'Git: Push', () => push.click(), { category: 'Git' });
    api.registerCommand('git.refresh', 'Git: Refresh', load, { category: 'Git' });
    let timer = null;
    const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(load, 300); };
    return { el: root, actions: () => [branch, pull, push, refresh], onShow: load, refreshSoon, onWorkspace: refreshSoon };
  }

  function makeExtensions(api) {
    const root = el('div', 'ide-extension-view');
    const input = el('input', { type: 'file', accept: '.vsix', hidden: '' });
    const install = () => input.click();
    const actions = [el('button', { class: 'ide-icon-btn', type: 'button', title: 'Install from VSIX', onclick: install }, icon('file_upload'))];
    const list = el('div', 'ide-extension-list'); root.append(input, list);
    input.addEventListener('change', async () => { const file = input.files?.[0]; input.value = ''; if (!file) return; await installFile(file); });
    root.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) e.preventDefault(); });
    root.addEventListener('drop', async (e) => { const file = [...(e.dataTransfer?.files || [])].find((f) => f.name.toLowerCase().endsWith('.vsix')); if (file) { e.preventDefault(); await installFile(file); } });
    async function installFile(file) { try { const ext = await api.ext.install(file); await api.reloadContributions(); api.notify(`Installed ${ext.displayName}.`); await render(); } catch (e) { api.notify(`Could not install extension: ${e.message || e}`, 'error'); } }
    async function render() {
      const entries = await api.ext.list();
      const [themes, iconThemes] = await Promise.all([api.ext.themes(), api.ext.iconThemes()]);
      const current = { color: api.settings.get('workbench.colorTheme'), icon: api.settings.get('workbench.iconTheme') };
      const items = [el('div', 'ide-section-header', 'Installed', el('span', 'ide-muted', String(entries.length)))];
      for (const x of entries) {
        const row = el('div', 'ide-extension-card' + (x.enabled ? '' : ' disabled'), el('strong', null, x.displayName), el('span', 'ide-muted', `${x.publisher}.${x.name} · ${x.version}`));
        const toggle = el('button', { class: 'ide-btn secondary', type: 'button', text: x.enabled ? 'Disable' : 'Enable', onclick: async () => { await api.ext.setEnabled(x.id, !x.enabled); await api.reloadContributions(); render(); } });
        const remove = el('button', { class: 'ide-icon-btn', type: 'button', title: 'Uninstall', onclick: async () => {
          if (await api.dialog({ title: `Uninstall ${x.displayName}?`, buttons: ['Uninstall', 'Cancel'], severity: 'warning' }) !== 0) return;
          await api.ext.uninstall(x.id); await api.reloadContributions(); render();
        } }, icon('delete'));
        row.append(toggle, remove); items.push(row);
      }
      if (!entries.length) items.push(el('div', 'ide-muted ide-pad', 'Drop a .vsix here or use the upload button to install a VS Code color theme, file icon theme, snippets, or language definition. Extension code is never run.'));
      const pickRow = (t, kind, key) => el('button', { class: 'ide-extension-card' + (current[kind] === t.id ? ' active' : ''), type: 'button', onclick: async () => { await api.settings.set(key, t.id); render(); } },
        el('strong', null, t.label), el('span', 'ide-muted', current[kind] === t.id ? 'In use' : ''));
      items.push(el('div', 'ide-section-header', 'Color Themes'), ...themes.map((t) => pickRow(t, 'color', 'workbench.colorTheme')));
      items.push(el('div', 'ide-section-header', 'File Icon Themes'), ...iconThemes.map((t) => pickRow(t, 'icon', 'workbench.iconTheme')));
      list.replaceChildren(...items);
    }
    return { el: root, actions: () => actions, installFromFile: install, onShow: render };
  }

  window.ModAPI.ideMod = Object.assign(window.ModAPI.ideMod || {}, { views: { search: makeSearch, scm: makeScm, extensions: makeExtensions } });
})();
