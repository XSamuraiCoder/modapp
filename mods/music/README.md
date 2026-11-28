# Music

modapp's official music mod: a local library with playlists, system media controls, Spotify downloads
through spotDL, and streaming services that share the Browser's sign-ins.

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

## Download (spotDL)

1. Music looks for spotDL on your PATH, as `spotdl*.exe` in Downloads, and as `py -m spotdl` / `python3 -m spotdl`. You can also choose the file yourself or enter a custom command.
2. Paste one or more `open.spotify.com` track, album, playlist or artist links. `intl-xx/` and `?si=` are removed automatically.
3. Downloads go into the library. Albums and playlists also become a playlist, or are added to an existing playlist with the same name. You can change this with **Save to**.

**Download button on web pages.** Spotify pages opened in any webview (Browser tabs, the Streaming
view, other mods' webviews) get a floating **Download** button. On an album, playlist, artist or track page
it downloads that page. If a different song is playing, it also offers **The song that's playing**. Progress
and the result show up as a small message on the page. You can turn the button off in spotDL setup.

spotDL runs in a hidden terminal (the `pty.access` permission), so long albums don't run into `shell.run`'s 30-second limit. If spotDL reports that FFmpeg or Deno is missing, use **Install FFmpeg** or **Install Deno** under spotDL setup.

Only download music you have the right to.

## Permissions

| Permission | What Music uses it for |
| --- | --- |
| `fs.*` | its own data folder: library, playlists, cache |
| `pty.access` | running spotDL and longer copies without a time limit |
| `shell.run` | finding spotDL, checking its version, counting the old library |
| `dialog.pick` | the Add files… and Choose file… dialogs |
| `webview.access` | the Streaming view |
| `webview.browser_session` | the Streaming view uses the Browser's session, so you stay signed in |

The Streaming view uses the Browser mod's session (`persist:browser`). If you're signed in to Spotify (or Apple Music, YouTube Music, Amazon Music) in a Browser tab, you're signed in here too, and the other way round.
