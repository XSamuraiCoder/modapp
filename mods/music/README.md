# Music

modapp's official music mod: a local library with playlists, system media controls, downloads from
Spotify (spotDL) and YouTube, SoundCloud, Bandcamp, Deezer, Apple Music and more (yt-dlp), and streaming
services that share the Browser's sign-ins.

## Library

- Your tracks are stored in `mod-data/music/library/`. Tags and durations are read once and cached in `tracks.json`.
- **Playlists** live in the sidebar and are saved in `playlists.json`.
  - Make a new one with **+**. Rename or delete it from **⋯**, or by right-clicking it.
  - Add tracks by dragging them onto a playlist, or from a track's **⋯** menu.
  - Change the order by dragging tracks inside a playlist (only while the filter is empty).
- To add music, drop files on the list or use **Add files…**.
- On first run, tracks, playlists and settings from older music mods (their `mod-data` folders) are copied in automatically. Files that are already here are kept.

## Playback

- There's one player bar at the bottom: shuffle, previous, play/pause, next, repeat (off / all / one), seek and volume.
- **Previous** restarts the current song if more than 5 seconds have played. Otherwise it goes to the previous track. You can change this with `RESTART_THRESHOLD_SECONDS` in `script.js`.
- **System media controls** work through `navigator.mediaSession`. Electron passes it to MPRIS on Linux, the media flyout (SMTC) on Windows, and Now Playing on macOS. Media keys are handled the same way. You get title, artist, album, cover art and seek position, plus play, pause, stop, next, previous and seek.
- Keyboard shortcuts while the tab is open: **Space** plays or pauses, **← / →** go to the previous or next track.

## Download

| Link | How it's downloaded |
| --- | --- |
| Spotify track, album, playlist, artist, Liked Songs | spotDL |
| YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud, Audiomack, and any other site yt-dlp supports | yt-dlp, directly |
| Deezer track, album, playlist, artist (top songs) | track list from Deezer's public API, each song from a YouTube Music search (yt-dlp) |
| Apple Music song, album, playlist | track list from the iTunes lookup API / the playlist page, each song from a YouTube Music search (yt-dlp) |
| TIDAL, Amazon Music | not supported (DRM, no public track list) |

A YouTube link to a video inside a playlist or mix (`watch?v=…&list=…`) downloads just that song; paste the
`playlist?list=…` link for the whole playlist. Albums and playlists from every source become a playlist in
the library, like Spotify ones.

### spotDL

1. Music looks for spotDL on your PATH, as `spotdl*.exe` in Downloads, and as `py -m spotdl` / `python3 -m spotdl`. You can also choose the file yourself or enter a custom command.
2. Paste one or more `open.spotify.com` track, album, playlist or artist links. `intl-xx/` and `?si=` are removed automatically.
3. Downloads go into the library. Albums and playlists also become a playlist, or are added to an existing playlist with the same name. You can change this with **Save to**.

**Download button on web pages.** Spotify pages opened in any webview (Browser tabs, the Streaming
view, other mods' webviews) get a floating **Download** button. On an album, playlist, artist or track page
it downloads that page. If a different song is playing, it also offers **The song that's playing**. Progress
and the result show up as a small message on the page. You can turn the button off in spotDL setup.

spotDL runs in a hidden terminal (the `pty.access` permission), so long albums don't run into `shell.run`'s 30-second limit. If spotDL reports that FFmpeg or Deno is missing, use **Install FFmpeg** or **Install Deno** under Download setup.

**Spotify sign-in** (private playlists, Liked Songs): **Sign in to Spotify** runs spotDL's sign-in and opens
Spotify's page in a window inside Music that uses the Browser's session, so if you're signed in to Spotify in a
Browser tab you only press **Agree**. (On Linux and macOS spotDL is started with `BROWSER=echo`, so it prints
the address instead of launching the system browser from the hidden terminal. On Windows the system browser
still opens, and **Sign in here instead** opens the in-app window.)

### yt-dlp

Music looks for yt-dlp on your PATH, next to spotDL (pip installs it with spotDL), as `yt-dlp*.exe` in
Downloads, and as `python3 -m yt_dlp` / `py -m yt_dlp`. It uses spotDL's FFmpeg and Deno when you installed
them with the buttons above. Options are written to `ytdlp-job.conf` and the links to `ytdlp-urls.txt` in the
mod's data folder, so nothing from a link or title passes through a shell.

Only download music you have the right to.

## Permissions

| Permission | What Music uses it for |
| --- | --- |
| `fs.*` | its own data folder: library, playlists, cache |
| `pty.access` | running spotDL, yt-dlp and longer copies without a time limit |
| `shell.run` | finding spotDL and yt-dlp, checking their versions, counting the old library |
| `net.fetch` | reading Deezer and Apple Music track lists |
| `dialog.pick` | the Add files… and Choose file… dialogs |
| `webview.access` | the Streaming view |
| `webview.browser_session` | the Streaming view uses the Browser's session, so you stay signed in |

The Streaming view uses the Browser mod's session (`persist:browser`). If you're signed in to Spotify (or Apple Music, YouTube Music, Amazon Music) in a Browser tab, you're signed in here too, and the other way round.
