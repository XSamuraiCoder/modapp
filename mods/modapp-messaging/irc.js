/* A small custom IRC client for Libera.Chat. A PowerShell worker owns its TLS socket. */
(function () {
  'use strict';

  const STORAGE_KEY = 'modapp:libera-irc';
  const NETWORK = 'Libera.Chat';
  const MAX_LINES = 500;
  const api = () => window.ModAPI?.native;
  const WORKER_SCRIPT = String.raw`param([Parameter(Mandatory=$true)][string]$Nick)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::TreatControlCAsInput = $true
$client = $null
$ssl = $null
$writer = $null
$running = $true
$inputLine = [Text.StringBuilder]::new()
$receiveText = [Text.StringBuilder]::new()
$decoder = [Text.Encoding]::UTF8.GetDecoder()
$byteBuffer = [byte[]]::new(4096)
$charBuffer = [char[]]::new(4096)
function Send-IrcLine([string]$Text) {
  if ($Text -and $Text -notmatch '[\r\n\0]' -and [Text.Encoding]::UTF8.GetByteCount($Text) -le 510) {
    $writer.WriteLine($Text)
  }
}
try {
  [Console]::WriteLine('@@IRC|CONNECTING')
  $client = [Net.Sockets.TcpClient]::new()
  $client.Connect('irc.libera.chat', 6697)
  $ssl = [Net.Security.SslStream]::new($client.GetStream(), $false)
  $ssl.AuthenticateAsClient('irc.libera.chat')
  $writer = [IO.StreamWriter]::new($ssl, [Text.Encoding]::UTF8)
  $writer.NewLine = [string]::Concat([char]13, [char]10)
  $writer.AutoFlush = $true
  Send-IrcLine("NICK $Nick")
  Send-IrcLine("USER $Nick 0 * :$Nick")
  [Console]::WriteLine('@@IRC|READY')
  $read = $ssl.BeginRead($byteBuffer, 0, $byteBuffer.Length, $null, $null)
  while ($running) {
    if ($read.IsCompleted) {
      $count = $ssl.EndRead($read)
      if ($count -le 0) { break }
      $charCount = $decoder.GetChars($byteBuffer, 0, $count, $charBuffer, 0)
      $null = $receiveText.Append($charBuffer, 0, $charCount)
      $allText = $receiveText.ToString()
      $newline = $allText.IndexOf([char]10)
      while ($newline -ge 0) {
        $line = $allText.Substring(0, $newline).TrimEnd([char]13)
        $null = $receiveText.Remove(0, $newline + 1)
        if ($line -match '^(?:@[^ ]+ )?PING( .*)$') { Send-IrcLine("PONG$($Matches[1])") }
        [Console]::WriteLine("@@IRC|$line")
        $allText = $receiveText.ToString()
        $newline = $allText.IndexOf([char]10)
      }
      $read = $ssl.BeginRead($byteBuffer, 0, $byteBuffer.Length, $null, $null)
    }
    while ([Console]::KeyAvailable) {
      $key = [Console]::ReadKey($true)
      if ($key.Key -eq [ConsoleKey]::Enter) {
        $line = $inputLine.ToString()
        $null = $inputLine.Clear()
        if ($line -eq '__LOCAL_QUIT__') { Send-IrcLine('QUIT :Leaving'); $running = $false; break }
        if ($line) { Send-IrcLine($line) }
      } elseif ($key.Key -eq [ConsoleKey]::Backspace) {
        if ($inputLine.Length -gt 0) { $null = $inputLine.Remove($inputLine.Length - 1, 1) }
      } elseif ($key.KeyChar -ne [char]0) { $null = $inputLine.Append($key.KeyChar) }
    }
    if ($client.Client.Poll(0, [Net.Sockets.SelectMode]::SelectRead) -and $client.Available -eq 0) { break }
    Start-Sleep -Milliseconds 20
  }
} catch {
  [Console]::WriteLine("@@IRC|ERROR|$($_.Exception.Message)")
} finally {
  if ($writer) { $writer.Dispose() }
  if ($ssl) { $ssl.Dispose() }
  if ($client) { $client.Dispose() }
  [Console]::WriteLine('@@IRC|CLOSED')
}`;
  const make = (tag, cls, value) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (value != null) node.textContent = value;
    return node;
  };
  const readPrefs = () => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; } catch { return {}; }
  };
  const savePrefs = (prefs) => localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  const parseLine = (line) => {
    let rest = String(line || '');
    let tags = '';
    let prefix = '';
    if (rest[0] === '@') { const i = rest.indexOf(' '); tags = rest.slice(1, i); rest = rest.slice(i + 1); }
    if (rest[0] === ':') { const i = rest.indexOf(' '); prefix = rest.slice(1, i); rest = rest.slice(i + 1); }
    const i = rest.indexOf(' :');
    const params = (i < 0 ? rest : rest.slice(0, i)).split(' ').filter(Boolean);
    if (i >= 0) params.push(rest.slice(i + 2));
    return { tags, prefix, command: (params.shift() || '').toUpperCase(), params };
  };
  const nickOf = (prefix) => String(prefix || '').split('!')[0];
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  function build() {
    const prefs = readPrefs();
    const root = make('div', 'irc-root');
    const head = make('header', 'irc-head');
    const brand = make('div', 'irc-brand');
    brand.append(make('span', 'irc-brand-mark', '#'), make('div', '', 'Libera.Chat'));
    const status = make('span', 'irc-status', 'Disconnected');
    const headRight = make('div', 'irc-head-right');
    const connectBtn = make('button', 'irc-connect', 'Connect');
    connectBtn.type = 'button';
    headRight.append(status, connectBtn);
    head.append(brand, headRight);

    const body = make('div', 'irc-body');
    const side = make('aside', 'irc-side');
    const sideLabel = make('div', 'irc-side-label', 'CHANNELS & PRIVATE CHATS');
    const channels = make('div', 'irc-channels');
    const addForm = make('form', 'irc-add-form');
    const addInput = make('input', 'irc-add-input');
    addInput.placeholder = '#channel';
    addInput.setAttribute('aria-label', 'Channel name');
    const addButton = make('button', 'irc-add-button', '+');
    addButton.type = 'submit';
    addButton.setAttribute('aria-label', 'Join channel');
    addForm.append(addInput, addButton);
    side.append(sideLabel, channels, addForm);

    const conversation = make('section', 'irc-conversation');
    const convHead = make('div', 'irc-conv-head');
    const targetTitle = make('strong', 'irc-target', 'Welcome');
    const leaveBtn = make('button', 'irc-leave', 'Leave');
    leaveBtn.type = 'button';
    convHead.append(targetTitle, leaveBtn);
    const log = make('div', 'irc-log');
    log.setAttribute('role', 'log');
    log.setAttribute('aria-live', 'polite');
    const sendForm = make('form', 'irc-send-form');
    const sendInput = make('input', 'irc-send-input');
    sendInput.placeholder = 'Connect to Libera.Chat to chat';
    sendInput.autocomplete = 'off';
    sendInput.setAttribute('aria-label', 'Message or IRC command');
    const sendButton = make('button', 'irc-send-button', 'Send');
    sendButton.type = 'submit';
    sendForm.append(sendInput, sendButton);
    conversation.append(convHead, log, sendForm);
    body.append(side, conversation);
    root.append(head, body);

    const overlay = make('div', 'irc-connect-overlay');
    const dialog = make('form', 'irc-connect-dialog');
    const dialogTitle = make('h2', '', 'Connect to Libera.Chat');
    const explain = make('p', '', 'Choose a nickname. You can join channels after connecting.');
    const nickLabel = make('label', 'irc-field-label', 'Nickname');
    const nickInput = make('input', 'irc-field');
    nickInput.value = prefs.nick || '';
    nickInput.placeholder = 'Your nickname';
    nickInput.maxLength = 30;
    nickInput.required = true;
    nickInput.autocomplete = 'nickname';
    nickLabel.appendChild(nickInput);
    const err = make('div', 'irc-error');
    const dialogActions = make('div', 'irc-dialog-actions');
    const cancelBtn = make('button', 'irc-cancel', 'Cancel');
    cancelBtn.type = 'button';
    const dialogConnect = make('button', 'irc-connect irc-primary', 'Connect');
    dialogConnect.type = 'submit';
    dialogActions.append(cancelBtn, dialogConnect);
    dialog.append(dialogTitle, explain, nickLabel, err, dialogActions);
    overlay.appendChild(dialog);
    root.appendChild(overlay);

    const state = {
      session: `libera-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      workerFile: '', listener: null, workerStarted: false,
      connected: false, connecting: false, nick: prefs.nick || '', channels: [], dms: [], active: '', logs: new Map(), names: new Map(), outputBuffer: '',
    };
    const addLog = (target, who, text, kind = '') => {
      const key = target || 'Welcome';
      if (!state.logs.has(key)) state.logs.set(key, []);
      const rows = state.logs.get(key);
      rows.push({ who, text, kind, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) });
      if (rows.length > MAX_LINES) rows.splice(0, rows.length - MAX_LINES);
      if (state.active === key) renderLog();
    };
    const renderLog = () => {
      log.replaceChildren();
      for (const row of state.logs.get(state.active) || []) {
        const line = make('div', `irc-line${row.kind ? ` ${row.kind}` : ''}`);
        line.append(make('time', 'irc-time', row.time), make('span', 'irc-sender', row.who), make('span', 'irc-text', row.text));
        log.appendChild(line);
      }
      log.scrollTop = log.scrollHeight;
    };
    const sendRaw = (line) => {
      if (!state.connected) return false;
      try {
        const pending = api()?.pty?.write(state.session, `${line}\r`);
        pending?.catch((e) => addLog(state.active, 'Client', e.message || 'Could not send IRC command.', 'irc-error-line'));
        return true;
      }
      catch (e) { addLog(state.active, 'Client', e.message, 'irc-error-line'); return false; }
    };
    const setActive = (target) => {
      state.active = target;
      targetTitle.textContent = target;
      leaveBtn.hidden = !target.startsWith('#');
      sendInput.placeholder = state.connected ? `Message ${target} or enter a command` : 'Connect to Libera.Chat to chat';
      renderChannels();
      renderLog();
    };
    const renderChannels = () => {
      channels.replaceChildren();
      for (const channel of [...state.channels, ...state.dms]) {
        const button = make('button', `irc-channel${state.active === channel ? ' active' : ''}`, channel.startsWith('#') ? channel : `@ ${channel}`);
        button.type = 'button';
        button.addEventListener('click', () => setActive(channel));
        channels.appendChild(button);
      }
    };
    const joinChannel = (name) => {
      const channel = name.startsWith('#') || name.startsWith('&') ? name : `#${name}`;
      if (!/^#[A-Za-z0-9_-]{1,49}$/.test(channel)) { addLog(state.active, 'Client', 'Enter a valid channel name using letters, numbers, hyphens, or underscores.', 'irc-error-line'); return; }
      if (!state.channels.some((item) => same(item, channel))) state.channels.push(channel);
      renderChannels();
      setActive(channel);
      if (state.connected) sendRaw(`JOIN ${channel}`);
      else addLog(channel, 'Client', 'Connect to Libera.Chat to join this channel.', 'irc-info');
    };
    const disconnect = (quiet = false) => {
      const native = api();
      if (state.listener) { try { native?.pty?.unlisten(state.listener); } catch {} state.listener = null; }
      if (state.workerStarted) {
        if (state.connected || state.connecting) {
          try { native?.pty?.write(state.session, `__LOCAL_QUIT__\r`).catch(() => {}); } catch {}
          setTimeout(() => { try { native?.pty?.kill(state.session); } catch {} state.workerStarted = false; }, 250);
        } else {
          try { native?.pty?.kill(state.session); } catch {}
          state.workerStarted = false;
        }
      }
      state.connected = false; state.connecting = false;
      status.textContent = 'Disconnected'; status.classList.remove('online', 'pending');
      connectBtn.textContent = 'Connect';
      if (!quiet) addLog(state.active, 'Client', 'Disconnected.', 'irc-info');
    };
    const onWorkerData = (data) => {
      state.outputBuffer += String(data || '');
      const rows = state.outputBuffer.split(/\r?\n/);
      state.outputBuffer = rows.pop() || '';
      for (const rawRow of rows) {
        const row = rawRow.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
        const marker = row.indexOf('@@IRC|');
        if (marker < 0) continue;
        const value = row.slice(marker + 6);
        if (value === 'CONNECTING') {
          status.textContent = 'Connecting...';
        } else if (value === 'READY') {
          status.textContent = 'Waiting for Libera.Chat...';
        } else if (value === 'CLOSED') {
          const wasConnected = state.connected;
          state.connected = false; state.connecting = false; state.workerStarted = false;
          if (state.listener) { try { api()?.pty?.unlisten(state.listener); } catch {} state.listener = null; }
          status.textContent = 'Disconnected'; status.classList.remove('online', 'pending'); connectBtn.textContent = 'Connect';
          if (wasConnected) addLog(state.active || 'Welcome', 'Client', 'Connection closed.', 'irc-info');
          const session = state.session;
          setTimeout(() => { try { api()?.pty?.kill(session); } catch {} }, 250);
        } else if (value.startsWith('ERROR|')) {
          addLog('Welcome', 'Client', value.slice(6), 'irc-error-line');
        } else {
          onLine(value);
        }
      }
    };
    const connect = async (nick) => {
      const clean = nick.trim();
      if (!/^[A-Za-z\[\]\\`_^{|}][A-Za-z0-9\-[\]\\`_^{|}]{0,29}$/.test(clean)) { err.textContent = 'Use 1 to 30 letters, numbers, or IRC nickname symbols. The first character must be a letter or nickname symbol.'; return; }
      const native = api();
      if (!native?.pty?.spawn || !native?.pty?.write || !native?.fs?.writeFile) { err.textContent = 'This ModApp build does not provide the PTY and file APIs needed for a custom IRC session.'; return; }
      state.nick = clean; savePrefs({ nick: clean });
      state.session = `libera-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      state.connecting = true; state.connected = false;
      status.textContent = 'Connecting...'; status.classList.add('pending');
      connectBtn.textContent = 'Cancel'; overlay.hidden = true; err.textContent = '';
      addLog('Welcome', 'Client', `Connecting securely to ${NETWORK}...`, 'irc-info');
      try {
        const shells = await native.pty.listShells();
        const shell = shells.find((item) => item.id === 'powershell' || item.id === 'pwsh');
        if (!shell) throw new Error('Windows PowerShell was not found.');
        state.workerFile = 'irc-worker.ps1';
        await native.fs.writeFile(state.workerFile, WORKER_SCRIPT);
        await native.pty.spawn({ session: state.session, shellId: shell.id, cols: 120, rows: 32 });
        state.workerStarted = true;
        state.listener = native.pty.listen(state.session, onWorkerData, (code) => {
          state.workerStarted = false; state.connected = false; state.connecting = false;
          status.textContent = 'Disconnected'; status.classList.remove('online', 'pending'); connectBtn.textContent = 'Connect';
          if (code !== 0) addLog(state.active || 'Welcome', 'Client', `PowerShell ended with code ${code}.`, 'irc-error-line');
        });
        const start = `Set-ExecutionPolicy -Scope Process Bypass -Force; & (Join-Path (Get-Location) '${state.workerFile}') -Nick '${clean}'\r`;
        await native.pty.write(state.session, start);
      } catch (e) {
        if (state.listener) { try { native.pty.unlisten(state.listener); } catch {} state.listener = null; }
        if (state.workerStarted) { try { native.pty.kill(state.session); } catch {} state.workerStarted = false; }
        state.connecting = false; status.textContent = 'Disconnected'; status.classList.remove('pending'); connectBtn.textContent = 'Connect';
        addLog('Welcome', 'Client', e.message || 'Could not connect to Libera.Chat.', 'irc-error-line');
      }
    };
    const onLine = (raw) => {
      const msg = parseLine(raw);
      const p = msg.params;
      if (msg.command === 'PING') return; // The PowerShell worker answers PINGs directly.
      if (msg.command === '001') {
        state.connected = true; state.connecting = false; status.textContent = `Connected as ${state.nick}`; status.classList.remove('pending'); status.classList.add('online'); connectBtn.textContent = 'Disconnect';
        addLog('Welcome', 'Server', p[p.length - 1] || `Welcome to ${NETWORK}.`, 'irc-info');
        for (const channel of state.channels) sendRaw(`JOIN ${channel}`);
        return;
      }
      if (/^(433|436|437)$/.test(msg.command)) {
        if (state.connecting && msg.command === '433') {
          const nextNick = `${state.nick}_${Math.floor(Math.random() * 90 + 10)}`.slice(0, 30);
          state.nick = nextNick;
          api()?.pty?.write(state.session, `NICK ${nextNick}\r`)?.catch(() => {});
          addLog('Welcome', 'Server', `${p[p.length - 1] || 'Nickname is unavailable.'} Trying ${nextNick}.`, 'irc-info');
        } else addLog('Welcome', 'Server', p[p.length - 1] || 'That nickname is unavailable.', 'irc-error-line');
        return;
      }
      if (/^\d{3}$/.test(msg.command)) {
        if (['353', '366'].includes(msg.command)) {
          const channel = p.find((part) => part.startsWith('#'));
          if (channel && msg.command === '353') {
            const users = (p[p.length - 1] || '').split(/\s+/).map((u) => u.replace(/^[~&@%+]+/, '')).filter(Boolean);
            state.names.set(channel, users);
            addLog(channel, 'Server', `Users here: ${users.join(', ')}`, 'irc-info');
          }
          return;
        }
        const target = p.find((part) => part.startsWith('#')) || 'Welcome';
        if (msg.command !== '001') addLog(target, 'Server', p[p.length - 1] || raw, 'irc-info');
        return;
      }
      const nick = nickOf(msg.prefix);
      if (msg.command === 'PRIVMSG' && p.length >= 2) {
        const to = p[0];
        const target = to.startsWith('#') ? to : nick;
        if (target.startsWith('#') && !state.channels.some((c) => same(c, target))) state.channels.push(target);
        else if (!target.startsWith('#') && !state.dms.some((d) => same(d, target))) state.dms.push(target);
        addLog(target, nick, p[1]);
        if (!state.active || state.active === 'Welcome') setActive(target);
        renderChannels();
      } else if (msg.command === 'NOTICE' && p.length >= 2) addLog(p[0].startsWith('#') ? p[0] : 'Welcome', nick || 'Notice', p[1], 'irc-info');
      else if (msg.command === 'JOIN') {
        const channel = p[0];
        if (!state.channels.some((c) => same(c, channel))) state.channels.push(channel);
        addLog(channel, 'Server', `${nick} joined ${channel}`, 'irc-info'); renderChannels();
      } else if (msg.command === 'PART') addLog(p[0], 'Server', `${nick} left ${p[0]}${p[1] ? ` (${p[1]})` : ''}`, 'irc-info');
      else if (msg.command === 'QUIT') for (const channel of state.channels) addLog(channel, 'Server', `${nick} quit${p[0] ? ` (${p[0]})` : ''}`, 'irc-info');
      else if (msg.command === 'NICK') {
        addLog(state.active, 'Server', `${nick} is now known as ${p[0]}`, 'irc-info');
        if (same(nick, state.nick)) { state.nick = p[0]; status.textContent = `Connected as ${state.nick}`; savePrefs({ nick: state.nick }); }
      } else if (msg.command === 'TOPIC') addLog(p[0], 'Topic', p[1] || '', 'irc-info');
      else if (msg.command === 'KICK') addLog(p[0], 'Server', `${p[1]} was kicked${p[2] ? `: ${p[2]}` : ''}`, 'irc-info');
      else addLog(state.active || 'Welcome', nick || 'Server', raw, 'irc-info');
    };
    const command = (text) => {
      const input = text.trim();
      if (!input) return;
      if (!input.startsWith('/')) {
        if (!state.active || state.active === 'Welcome') { addLog('Welcome', 'Client', 'Select or join a channel before sending a message.', 'irc-error-line'); return; }
        if (sendRaw(`PRIVMSG ${state.active} :${input}`)) addLog(state.active, state.nick, input, 'irc-own');
        return;
      }
      const space = input.indexOf(' ');
      const cmd = (space < 0 ? input.slice(1) : input.slice(1, space)).toLowerCase();
      const args = space < 0 ? '' : input.slice(space + 1).trim();
      if (cmd === 'join') { if (args) joinChannel(args.split(/\s+/)[0]); else addLog(state.active, 'Client', 'Usage: /join #channel', 'irc-info'); }
      else if (cmd === 'part' || cmd === 'leave') {
        const channel = args.split(/\s+/)[0] || state.active;
        if (channel.startsWith('#')) { sendRaw(`PART ${channel}${args && args !== channel ? ` :${args.slice(channel.length).trim()}` : ''}`); state.channels = state.channels.filter((c) => !same(c, channel)); renderChannels(); setActive(state.channels[0] || 'Welcome'); }
      } else if (cmd === 'nick' && args) { sendRaw(`NICK ${args.split(/\s+/)[0]}`); }
      else if (cmd === 'msg' && args) { const i = args.indexOf(' '); if (i > 0) { const target = args.slice(0, i); const message = args.slice(i + 1); if (!state.dms.some((d) => same(d, target))) state.dms.push(target); renderChannels(); setActive(target); sendRaw(`PRIVMSG ${target} :${message}`); addLog(target, state.nick, message, 'irc-own'); } else addLog(state.active, 'Client', 'Usage: /msg nickname message', 'irc-info'); }
      else if (cmd === 'me' && args && state.active !== 'Welcome') { sendRaw(`PRIVMSG ${state.active} :\u0001ACTION ${args}\u0001`); addLog(state.active, `* ${state.nick}`, args, 'irc-own'); }
      else if (cmd === 'quit') { sendRaw(`QUIT :${args || 'Leaving'}`); disconnect(); }
      else if (cmd === 'clear') { state.logs.set(state.active, []); renderLog(); }
      else if (cmd === 'help') addLog(state.active, 'Client', 'Commands: /join #channel, /part [#channel], /nick name, /msg nick message, /me action, /quit, /clear', 'irc-info');
      else if (cmd) { if (sendRaw(`${cmd.toUpperCase()}${args ? ` ${args}` : ''}`)) addLog(state.active, 'Client', `-> ${input}`, 'irc-info'); }
    };

    connectBtn.addEventListener('click', () => {
      if (state.connected || state.connecting) { disconnect(); return; }
      overlay.hidden = false; nickInput.focus();
    });
    dialog.addEventListener('submit', (event) => { event.preventDefault(); connect(nickInput.value); });
    cancelBtn.addEventListener('click', () => { overlay.hidden = true; err.textContent = ''; });
    addForm.addEventListener('submit', (event) => { event.preventDefault(); const value = addInput.value.trim(); if (value) { joinChannel(value); addInput.value = ''; } });
    sendForm.addEventListener('submit', (event) => { event.preventDefault(); const value = sendInput.value; sendInput.value = ''; command(value); });
    leaveBtn.addEventListener('click', () => command('/part'));
    overlay.addEventListener('click', (event) => { if (event.target === overlay) { overlay.hidden = true; err.textContent = ''; } });
    const onUnload = () => disconnect(true);
    window.addEventListener('beforeunload', onUnload, { once: true });
    root.__dispose = () => {
      disconnect(true);
      window.removeEventListener('beforeunload', onUnload);
    };
    addLog('Welcome', 'Client', 'This is a custom IRC client for Libera.Chat. Connect with a nickname, then join a channel such as #libera.', 'irc-info');
    setActive('Welcome');

    return root;
  }

  window.MessagingIrc = Object.assign(window.MessagingIrc || {}, { create: build });
})();
