// An example of launcher/apps.js. The real one is made for your TV: run webos-vibehack's
// sync-apps.py (https://github.com/OmkarK97/webos-vibehack), which reads your TV's apps, icons and
// inputs into apps.js and icons/, then add the entries this repo uses (below) to its apps list.
window.TV_APPS = {
  apps: [
    // The Grok app (grok/settings-app): conversations and settings.
    { id: 'com.local.grok.settings', title: 'Grok', icon: 'icons/com.local.grok.settings.png', iconColor: '#4fc3ff' },
    // Not an app: Glasshouse's own home screen, shown inside the launcher (glasshouse.html).
    { id: 'glasshouse.home', title: 'Glasshouse Home', icon: 'icons/com.tvweb.dashboard.png', iconColor: '#ece7df' },
    // A hidden system app the sync skips.
    { id: 'airplay', title: 'AirPlay', icon: 'icons/airplay.png', iconColor: '#ffffff' },
    // An input with no device yet: the sync leaves it out.
    { id: 'com.webos.app.hdmi3', title: 'HDMI 3', icon: 'icons/com.webos.app.hdmi3.png', iconColor: '#ffffff' }
    // ... and every app sync-apps.py found.
  ],
  inputs: [
    { appId: 'com.webos.app.hdmi1', label: 'Apple TV' }
    // ... as sync-apps.py found them (the launcher renames them live, from the TV's own names).
  ]
};
