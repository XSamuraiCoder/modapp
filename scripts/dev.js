#!/usr/bin/env node
// npm run dev: runs the app with live reload, like `tauri dev`.
//
//   electron/*.js (main process)   -> the app restarts (window size and position, and the open tab, are kept)
//   electron/preload.js            -> the window reloads
//   public/**/*.css, mods/**/*.css -> styles are swapped in place, nothing reloads
//   public/** (html, js)           -> the window reloads
//   mods/<id>/** (js, json, ...)   -> just that mod is reloaded, the rest of the app keeps running
//
// This script only handles restarts. Everything else is done by the app itself when it sees
// MODAPP_LIVE_RELOAD=1 (see "Developer: live reload" in electron/main.js). Close the window or press
// Ctrl+C to stop. Extra arguments are passed to Electron: npm run dev -- --some-electron-flag
//
// The dev window also opens a DevTools debugging port on 127.0.0.1:9222 (this machine only), so tools
// (a debugger, Claude, test scripts) can drive the same window you're using instead of starting another
// copy. Pass your own --remote-debugging-port=<n> to use another port, or --remote-debugging-port=0
// to turn it off.
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const electronBinary = require('electron'); // the electron package exports the path to its binary
const mainDir = path.join(root, 'electron');
const RESTART_DEBOUNCE_MS = 200;
const QUIT_GRACE_MS = 4000;

let child = null;
let bounds = null;      // last window bounds reported by the app, reused after a restart
let lastTab = null;     // last open tab, reused after a restart
let restarting = false;
let stopping = false;
let timer = null;

const log = (message) => console.log(`\x1b[36m[dev]\x1b[0m ${message}`);

const DEBUG_PORT = 9222;
// Arguments for Electron: yours, plus the local debugging port unless you chose one (0 = none).
function electronArgs() {
  const args = process.argv.slice(2);
  const chosen = args.find((a) => a.startsWith('--remote-debugging-port='));
  // Electron binds the debugging port to 127.0.0.1 only, so it isn't reachable from other machines.
  if (!chosen) return [...args, `--remote-debugging-port=${DEBUG_PORT}`];
  return chosen === '--remote-debugging-port=0' ? args.filter((a) => a !== chosen) : args;
}
function debugPortNote() {
  const chosen = process.argv.slice(2).find((a) => a.startsWith('--remote-debugging-port='));
  const port = chosen ? chosen.split('=')[1] : String(DEBUG_PORT);
  return port === '0' ? 'debugging port off' : `DevTools debugging port: http://127.0.0.1:${port}`;
}

function start(afterRestart = false) {
  const env = { ...process.env, MODAPP_LIVE_RELOAD: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  if (afterRestart) env.MODAPP_DEV_RESTART = '1';
  if (bounds) env.MODAPP_DEV_BOUNDS = JSON.stringify(bounds);
  if (lastTab) env.MODAPP_DEV_TAB = lastTab;

  const started = Date.now();
  child = spawn(electronBinary, ['.', ...electronArgs()], {
    cwd: root,
    env,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  child.on('message', (message) => {
    if (message?.type === 'state') {
      if (message.bounds) bounds = message.bounds;
      if (typeof message.tab === 'string') lastTab = message.tab;
    }
  });
  child.on('exit', (code) => {
    child = null;
    if (stopping) process.exit(0);
    if (restarting) {
      restarting = false;
      start(true);
      return;
    }
    // A crash right after a restart is usually a syntax error in the file just saved: wait for the next save.
    if (code && Date.now() - started < 5000) {
      log(`the app exited with code ${code} while starting. Fix the error and save again to restart.`);
      return;
    }
    log(`the app closed${code ? ` (code ${code})` : ''}. Stopping.`);
    process.exit(code || 0);
  });
}

// Asks the app to quit cleanly (so its databases are flushed), then kills it if it doesn't.
function quitChild(target) {
  try { target.send({ type: 'quit' }); } catch { target.kill(); return; }
  setTimeout(() => { if (child === target) target.kill(); }, QUIT_GRACE_MS);
}

function restart(file) {
  if (!child) { log(`${file} changed, starting the app…`); start(true); return; }
  if (restarting) return;
  restarting = true;
  log(`${file} changed, restarting the app…`);
  quitChild(child);
}

// Windows also reports a file as changed when something only reads it or touches its attributes (a search,
// an antivirus scan, another tool). Only act when the file's modified time actually moved on.
const watchStartedAt = Date.now();
const lastModified = new Map();
function reallyChanged(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return true; } // deleted or renamed: that is a change
  if (!stat.isFile()) return false;
  const previous = lastModified.get(file) ?? watchStartedAt;
  if (stat.mtimeMs <= previous) return false;
  lastModified.set(file, stat.mtimeMs);
  return true;
}

fs.watch(mainDir, { recursive: true }, (_event, filename) => {
  const name = String(filename || '').replace(/\\/g, '/');
  // preload.js only needs a window reload, which the app does itself; tests aren't part of the app.
  if (!name.endsWith('.js') || name.endsWith('preload.js') || name.endsWith('.test.js')) return;
  if (!reallyChanged(path.join(mainDir, name))) return;
  clearTimeout(timer);
  timer = setTimeout(() => restart(`electron/${name}`), RESTART_DEBOUNCE_MS);
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  if (!child) process.exit(0);
  quitChild(child);
  setTimeout(() => process.exit(0), QUIT_GRACE_MS + 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

log('starting the app with live reload. Edit electron/, public/ or mods/ and it updates. Ctrl+C to stop.');
log(debugPortNote());
start();
