// Music: Streaming view.
//
// Each service is loaded in a <webview> that uses the Browser mod's session ("persist:browser"), so
// signing in to Spotify (or Apple Music, YouTube Music, Amazon Music) in either place signs you in
// in both. The webview is an ordinary DOM element sized by CSS, so it hides and shows with the tab.
// ModAPI.native.webview.authorize() is the permission check ("webview.access"), same as the Browser mod.
(function () {
'use strict';

const SHARED_PARTITION = 'persist:browser';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

const STREAMING_SERVICES = [
  { id: 'spotify', label: 'Spotify', color: '#1DB954', icon: 'headphones',
    homeUrl: 'https://open.spotify.com', hosts: ['open.spotify.com'],
    placeholder: 'Paste a Spotify link, or leave blank for the homepage…' },
  { id: 'apple', label: 'Apple Music', color: '#FC3C44', icon: 'music_note',
    homeUrl: 'https://music.apple.com', hosts: ['music.apple.com'],
    placeholder: 'Paste an Apple Music link, or leave blank for the homepage…' },
  { id: 'youtube', label: 'YouTube Music', color: '#FF0000', icon: 'play_circle',
    homeUrl: 'https://music.youtube.com', hosts: ['music.youtube.com', 'youtube.com', 'youtu.be'],
    placeholder: 'Paste a YouTube Music link, or leave blank for the homepage…' },
  { id: 'amazon', label: 'Amazon Music', color: '#00A8E1', icon: 'cloud',
    homeUrl: 'https://music.amazon.com', hosts: ['music.amazon.com'],
    placeholder: 'Paste an Amazon Music link, or leave blank for the homepage…' },
];

// Validates a pasted address against one service's allowed hosts.
function normalizeStreamingUrl(raw, svc) {
  const value = raw.trim();
  if (!value) return svc.homeUrl;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.replace(/^www\./, '');
  return svc.hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? url.toString() : null;
}

function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function storageSet(key, value) { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } }

function mountStreamingView(container) {
  container.innerHTML = '<div class="streaming-pills"></div>';
  const pillsRow = container.querySelector('.streaming-pills');
  const webviewAPI = window.ModAPI?.native?.webview;

  let activeService = storageGet('music_streaming_active') || STREAMING_SERVICES[0].id;
  if (!STREAMING_SERVICES.some((s) => s.id === activeService)) activeService = STREAMING_SERVICES[0].id;
  let currentSvc = null;
  let body = null;
  let embedArea = null;
  let view = null;

  function placeholder(iconName, html) {
    destroyWebview();
    embedArea.innerHTML = `<div class="streaming-placeholder"><span class="material-symbols-outlined" style="font-size:44px;color:var(--danger)">${iconName}</span><div>${html}</div></div>`;
  }

  function destroyWebview() {
    view?.remove();
    view = null;
  }

  function buildBody(svc) {
    body?.remove();
    body = document.createElement('div');
    body.className = 'streaming-body';
    body.innerHTML = `
      <div class="streaming-input-row">
        <input type="text" class="streaming-input" placeholder="${escapeHtml(svc.placeholder)}">
        <button class="streaming-load-btn" style="background:var(--accent);color:var(--on-accent, #04070f)">
          <span class="material-symbols-outlined" style="font-size:16px;">arrow_forward</span>Go
        </button>
      </div>
      <div class="streaming-embed-area"></div>
    `;
    container.appendChild(body);
    const input = body.querySelector('.streaming-input');
    body.querySelector('.streaming-load-btn').addEventListener('click', () => navigate(input.value));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') navigate(input.value); });
    embedArea = body.querySelector('.streaming-embed-area');
  }

  async function loadService(serviceId) {
    const svc = STREAMING_SERVICES.find((s) => s.id === serviceId);
    currentSvc = svc;
    activeService = serviceId;
    storageSet('music_streaming_active', serviceId);

    pillsRow.querySelectorAll('.streaming-pill').forEach((btn) => {
      const active = btn.dataset.svc === serviceId;
      btn.classList.toggle('active', active);
      btn.style.background = active ? 'var(--accent)' : '';
      btn.style.borderColor = active ? 'var(--accent)' : '';
      const icon = btn.querySelector('.material-symbols-outlined');
      if (icon) icon.style.color = active ? 'var(--on-accent, #04070f)' : 'var(--muted)';
    });

    destroyWebview();
    buildBody(svc);

    if (!webviewAPI?.authorize) {
      placeholder('error_outline', 'Web views are not available. This needs the <code>webview.access</code> permission and the desktop app.');
      return;
    }
    const saved = storageGet(`music_streaming_url_${serviceId}`) || '';
    await navigate(saved || svc.homeUrl, { trusted: !saved });
  }

  async function navigate(rawUrl, { trusted = false } = {}) {
    const svc = currentSvc;
    const url = trusted ? rawUrl : normalizeStreamingUrl(rawUrl, svc);
    if (!url) {
      placeholder('error_outline', `That doesn't look like a ${escapeHtml(svc.label)} link.`);
      return;
    }
    const input = body.querySelector('.streaming-input');
    input.value = url === svc.homeUrl ? '' : url;
    storageSet(`music_streaming_url_${svc.id}`, url === svc.homeUrl ? '' : url);

    // Same service already open: just load the new address, keeping the page's state.
    if (view && view.dataset.svc === svc.id) {
      try { view.loadURL(url); return; } catch { /* not ready yet: rebuild below */ }
    }

    try {
      await webviewAPI.authorize(`streaming-${svc.id}`, url, { partition: SHARED_PARTITION });
    } catch (err) {
      placeholder('error_outline', `Failed to load: ${escapeHtml(err.message || String(err))}`);
      return;
    }
    destroyWebview();
    embedArea.replaceChildren();
    view = document.createElement('webview');
    view.className = 'streaming-webview';
    view.dataset.svc = svc.id;
    view.setAttribute('partition', SHARED_PARTITION);
    // Lets sign-in popups (Google/Apple/Facebook login) open; main.js embeds them in the app.
    view.setAttribute('allowpopups', '');
    view.setAttribute('src', url);
    // Remember where the user browsed to, so the tab comes back to the same page next time.
    const remember = (e) => {
      if (e.isMainFrame === false || !e.url) return;
      const clean = normalizeStreamingUrl(e.url, svc);
      if (clean) storageSet(`music_streaming_url_${svc.id}`, clean === svc.homeUrl ? '' : clean);
    };
    view.addEventListener('did-navigate', remember);
    view.addEventListener('did-navigate-in-page', remember);
    embedArea.appendChild(view);
  }

  STREAMING_SERVICES.forEach((svc) => {
    const btn = document.createElement('button');
    btn.className = 'streaming-pill';
    btn.dataset.svc = svc.id;
    btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px;color:var(--muted)">${svc.icon}</span>${escapeHtml(svc.label)}`;
    btn.addEventListener('click', () => { if (svc.id !== activeService) loadService(svc.id); });
    pillsRow.appendChild(btn);
  });

  loadService(activeService);

  // The webview is a normal element now, so there's nothing to sync on visibility changes.
  return { syncVisibility() {}, destroyWebview };
}

window.ModAPI.musicMod = Object.assign(window.ModAPI.musicMod || {}, { mountStreamingView });
})();
