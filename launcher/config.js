// Launcher configuration. Edit this file, then run webos-launcher/install.sh.
// App ids: run `python3 sync-apps.py --list` (or look in app/apps.js after a sync).
window.CONFIG = {
  // Apps pinned to the dock row at the bottom, in this order. Missing apps are skipped.
  // The TV's inputs, as the first row (HDMI 2, the Sonos sound bar, is hidden).
  dockApps: ['com.webos.app.hdmi1', 'com.webos.app.hdmi3', 'com.webos.app.hdmi4'],

  // Apps never shown as tiles (inputs and Live TV are already in the Inputs menu).
  hiddenApps: [
    'com.gathin.tvhome',
    'com.webos.app.livetv',
    'com.webos.app.lgchannels',   // LG Channels
    'shortcutcopilot',            // Copilot
    'com.webos.app.lifeonscreen', // LG Gallery+
    'com.palmdts.devmode',        // Developer Mode (not installed; the TV is rooted)
    'com.apple.appletv',          // Apple TV
    'netflix',                    // Netflix
    'ca.bellmedia.crave',         // Crave
    'amazon',                     // Prime Video
    'com.webos.app.sportsteamsettings', // Sports
    'com.disney.disneyplus-prod', // Disney+
    'amazon.alexa.view',          // Amazon Alexa
    'com.tvweb.dashboard',        // Glasshouse dashboard (Glasshouse Home has its own tile)
    'com.webos.app.camera',       // Camera
    'com.webos.app.homeconnect',  // Home Hub
    'com.webos.app.lglink-full',  // LG Link
    'com.webos.app.mediadiscovery', // Media Player
    'com.webos.app.storagemanager', // Memory Care
    'com.webos.app.discovery',    // Apps (LG Content Store)
    'com.webos.app.browser',      // Web Browser
    'com.webos.app.hdmi2'         // Sonos Sound Bar (HDMI 2)
  ],

  // Inputs left out of the Inputs menu at the top.
  hiddenInputs: ['com.webos.app.hdmi2'],   // Sonos Sound Bar

  // The Live TV app, offered at the end of the Inputs menu. Leave empty to omit.
  liveTvApp: '',   // Live TV left out: on this TV it plays LG Channels

  // Tiles per row in the grid; the dock always has this many slots.
  columns: 4
};
