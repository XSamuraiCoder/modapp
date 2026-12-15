Security and trust
==================

Mods are fully trusted code. Permissions limit what an honest mod can reach and make mistakes visible. They
are not a sandbox against a hostile mod, so install only mods you trust.

- Mod ids and asset paths are validated, and each mod's files and data live in separate folders.
- Mods from the index are checked against the index's size and SHA-256 before they are unpacked, and
  ``modapp://`` links can only name a mod in the index.
- Installs show the mod's permissions in a native dialog first. Zip contents are checked for path escapes,
  symlinks and size, and download links refuse private network addresses.
- Webviews load only http and https pages, with separate storage per mod.
- Rendered markdown escapes all text first, so release notes cannot run script.
- Installing an update does not need a native confirmation, so any installed mod can start one.

