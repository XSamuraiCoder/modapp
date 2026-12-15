#!/usr/bin/env node
// Builds the mod index: one zip per mod in mods/ (including Core, so it can be updated without a new app) and an
// index.json describing them. The output is what the `index` branch of the repository holds; the app reads
// index.json from there (raw.githubusercontent.com) and the mod site (docs branch, /mods/) lists it.
//
//   npm run publish:mods                 publish every published mod you have changed
//   npm run publish:mods -- music files  publish just these (naming a new mod adds it to the index)
//   npm run publish:mods -- --remove x   take a mod out of the index
//   node scripts/build-mod-index.js      the same, built into dist-index/ without pushing (--out <dir>)
//
// The build starts from what is on the `index` branch and only replaces the mods being published, so a mod
// folder that is missing or unfinished here changes nothing. A changed mod whose version wasn't raised gets
// its patch number bumped in mod.json.
//
// index.json:
//   { version: 1, updated, mods: [{ id, name, version, author, description, icon, permissions, file, size, sha256 }] }
// (icon: a Material Symbols name from mod.json's "icon", or ''; iconData: its image icon as a data: URL)
// `file` is relative to index.json. Zips are named <id>-<version>.zip, so a new version is a new address and no
// cache (raw.githubusercontent.com caches for a few minutes) can hand out an old zip under a new version.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const AdmZip = require('adm-zip');
const { requiredEngine, dependencies } = require('../electron/mod-requires');

const root = path.resolve(__dirname, '..');
const modsDir = path.join(root, 'mods');
const SKIPPED = new Set(['.git', '.hg', '.svn', '.DS_Store', 'Thumbs.db', 'desktop.ini', 'node_modules']);
const BRANCH = 'index';

const args = process.argv.slice(2);
let outDir = path.join(root, 'dist-index');
let publish = false;
const named = [];
const removed = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out') outDir = path.resolve(args[++i]);
  else if (args[i] === '--publish') publish = true;
  else if (args[i] === '--remove') removed.push(args[++i]);
  else if (args[i].startsWith('-')) throw new Error(`unknown option ${args[i]}`);
  else named.push(args[i]);
}

function addFolder(zip, dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIPPED.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) addFolder(zip, full, name);
    else if (entry.isFile()) zip.addFile(name, fs.readFileSync(full));
  }
}

// An image icon travels inside index.json, so the app can show it before the mod is installed. "icon"
// stays a symbol name, which older versions of the app fall back to.
const ICON_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
function iconData(dir, iconFile) {
  const icon = typeof iconFile === 'string' && iconFile ? iconFile : 'icon.png';
  const type = ICON_TYPES[path.extname(icon).toLowerCase()];
  if (!type) return '';
  const file = path.resolve(dir, icon);
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return '';
  if (fs.statSync(file).size > 64 * 1024) {
    console.warn(`  ${path.basename(dir)}: ${icon} is over 64 KB, so Get mods shows its symbol instead`);
    return '';
  }
  return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
}

