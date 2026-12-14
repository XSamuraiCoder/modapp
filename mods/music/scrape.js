// Finding songs without Spotify's API: reads a public Spotify link's song list, and picks the right
// result from a YouTube Music search. No sign-in, no tokens. Loaded before script.js (mod.json "scripts");
// it has no dependencies of its own, so it can also be run under Node.
(function () {
  'use strict';

  const EMBED_LIMIT = 100; // the embed page lists at most this many songs of a playlist

  // ---- Spotify's embed page ----
  // The player that sites put on their pages lists a public link's songs to anyone. Its data is a JSON
  // blob whose nesting Spotify changes now and then, so look for the object that has the shape we need.
  function findEntity(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (typeof (node.name || node.title) === 'string' && (Array.isArray(node.trackList) || (Array.isArray(node.artists) && node.duration))) return node;
    for (const value of Object.values(node)) {
      const found = findEntity(value, depth + 1);
      if (found) return found;
    }
    return null;
  }

  // { name, tracks: [{ title, artists, durationMs }] }, or null when the page holds no song list.
  function parseEmbed(kind, html) {
    const json = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
    let entity;
    try { entity = findEntity(JSON.parse(json)); } catch { return null; }
    if (!entity) return null;
    const name = entity.name || entity.title;
    if (kind === 'track') {
      const artists = (entity.artists || []).map((a) => a.name).filter(Boolean).join(', ');
      return { name: '', tracks: [{ title: name, artists, durationMs: entity.duration }] };
    }
    const tracks = (entity.trackList || [])
      .filter((t) => t.title && t.isPlayable !== false)
      .map((t) => ({ title: t.title, artists: t.subtitle || '', durationMs: t.duration }));
    return tracks.length ? { name, tracks } : null;
  }

  // fetchText(url) resolves to the page, or '' when it couldn't be read.
  async function readPublicSpotify(kind, url, fetchText) {
    const id = /\/(?:track|album|playlist)\/([A-Za-z0-9]+)/.exec(url)?.[1];
    if (!id || !['track', 'album', 'playlist'].includes(kind)) return null;
    try { return parseEmbed(kind, await fetchText(`https://open.spotify.com/embed/${kind}/${id}`)); } catch { return null; }
  }

  // ---- choosing among search results ----
  // Other versions of a song. One of these in a result but not in the wanted title counts against it.
  const VARIANTS = ['live', 'remix', 'cover', 'karaoke', 'instrumental', 'acoustic', 'sped', 'slowed', 'reverb', 'nightcore', '8d', 'edit', 'mashup', 'tribute'];
  const words = (text) => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // "Song (feat. X) - 2011 Remaster" -> "Song"
  const plainTitle = (title) => String(title || '').replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\s-\s.*(remaster|version|mono|stereo|feat\.?).*$/i, ' ').trim() || String(title || '');
  const share = (wanted, have) => (wanted.length ? wanted.filter((w) => have.has(w)).length / wanted.length : 0);

  // A word starting with "-" means "leave this out" to a search, so an artist like "-Prey" found nothing.
  const searchText = (text) => String(text || '').replace(/(^|\s)-+/g, '$1').replace(/\s+/g, ' ').trim();

  // Where to look for a song, most precise first: YouTube Music's songs, the same with less in the query,
  // then ordinary YouTube, which has the uploads (slowed, sped up, fan edits) Music doesn't list.
  function searchUrls(track) {
    const first = String(track.artists || '').split(/,|&|;/)[0];
    const music = (query) => `https://music.youtube.com/search?q=${encodeURIComponent(searchText(query))}#songs`;
    return [...new Set([
      music(`${track.artists} ${track.title}`),
      music(`${track.title} ${first}`),
      `ytsearch5:${searchText(`${first} ${track.title}`)}`,
    ])];
  }

  // candidate: { title, artist, uploader, duration (s) }, position: 0 for the top result.
  function scoreMatch(track, candidate, position = 0) {
    const inTitle = new Set(words(candidate.title));
    const credits = new Set([...inTitle, ...words(candidate.artist), ...words(candidate.uploader)]);
    const title = share(words(plainTitle(track.title)), inTitle);
    const artist = share(words(String(track.artists || '').split(/,|&|;/)[0]), credits);
    const off = track.durationMs && candidate.duration ? Math.abs(candidate.duration - track.durationMs / 1000) : null;
    const length = off === null ? 0 : off <= 3 ? 1 : off <= 15 ? 0.6 : off <= 30 ? 0 : -1;
    const wantedWords = new Set(words(track.title));
    const variants = VARIANTS.filter((v) => inTitle.has(v) && !wantedWords.has(v)).length;
    const score = 2 * title + 1.5 * artist + 1.5 * length - 1.5 * variants - 0.05 * position;
    // Nothing in common and the wrong length: not this song at all.
    // Asked for a slowed or remixed version: the plain song is the wrong one.
    const missing = VARIANTS.filter((v) => v !== 'edit' && wantedWords.has(v) && !inTitle.has(v)).length;
    const usable = !missing && (title >= 0.5 || (title > 0 && artist > 0) || (off !== null && off <= 3 && artist > 0));
    return { score, usable, sure: title === 1 && artist === 1 && length === 1 && !variants };
  }

  // The best usable candidate, or null.
  function pickMatch(track, candidates) {
    let best = null;
    candidates.forEach((candidate, position) => {
      const match = scoreMatch(track, candidate, position);
      if (match.usable && (!best || match.score > best.score)) best = { ...match, candidate };
    });
    return best;
  }

  const api = { EMBED_LIMIT, parseEmbed, readPublicSpotify, searchUrls, scoreMatch, pickMatch };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.ModAPI.musicMod = Object.assign(window.ModAPI.musicMod || {}, { scrape: api });
})();
