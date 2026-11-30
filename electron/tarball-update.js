// Updates for tar.gz installs on Linux (distros without deb or rpm: Arch, Void, Gentoo, NixOS, ...; see
// build/linux/install.sh). electron-updater only knows AppImage, deb, rpm and pacman, and quietly reports
// "no update" for a plain folder, so modapp updates these itself:
//
//   1. find the latest GitHub release and its modapp-<version>.tar.gz (+ .sha256)
//   2. download it, check the checksum, unpack it next to the install folder
//   3. after the app quits, a small shell script swaps the folders and starts the new version
//
// The install folder must be writable by the user (install.sh puts it in ~/.local/opt/modapp); otherwise the
// update fails with instructions instead of half-replacing a system folder.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// A packaged Linux build that isn't an AppImage and has no package-type file (deb/rpm/pacman builds have one).
function isTarballInstall({ platform = process.platform, packaged, env = process.env, resourcesPath = process.resourcesPath } = {}) {
  return platform === 'linux' && !!packaged && !env.APPIMAGE
    && !fs.existsSync(path.join(resourcesPath || '', 'package-type'));
}

function compareVersions(a, b) {
  const pa = String(a || '0').split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

// The newest release's tar.gz, or null when there's nothing newer (or the release has no tar.gz).
async function findTarballUpdate({ repo, currentVersion, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  const response = await fetchImpl(`${apiBase}/repos/${repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'modapp-updater' },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} when checking for updates`);
  const release = await response.json();
  const version = String(release?.tag_name || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+/.test(version) || compareVersions(version, currentVersion) <= 0) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const tarball = assets.find((a) => a?.name === `modapp-${version}.tar.gz`);
  if (!tarball?.browser_download_url) return null;
  const sums = assets.find((a) => a?.name === `${tarball.name}.sha256`);
  return {
    version,
    releaseDate: release.published_at || null,
    releaseNotes: typeof release.body === 'string' ? release.body : '',
    url: tarball.browser_download_url,
    size: Number(tarball.size) || 0,
    sha256Url: sums?.browser_download_url || null,
  };
}

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => (error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout)));
});

// Downloads and unpacks the update next to the install folder. Resolves to the unpacked folder.
async function prepareTarballUpdate(update, { installDir, fetchImpl = fetch, onProgress = () => {} }) {
  const parent = path.dirname(installDir);
  try {
    fs.accessSync(parent, fs.constants.W_OK);
    fs.accessSync(installDir, fs.constants.W_OK);
  } catch {
    throw new Error(`modapp is installed in ${installDir}, which this user can't change. Update it the way you installed it, or reinstall for your user with: curl -fsSL https://xsamuraicoder.github.io/modapp/install.sh | sh`);
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'modapp-update-'));
  const file = path.join(temp, `modapp-${update.version}.tar.gz`);
  try {
    const response = await fetchImpl(update.url, { headers: { 'User-Agent': 'modapp-updater' } });
    if (!response.ok || !response.body) throw new Error(`the download failed (status ${response.status})`);
    const total = Number(response.headers.get('content-length')) || update.size || 0;
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(file);
    let received = 0;
    const started = Date.now();
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      hash.update(buffer);
      received += buffer.length;
      if (!out.write(buffer)) await new Promise((resolve) => out.once('drain', resolve));
      const seconds = Math.max(0.001, (Date.now() - started) / 1000);
      onProgress({ percent: total ? (received / total) * 100 : 0, transferred: received, total, bytesPerSecond: received / seconds });
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));

    if (update.sha256Url) {
      const sums = await fetchImpl(update.sha256Url, { headers: { 'User-Agent': 'modapp-updater' } });
      if (!sums.ok) throw new Error(`couldn't get the update's checksum (status ${sums.status})`);
      const expected = (await sums.text()).trim().split(/\s+/)[0].toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expected) || expected !== hash.digest('hex')) throw new Error('the download doesn\'t match its checksum; try again');
    }

    // Unpacked in the same parent folder, so the swap is a rename, not a copy.
    const staging = path.join(parent, `.${path.basename(installDir)}.update-${update.version}`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging);
    try {
      await run('tar', ['-xzf', file, '-C', staging, '--strip-components=1']);
      if (!fs.existsSync(path.join(staging, 'modapp')) || !fs.existsSync(path.join(staging, 'resources'))) {
        throw new Error('the update doesn\'t contain modapp');
      }
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    return staging;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Waits for this process to exit, swaps the folders (keeping a chrome-sandbox someone made setuid root, which
// can't be recreated without root), puts the old copy back if anything fails, and starts the new version.
const SWAP_SCRIPT = `#!/bin/sh
pid="$1"; dir="$2"; new="$3"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
if [ -u "$dir/chrome-sandbox" ]; then mv -f "$dir/chrome-sandbox" "$new/chrome-sandbox"; fi
old="$dir.old.$$"
if mv "$dir" "$old"; then
  if mv "$new" "$dir"; then rm -rf "$old"; else mv "$old" "$dir"; fi
fi
rm -rf "$new"
cd "$HOME" 2>/dev/null || cd /
nohup "$dir/modapp" >/dev/null 2>&1 &
rm -f "$0"
`;

function scheduleSwap({ installDir, staging, pid = process.pid, env = process.env }) {
  const script = path.join(os.tmpdir(), `modapp-swap-${pid}-${Date.now()}.sh`);
  fs.writeFileSync(script, SWAP_SCRIPT, { mode: 0o700 });
  const childEnv = { ...env };
  delete childEnv.CHROME_DESKTOP; // see terminalEnvironment() in main.js: it crashes a relaunched Chromium's zygote
  const child = spawn('/bin/sh', [script, String(pid), installDir, staging], { detached: true, stdio: 'ignore', env: childEnv });
  child.unref();
  return script;
}

module.exports = { isTarballInstall, findTarballUpdate, prepareTarballUpdate, scheduleSwap, compareVersions, SWAP_SCRIPT };
