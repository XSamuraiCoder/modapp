// The programs Music downloads with. Instead of asking you to install them, a fixed version of each is
// fetched from its publisher's GitHub release into this mod's data folder, and only kept when its SHA-256
// matches the one recorded here. yt-dlp, FFmpeg and Deno are needed for downloads; spotDL is extra, for
// artists, Liked Songs and private playlists. Loaded before script.js (mod.json "scripts").
(function () {
  'use strict';

  const GH = 'https://github.com';
  const YTDLP = `${GH}/yt-dlp/yt-dlp/releases/download/2026.12.12`;
  const DENO = `${GH}/denoland/deno/releases/download/v2.9.9`;
  const FFMPEG = `${GH}/eugeneware/ffmpeg-static/releases/download/b6.1.1`;
  const SPOTDL = `${GH}/spotDL/spotify-downloader/releases/download/v4.6.0`;

  // platform -> files: [url, sha256, how to unpack ('file' | 'gz' | 'zip'), name it gets]
  const ytdlp = (asset, sha, name = 'yt-dlp') => [[`${YTDLP}/${asset}`, sha, 'file', name]];
  const deno = (target, sha, name = 'deno') => [[`${DENO}/deno-${target}.zip`, sha, 'zip', name]];
  const ffmpeg = (target, sha, probeSha, exe = '') => [
    [`${FFMPEG}/ffmpeg-${target}.gz`, sha, 'gz', `ffmpeg${exe}`],
    [`${FFMPEG}/ffprobe-${target}.gz`, probeSha, 'gz', `ffprobe${exe}`],
  ];
  const spotdl = (asset, sha, name = 'spotdl') => [[`${SPOTDL}/${asset}`, sha, 'file', name]];

  const TOOLS = [
    { id: 'ytdlp', label: 'yt-dlp', version: '2026.12.12', required: true, does: 'Downloads the songs', files: {
      'linux-x64': ytdlp('yt-dlp_linux', '57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a'),
      'linux-arm64': ytdlp('yt-dlp_linux_aarch64', '13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a'),
      'darwin-x64': ytdlp('yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'),
      'darwin-arm64': ytdlp('yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'),
      'win32-x64': ytdlp('yt-dlp.exe', '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6', 'yt-dlp.exe'),
      'win32-arm64': ytdlp('yt-dlp.exe', '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6', 'yt-dlp.exe'),
    } },
    { id: 'ffmpeg', label: 'FFmpeg', version: '6.1.1', required: true, does: 'Converts audio and adds cover art', files: {
      'linux-x64': ffmpeg('linux-x64', 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa', '25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067'),
      'linux-arm64': ffmpeg('linux-arm64', '754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0', '2ab6aba60ee84412dff9188720703376cb4e7aaf7e0b5e43aa8249f2acae5bf8'),
      'darwin-x64': ffmpeg('darwin-x64', '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106', 'd4da574d6e2e197bd259b47d69cf262df9e312af24ad960444f6d806d3d4c186'),
      'darwin-arm64': ffmpeg('darwin-arm64', '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa', 'd986a8ec7b030899fe66a8a288ed809a3543338705a3ce178cfb85869c5d80be'),
      'win32-x64': ffmpeg('win32-x64', '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77', 'f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d', '.exe'),
      'win32-arm64': ffmpeg('win32-x64', '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77', 'f309e6223ad89d2fe54bccd420a7709b66fd27540674e92309578ed491a43c8d', '.exe'),
    } },
    { id: 'deno', label: 'Deno', version: '2.9.9', required: true, does: 'Lets yt-dlp read YouTube', files: {
      'linux-x64': deno('x86_64-unknown-linux-gnu', '96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909'),
      'linux-arm64': deno('aarch64-unknown-linux-gnu', '038787cef2029b4c8260abfea17bbfd7b7af2d62e023d4d629d0006848c36df1'),
      'darwin-x64': deno('x86_64-apple-darwin', 'a9b39ef1fb1839eb3a5c37573f3967ce43be4ea0cc0592cacec7a924b2f9e6cb'),
      'darwin-arm64': deno('aarch64-apple-darwin', '09a92f9c78ae8f6215631156dd5585f038aa81f9e20d185d6f8a7dcfe925e17f'),
      'win32-x64': deno('x86_64-pc-windows-msvc', 'efdeb5d780faba02b4af2dddaaae6b360c188f97f0e43774df56e0240b7aeade', 'deno.exe'),
      'win32-arm64': deno('aarch64-pc-windows-msvc', 'ff26a561821d20dde72a982a69d5db2dfc70cec75abdfdf620666f4f076d9d41', 'deno.exe'),
    } },
    { id: 'spotdl', label: 'spotDL', version: '4.6.0', required: false, does: 'For artists, Liked Songs and private playlists', files: {
      'linux-x64': spotdl('spotdl-4.6.0-linux', '99eb14032e252af30f1c6bdc7461057c324754978afe30c6583ed6b3ec3257bf'),
      'darwin-x64': spotdl('spotdl-4.6.0-darwin', '957bb335e773ab67fc7a65574b0465ad828849944025a84cdfc9466a4336e3bb'),
      'darwin-arm64': spotdl('spotdl-4.6.0-darwin', '957bb335e773ab67fc7a65574b0465ad828849944025a84cdfc9466a4336e3bb'),
      'win32-x64': spotdl('spotdl-4.6.0-win32.exe', 'e674030c3337cd74120a3a086887ce1a5195765cfc17e1971a2807e0a398b505', 'spotdl.exe'),
    } },
  ];

  // host: what script.js shares (native, getShellInfo, runInTerminal, quoteArg).
  function createTools({ native, getShellInfo, runInTerminal, quoteArg }) {
    const listeners = new Set();
    const installed = new Map(); // id -> absolute folder
    const busy = new Map();      // id -> promise
    const errors = new Map();    // id -> message
    let platform = '';
    const emit = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };

    async function getPlatform() {
      if (platform) return platform;
      const api = await native();
      const info = await getShellInfo();
      const result = await api.shell.run(info.windows ? 'echo %PROCESSOR_ARCHITECTURE%' : 'uname -sm');
      const text = result.stdout.trim();
      const os = info.windows ? 'win32' : /^Darwin/i.test(text) ? 'darwin' : 'linux';
      platform = `${os}-${/arm64|aarch64/i.test(text) ? 'arm64' : 'x64'}`;
      return platform;
    }

    const folderOf = (tool) => `tools/${tool.id}-${tool.version}`;

    // Which tools are already there. Cheap: only looks for the files.
    async function check() {
      const api = await native();
      const key = await getPlatform();
      for (const tool of TOOLS) {
        const files = tool.files[key];
        if (!files) continue;
        let all = true;
        for (const [, , , name] of files) all = all && await api.fs.exists(`${folderOf(tool)}/${name}`);
        if (all) installed.set(tool.id, await api.fs.resolvePath(folderOf(tool)));
        else installed.delete(tool.id);
      }
      emit();
    }

    async function shell(command, controller) {
      const lines = [];
      await runInTerminal(command, { controller, onLine: (line) => lines.push(line.trim()) });
      if (controller?.cancelled) throw new Error('Cancelled.');
      return lines;
    }

    async function fetchFile([url, sha256, unpack, name], folder, controller) {
      const api = await native();
      const info = await getShellInfo();
      const dir = await api.fs.resolvePath(folder);
      const slash = info.windows ? '\\' : '/';
      const q = (value) => quoteArg(value, info.windows);
      const part = `${dir}${slash}${name}.part`;
      const target = `${dir}${slash}${name}`;
      const hash = info.windows ? `certutil -hashfile ${q(part)} SHA256`
        : (await getPlatform()).startsWith('darwin') ? `shasum -a 256 ${q(part)}` : `sha256sum ${q(part)}`;
      const lines = await shell(`curl -fsSL --retry 2 -o ${q(part)} ${q(url)} && ${hash}`, controller);
      const got = lines.map((l) => /^([0-9a-f]{64})\b/i.exec(l)?.[1]).find(Boolean)?.toLowerCase();
      if (got !== sha256) {
        try { await api.fs.removeFile(`${folder}/${name}.part`); } catch { /* nothing was saved */ }
        throw new Error(got ? 'The downloaded file didn\'t match its checksum, so it was thrown away.' : 'The download failed. Check your connection and try again.');
      }
      if (unpack === 'file') {
        await shell(info.windows ? `move /y ${q(part)} ${q(target)}` : `mv -f ${q(part)} ${q(target)} && chmod +x ${q(target)}`, controller);
      } else if (unpack === 'gz') {
        // Unpacked beside the real name and renamed last, so a half-written program is never taken as installed.
        const temp = `${target}.new`;
        await shell(info.windows
          ? `powershell -NoProfile -Command "$i=[IO.File]::OpenRead('${part.replace(/'/g, "''")}');$g=New-Object IO.Compression.GzipStream($i,[IO.Compression.CompressionMode]::Decompress);$o=[IO.File]::Create('${temp.replace(/'/g, "''")}');$g.CopyTo($o);$o.Close();$g.Close()" && move /y ${q(temp)} ${q(target)}`
          : `gzip -dc ${q(part)} > ${q(temp)} && chmod +x ${q(temp)} && mv -f ${q(temp)} ${q(target)}`, controller);
      } else {
        await shell(info.windows
          ? `tar -xf ${q(part)} -C ${q(dir)}`
          : `(unzip -oq ${q(part)} -d ${q(dir)} || python3 -m zipfile -e ${q(part)} ${q(dir)}) && chmod +x ${q(target)}`, controller);
      }
      try { await api.fs.removeFile(`${folder}/${name}.part`); } catch { /* already moved */ }
      if (!await api.fs.exists(`${folder}/${name}`)) throw new Error(`Couldn't unpack ${name}.`);
    }

    async function installOne(tool, controller) {
      const api = await native();
      const files = tool.files[await getPlatform()];
      if (!files) throw new Error(`${tool.label} isn't published for this kind of computer.`);
      await api.fs.ensureDir(folderOf(tool));
      for (const file of files) await fetchFile(file, folderOf(tool), controller);
      installed.set(tool.id, await api.fs.resolvePath(folderOf(tool)));
    }

    // Downloads whichever of these are missing. say(text) is told what is happening.
    async function install(ids, { say, controller } = {}) {
      await check();
      for (const tool of TOOLS.filter((t) => ids.includes(t.id) && !installed.has(t.id))) {
        say?.(`Getting ${tool.label} (first time only)…`);
        if (!busy.has(tool.id)) {
          errors.delete(tool.id);
          busy.set(tool.id, installOne(tool, controller)
            .catch((error) => { errors.set(tool.id, error.message || String(error)); throw error; })
            .finally(() => { busy.delete(tool.id); emit(); }));
          emit();
        }
        await busy.get(tool.id);
      }
    }

    // The absolute path of an installed tool's program, or ''.
    function path(id, program) {
      const folder = installed.get(id);
      const tool = TOOLS.find((t) => t.id === id);
      const files = tool?.files[platform];
      if (!folder || !files) return '';
      const name = program ? files.map((f) => f[3]).find((n) => n.replace(/\.exe$/, '') === program) : files[0][3];
      return `${folder}${platform.startsWith('win32') ? '\\' : '/'}${name}`;
    }

    const list = () => TOOLS.map((tool) => ({
      id: tool.id, label: tool.label, version: tool.version, required: tool.required, does: tool.does,
      installed: installed.has(tool.id), busy: busy.has(tool.id), error: errors.get(tool.id) || '',
      available: !platform || !!tool.files[platform],
    }));

    return { check, install, path, folder: (id) => installed.get(id) || '', list, listeners };
  }

  window.ModAPI.musicMod = Object.assign(window.ModAPI.musicMod || {}, { createTools, TOOLS });
})();
