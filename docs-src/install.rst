Install
=======

Windows, macOS and Linux packages are on the `latest
release <https://github.com/XSamuraiCoder/modapp/releases/latest>`__. On Linux, one command picks the right
one:

::

   curl -fsSL https://xsamuraicoder.github.io/modapp/install.sh | sh

+-----------------------------------------------------+-----------------------------------------------------+
| Your system                                         | What it installs                                    |
+=====================================================+=====================================================+
| apt (Debian, Ubuntu, Mint, Pop!_OS, ...)            | The ``.deb``, with ``sudo apt-get install``.        |
+-----------------------------------------------------+-----------------------------------------------------+
| dnf, yum or zypper (Fedora, RHEL, openSUSE, ...)    | The ``.rpm``.                                       |
+-----------------------------------------------------+-----------------------------------------------------+
| Anything else (Arch, Void, Gentoo, NixOS, Alpine,   | The ``tar.gz``, into ``~/.local/opt/modapp``        |
| Slackware, ...)                                     | without root: an app menu entry, the ``modapp://``  |
|                                                     | link handler, the icon, and                         |
|                                                     | ``~/.local/bin/modapp``.                            |
+-----------------------------------------------------+-----------------------------------------------------+

- Options (after ``| sh -s --``): ``--tar`` always uses the tar.gz, ``--prefix DIR`` installs it elsewhere,
  ``--uninstall`` removes a tar.gz install (settings and mods in ``~/.config/modapp`` are kept).
- Downloaded ``modapp-<version>.tar.gz`` yourself? Extract it and run ``./install.sh`` inside.
- Every release has a ``.sha256`` next to the tar.gz; the installer checks it.
- tar.gz installs update themselves from **Settings, Updates**, like the other builds. If the install folder
  isn't writable by you (for example under ``/opt``), the update stops and says how to update instead.
- If your kernel doesn't allow unprivileged user namespaces, the installer prints the one ``sudo`` command
  that makes the sandbox helper work.


Get the packages from the `download page <https://xsamuraicoder.github.io/modapp/>`__.

Windows builds are not Authenticode-signed yet, so SmartScreen may warn on the first run.
