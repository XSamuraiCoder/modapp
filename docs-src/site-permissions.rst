Browser site permissions
========================

Web pages in any mod's web view (Browser tabs, Music's Streaming view, sign-in popups) get Chrome-style site
permissions. Choices are kept per site and can be changed from the lock icon in the Browser's address bar or
on its Site settings page; **All permissions** shows the full list.

+---------+--------------------------------------------------------------------------------------------------+
| Default | Settings                                                                                         |
+=========+==================================================================================================+
| Ask     | Camera, microphone, location, notifications, MIDI (and full MIDI control), clipboard read, idle  |
|         | detection, window management, opening apps, file editing, local fonts, **devices on your local   |
|         | network**, **apps and services on this device** (localhost), automatic full screen, scrolling    |
|         | and zooming shared tabs, keeping your computer awake, AR, VR, hand tracking, NFC, smart cards,   |
|         | web app installation, web printing, automatic downloads (a page's second download asks).         |
+---------+--------------------------------------------------------------------------------------------------+
| Allow   | Motion sensors, background sync, payment handlers, keeping the screen on, third-party sign-in    |
|         | cookies, persistent storage, mouse lock, keyboard lock, sound, pop-ups, JavaScript, images.      |
+---------+--------------------------------------------------------------------------------------------------+

Blocking Sound mutes the site straight away. Blocking JavaScript or Images adds a Content-Security-Policy to
the site's pages (and the frames inside them) from the next load. Blocking Pop-ups refuses every pop-up the
site opens, including sign-in pop-ups. USB, serial, HID and Bluetooth devices use a picker, and only devices
you pick are remembered.