// What the index branch holds now: { entries: Map id -> entry, zip(entry) -> Buffer }.
function published() {
  const show = (file) => execFileSync('git', ['show', `origin/${BRANCH}:${file}`], { cwd: root, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  try { git(root, 'fetch', '-q', 'origin', BRANCH); } catch (error) {
    // Only a repository with no index yet may start from nothing; being offline must not.
    if (git(root, 'ls-remote', '--heads', 'origin', BRANCH)) throw error;
    return { entries: new Map(), zip: () => null };
  }
  const index = JSON.parse(show('index.json').toString('utf8'));
  return { entries: new Map(index.mods.map((m) => [m.id, m])), zip: (entry) => show(entry.file) };
}

// The files in a zip, by name: two builds of the same folder differ in timestamps, not in these.
function contents(data) {
  return JSON.stringify(new AdmZip(data).getEntries().filter((e) => !e.isDirectory)
    .map((e) => [e.entryName, crypto.createHash('sha256').update(e.getData()).digest('hex')]).sort());
}

// "1.10.0" > "1.9.2"
function newer(a, b) {
  const [x, y] = [a, b].map((v) => String(v).split('.').map((n) => parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

const zipFolder = (dir) => { const zip = new AdmZip(); addFolder(zip, dir); return zip.toBuffer(); };

function entryFor(id) {
  const dir = path.join(modsDir, id);
  const manifestPath = path.join(dir, 'mod.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return { dir, manifestPath, manifest };
}

// Returns the number of mods that changed.
function build() {
  const current = published();
  const entries = new Map(current.entries);
  const files = new Map(); // file name -> zip
  let changed = 0;

  for (const id of removed) {
    if (!entries.delete(id)) throw new Error(`"${id}" isn't in the index`);
    console.log(`  ${id}  removed`);
    changed += 1;
  }

  const wanted = named.length ? named : removed.length ? [] : [...current.entries.keys()];
  for (const id of wanted) {
    if (!fs.existsSync(path.join(modsDir, id, 'mod.json'))) {
      if (named.length) throw new Error(`there is no mods/${id}/mod.json`);
      continue; // not here: what is published stays
    }
    const { dir, manifestPath, manifest } = entryFor(id);
    const old = current.entries.get(id);
    let version = String(manifest.version || '1.0.0');
    let data = zipFolder(dir);
    if (old) {
      if (newer(old.version, version)) {
        console.warn(`  ${id}  left alone: ${old.version} is published and this copy is older (${version})`);
        continue;
      }
      if (contents(data) === contents(current.zip(old))) continue;
      if (version === old.version) {
        version = version.replace(/(\d+)$/, (n) => Number(n) + 1);
        const text = fs.readFileSync(manifestPath, 'utf8').replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
        fs.writeFileSync(manifestPath, text);
        data = zipFolder(dir);
      }
    }
    const file = `mods/${id}-${version}.zip`;
    files.set(file, data);
    entries.set(id, {
      id,
      name: String(manifest.name || id),
      version,
      author: String(manifest.author || ''),
      description: String(manifest.description || ''),
      icon: typeof manifest.icon === 'string' && /^[a-z0-9_]{1,40}$/.test(manifest.icon) ? manifest.icon : '',
      iconData: iconData(dir, manifest.iconFile),
      color: /^#[0-9a-f]{6}$/i.test(manifest.color || '') ? manifest.color : '',
      // Sent as minApp too: apps from before "requires" only know that.
      minApp: requiredEngine(manifest),
      dependencies: dependencies(manifest),
      permissions: Array.isArray(manifest.permissions) ? manifest.permissions.map(String) : [],
      file,
      size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    });
    console.log(`  ${id}  ${old ? `${old.version} -> ` : 'new '}${version}  ${(data.length / 1024).toFixed(0)} KiB`);
    changed += 1;
  }

  // An index nobody can install from is worse than not publishing.
  for (const entry of entries.values()) {
    for (const [needed, { version, url } = {}] of Object.entries(dependencies(entry))) {
      if (url) continue; // fetched from its own address
      const have = entries.get(needed)?.version;
      const older = !have || have.localeCompare(version, undefined, { numeric: true }) < 0;
      if (older) throw new Error(`${entry.id} depends on ${needed} ${version}, which the index ${have ? `only has as ${have}` : 'doesn\'t have'}`);
    }
  }

  fs.rmSync(path.join(outDir, 'mods'), { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'mods'), { recursive: true });
  const mods = [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const entry of mods) fs.writeFileSync(path.join(outDir, entry.file), files.get(entry.file) || current.zip(entry));
  const index = { version: 1, updated: new Date().toISOString(), mods };
  fs.writeFileSync(path.join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'README.md'), [
    '# modapp mod index',
    '',
    'Generated by `scripts/build-mod-index.js` on the main branch; don\'t edit by hand.',
    'The app reads `index.json`; browse and install mods at https://xsamuraicoder.github.io/modapp/mods/',
    '',
  ].join('\n'));
  console.log(changed ? `${changed} changed, ${mods.length} mods -> ${outDir}` : 'nothing has changed');
  return changed;
}

function git(cwd, ...gitArgs) {
  return execFileSync('git', gitArgs, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

// Commits the build to the `index` branch (an orphan branch holding only the index) through a temporary
// worktree, so the current checkout is left alone, then pushes it.
function publishIndex() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'modapp-index-'));
  let exists = true;
  try { git(root, 'fetch', 'origin', BRANCH); } catch { exists = false; }
  try {
    if (exists) git(root, 'worktree', 'add', '--force', '-B', BRANCH, work, `origin/${BRANCH}`);
    else {
      git(root, 'worktree', 'add', '--detach', work);
      git(work, 'checkout', '--orphan', BRANCH);
    }
    for (const name of fs.readdirSync(work)) if (name !== '.git') fs.rmSync(path.join(work, name), { recursive: true, force: true });
    fs.cpSync(outDir, work, { recursive: true });
    git(work, 'add', '--all');
    if (!git(work, 'status', '--porcelain')) { console.log('index unchanged; nothing to publish'); return; }
    git(work, 'commit', '-m', `Update mod index (${new Date().toISOString().slice(0, 10)})`);
    git(work, 'push', 'origin', `${BRANCH}:${BRANCH}`);
    console.log(`published to origin/${BRANCH}`);
  } finally {
    try { git(root, 'worktree', 'remove', '--force', work); } catch { fs.rmSync(work, { recursive: true, force: true }); }
  }
}

// With no git identity set up, commit as whoever made the last commit here.
for (const [role, format] of [['NAME', '%an'], ['EMAIL', '%ae']]) {
  let configured = '';
  try { configured = git(root, 'config', `user.${role.toLowerCase()}`); } catch { /* not set */ }
  if (configured) continue;
  const value = git(root, 'log', '-1', `--format=${format}`);
  process.env[`GIT_AUTHOR_${role}`] ||= value;
  process.env[`GIT_COMMITTER_${role}`] ||= value;
}

if (build() && publish) publishIndex();
