# lgtv-grok

A rooted LG OLED, made my own: **Grok as the voice assistant** on the remote's mic button (an overlay
over whatever is playing, that can see the screen and knows the TV), an **Apple TV-style launcher**,
the **Home button as the Apple TV's own Home** (tap, double-tap for its app switcher, hold for the
launcher), the TV **turning on to the Apple TV** (HDMI 1) with no Live TV/LG Channels flash, and
the Apple TV **controlled over the network** (pyatv's Companion protocol, ported to node).

Everything runs on the TV itself, as root, through Homebrew Channel's telnet shell. Nothing of LG's
is modified on disk: the add-ons live in `/var/lib/grokvoice`, start from webosbrew boot hooks, and
come out by deleting them.

## Tested on

| | |
|---|---|
| TV | **LG OLED65C3PUA** (65" C3, 2023, LG Display panel) |
| webOS | **11.2.0** |
| Firmware | **43.22.04** |
| Root | Homebrew Channel 0.8.0, via [manifestbro](https://github.com/slatinsky/manifestbro) |
| Home screen | [Glasshouse](https://github.com/rorygallagher2024/glasshouse) 0.181.0 |
| Remote | LG Magic Remote MR23 |
| Apple TV | on HDMI 1, a Sonos soundbar on HDMI 2 (ARC) |

Other models and firmware may differ in the details (key codes, service names, the input device's
name): the scripts are written for this TV, so read before you run.

## Installation

1. **Root the TV with [manifestbro](https://github.com/slatinsky/manifestbro).** It installs the
   Homebrew Channel without Developer Mode, on webOS 5.3.0 to 11.2.0 (see its README for patched
   firmware). In Homebrew Channel, turn on **Block system updates** so an update doesn't take root
   away, and make sure **telnet** is on: everything here uses the root shell on port 23.
2. **Install [Glasshouse](https://github.com/rorygallagher2024/glasshouse)** and turn on its
   Home screen (it takes over LG's Home). The launcher here runs as Glasshouse's custom launcher,
   and Grok reads Glasshouse's API for the TV's details.
3. **On your computer** (a Mac: the scripts use `ipconfig`, `sips`, python3 and node), clone this
   repo and point it at the TV:
   ```bash
   git clone https://github.com/SuspectOnTheLam/lgtv-grok.git && cd lgtv-grok
   export TV_HOST=192.168.1.50        # your TV's IP address
   bin/tvsh 'id'                      # should print uid=0(root)
   ```
4. **The launcher** (based on [webos-vibehack](https://github.com/OmkarK97/webos-vibehack)): make
   `launcher/apps.js` and `launcher/icons/` for your TV with webos-vibehack's `sync-apps.py`, add
   the entries in `launcher/apps.example.js`, put a wallpaper at `launcher/background.jpg` if you
   like, then `bin/update-launcher`. It installs the launcher and uploads it to Glasshouse as its
   Home screen.
5. **Grok:** create an API key at [console.x.ai](https://console.x.ai) (voice is billed per use;
   nothing calls xAI until you press the mic button). Run `bin/update-grok`, open the **Grok** tile,
   then **Sign in with your phone** and paste the key on the page it shows. Set Glasshouse's **AI**
   remote key to *nothing* so LG's own assistant stays off:
   ```bash
   bin/tvsh 'curl -s -X POST -H "Content-Type: application/json" -d "{\"key\":\"ai\",\"action\":\"nothing\"}" http://127.0.0.1:8080/api/remotekeys'
   ```
6. **The Apple TV:** pair once (the Apple TV shows a code):
   ```bash
   bin/tvsh 'curl -s "http://127.0.0.1:8791/atv/pair/start?name=Living%20Room%20Apple%20TV"' 30
   bin/tvsh 'curl -s "http://127.0.0.1:8791/atv/pair/finish?pin=1234"' 30     # the code on screen
   ```
7. **The boot hooks** (power-on to HDMI 1, and the Home button):
   ```bash
   bin/tv-push tv/60-hdmi1-on-power /var/lib/webosbrew/init.d/60-hdmi1-on-power
   bin/tv-push tv/remote-grab.py /var/lib/grokvoice/remote-grab.py
   bin/tv-push tv/62-remote-grab /var/lib/webosbrew/init.d/62-remote-grab
   bin/tvsh 'chmod +x /var/lib/webosbrew/init.d/6*'
   ```
   Restart the TV (or run each hook once). `62-remote-grab` restarts LG's compositor once at boot,
   which blanks the screen for a moment.

Everything below is the reference: how each piece works, and what was found along the way.

## Telnet

```bash
telnet $TV_HOST            # interactive root shell, no password (exit with `exit`)
bin/tvsh 'id; uptime'      # one-off commands from a script; optional 2nd arg = seconds to wait
```

The TV has BusyBox, `curl`, `wget`, `luna-send` and `luna-send-pub`. It has no `httpd` and no
`ares`. The scripts need `TV_HOST` (the TV's IP address) and work out the Mac's IP from en0/en1
(override it with `MAC_IP=…`).

## Scripts (`bin/`)

| Script | What it does |
|---|---|
| `tvsh 'cmds' [secs]` | Runs commands on the TV as root and prints the output |
| `tv-push local tv-path` | Copies a file to the TV (the Mac serves it on :8765, the TV `wget`s it) |
| `tv-pull tv-path local` | Copies a file from the TV (the TV `curl`-posts it to the Mac on :8768) |
| `tv-screenshot [out.png]` | Screenshots the TV to the Mac |
| `update-launcher` | Bumps the version, packages `launcher/`, installs it, and uploads it to Glasshouse |

macOS may ask to let Python accept incoming connections (for `tv-push`/`tv-pull`): allow it.

## The launcher

`launcher/` is the vibehack launcher (`com.gathin.tvhome`, from
[OmkarK97/webos-vibehack](https://github.com/OmkarK97/webos-vibehack)) **exactly as deployed**.
Edit it here, then run `bin/update-launcher`. Compared with the repo, it has:

- `apps.js`: the TV's own app list and icons, plus added tiles. Running the repo's `install.sh` /
  `sync-apps.py` would rebuild this and lose them.
- `config.js`: four columns; the first row (`dockApps`) is HDMI 1, 3 and 4 (HDMI 2, the Sonos sound bar, is hidden here and from the Inputs menu via `hiddenInputs`). It also hides LG Gallery+,
  Developer Mode, Apple TV, Netflix, Crave, Prime Video, Sports, Disney+, Amazon Alexa, Camera,
  Home Hub, LG Link, Media Player, Memory Care, Apps (the Content Store), Web Browser and the
  Glasshouse dashboard tile (see `hiddenApps`).
- No Live TV in the Inputs menu (`liveTvApp: ''`): with no antenna, Live TV plays LG Channels.
- `background.jpg` + `style.css`: the wallpaper (a photo, rotated upright and stripped of its
  EXIF/GPS data), darkened under the tiles. Replace the file to change it.
- `apps.js` also has an **AirPlay** tile (`airplay`, a hidden system app the sync skips). There's no Google Cast app
  to add: Cast is a background service (`com.webos.service.chromecast`) started from the phone.
- `glasshouse.html` + a **Glasshouse Home** tile (`glasshouse.home`, not a real app): shows
  Glasshouse's own home screen (Minimal) inside the launcher. Glasshouse only serves the chosen
  launcher, so this page loads `/assets/home-minimal.html` with `home-kit.js` itself. Home or Back
  returns to the vibehack launcher.
- `index.html` / `app.js`: no Wi-Fi pill in the header (just Inputs and Settings).
- `app.js`: when it runs as Glasshouse's Home page (`window.Glasshouse` exists), it opens apps
  through `Glasshouse.open` and keeps the tile order in `Glasshouse.storage`. Glasshouse only opens
  apps on its own Home's list (it refuses Settings with "that is not on Glasshouse Home"), so for
  those it falls back to the luna bus (`PalmServiceBridge`).

### How Home works

Glasshouse (tvweb) bind-mounts its own app over LG's Home (`com.webos.app.home`), so Home, Back
from the last app, and waking from standby all open Glasshouse Home. Glasshouse Home shows the
**chosen custom launcher**, which is the vibehack launcher (`own`). So single and double presses of
Home both land on it.

```bash
# which launcher is chosen: "own" (vibehack) or "minimal" (Glasshouse's own)
bin/tvsh 'cat /var/lib/tvweb/home-launcher/launcher.json'
# switch back to Glasshouse's own Home (or use the dashboard's Home tab)
bin/tvsh 'curl -s -X POST -H "Content-Type: application/json" -d "{\"choose\":\"minimal\"}" http://127.0.0.1:8080/api/home/launcher'
# switch to the vibehack launcher again
bin/tvsh 'curl -s -X POST -H "Content-Type: application/json" -d "{\"choose\":\"own\"}" http://127.0.0.1:8080/api/home/launcher'
```

Glasshouse's dashboard: http://$TV_HOST:8080, or the Glasshouse tile in the launcher.

## Power-on opens HDMI 1 (Apple TV)

`tv/60-hdmi1-on-power` is installed as `/var/lib/webosbrew/init.d/60-hdmi1-on-power`. It watches
the TV's power state. About 3 s into standby, LG's boot manager (`/sbin/bootd`, log
`/var/log/bootd.log`) preloads the "Last Input App", and that's what shows at power-on. It takes it
from the settings service: category `general`, keys `physicalLastInputApp` /
`physicalLastInputType`. So going into standby, the script sets those (and `lastInputApp` /
`lastInputAppType`, plus LG's input manager via `com.webos.service.eim/setLastInput`) to HDMI 1, at
0, 1, 2 and 5 s. That stops Live TV / LG Channels flashing. As a fallback, a wake that lands
anywhere else opens HDMI 1, and so does a cold boot if the TV is still on Live TV, LG Channels or
LG's Home. Turning only the screen off and on does nothing. LG's **Home Auto Launch** stays
**off**, so neither LG nor Glasshouse opens Home at power-on.

(`/var/lib/eim/lastinput` holds the same values, but bootd doesn't use it at power-on. LG's
original copy is saved as `/var/lib/webosbrew/lastinput.orig`.)

```bash
bin/tvsh 'cat /var/lib/webosbrew/hdmi1-on-power.log'                 # what it did
bin/tv-push tv/60-hdmi1-on-power /var/lib/webosbrew/init.d/60-hdmi1-on-power   # update it, then:
bin/tvsh 'chmod +x /var/lib/webosbrew/init.d/60-hdmi1-on-power; setsid /var/lib/webosbrew/init.d/60-hdmi1-on-power </dev/null >/dev/null 2>&1'
bin/tvsh 'rm /var/lib/webosbrew/init.d/60-hdmi1-on-power'          # uninstall (from next boot)
```

## Grok voice (mic button)

Press the remote's **mic** button: a Grok overlay (an orb at the bottom, with the words above it)
appears over whatever is playing, the Apple TV or YouTube included, and the picture keeps playing.
Talk, and Grok answers out loud. Press mic again to interrupt or ask more; **Back** closes it, and
it closes itself 5 s after an answer. Ask about what's on screen and Grok looks.

How it fits together:

- **The overlay** (`grok/app/`) runs as LG's own **`com.webos.app.adoverlayex`**, an unused ad
  overlay app. Its files live in `/var/lib/grokvoice/overlay` and are bind-mounted over that app's
  read-only folder, keeping LG's `appinfo.json`. LG's overlays are trusted system apps; installed
  as a normal homebrew app (trustLevel `default`), the overlay blanked the video under it.
  Unmount it, or reboot without the boot hook, to give LG back its app.
- **The helper** (`grok/server.js` → `/var/lib/grokvoice/server.js`), started and re-mounted at
  boot by `grok/61-grokvoice`, on `127.0.0.1:8791`:
  - **The mic button:** it follows the system log (`/tmp/var/log/messages`), where lginput2 logs
    every press as `NL_BUTTON_CLICK … "KEY_VOICE"`. A press starts recording and opens or
    relaunches the overlay.
  - `/token`: short-lived xAI client secrets, from the API key in `/var/lib/grokvoice/xai-key`
    (root-only; also `.xai-key` here, which git ignores).
  - `/mic`: the remote's microphone (16 kHz PCM) from LG's `com.webos.service.voiceinput`
    (`startStreaming {deviceType: 'remote'}` → a socket).
  - `/screen/capture` and `/screen/describe`: a screenshot (`com.webos.service.capture`) described
    by `grok-4.20-0309-non-reasoning`, for Grok's `look_at_screen` tool. The overlay hides itself
    during the capture. Protected or HDR video may capture black; menus and text still come
    through.
- **What Grok can do** (its tools): `look_at_screen` (frames from just before the press), `get_tv_info`
  (time, location, what's on, volume, apps, inputs, network), `get_weather` (Open-Meteo, at the
  TV's postal code, shown as a weather card), `set_volume`, `open_app`, `switch_input`,
  `tv_power`, `show_card` (A2UI-style cards above the orb: title, body, rows, items) and xAI's
  built-in `web_search` and `x_search`. The TV tools run in the helper (`POST /tool`).
  Nothing calls xAI until the button is pressed, and screen frames are only sent if Grok looks.
- **Ducking:** while Grok is up, what's playing drops to 8% (`UMI/setInputVolume` on the playing
  pipelines), and Grok's voice is boosted (×2.2, with a limiter).
- **Voice:** xAI's realtime API (`wss://api.x.ai/v1/realtime`, `grok-voice-latest`, voice `eve`,
  server VAD), with the 24 kHz reply played through Web Audio.
- **Glasshouse:** its `ai` remote key is set to *nothing*. That keeps LG's voice assistant
  (voiceconductor) off, so LG's voice screen doesn't open on the mic button.
- **If the mic stops working entirely,** re-pair the remote (Back + Home for 5 s). Its mic link
  (`/dev/hidraw0`) normally sleeps when idle and wakes on a press.
- **Deploy changes:** `bin/update-grok`. **Logs:** `bin/tvsh 'tail /var/lib/grokvoice/server.log'`.

## Apple TV: Home button and network remote

Two connections, kept open by the helper and reconnecting by themselves (backing off to 5 minutes
while the Apple TV is away), both on **one pairing** (`/var/lib/grokvoice/appletv.json`, root-only).
All of it is ported from [pyatv](https://github.com/postlund/pyatv) to node's own crypto:

- **Companion** (`grok/appletv.js`): pairing, the encrypted session, and pyatv's whole Companion
  API: every remote button (with long and repeated presses), wake/sleep and its status (awake,
  asleep, screensaver, pushed live), the app list and launching apps or URLs, playback
  (`_mcc`: play, pause, next, previous, skip by seconds, volume), the touch surface (swipes),
  user profiles (list, switch), and **typing**: the Apple TV's open text field is read and set
  through RTI (NSKeyedArchiver archives, `grok/bplist.js`).
- **What's playing** (`grok/airplay.js`): an AirPlay 2 remote-control session (pair-verify on port
  7000 with the Companion keys, which the Apple TV accepts; encrypted RTSP SETUP of an event channel
  and a data stream) carrying MRP protobufs (`grok/protobuf.js`, the fields from pyatv's .proto
  files). The helper tracks the active app and player: title, show, season and episode, artist and
  album, state, position and duration, and the artwork. Playback commands also go this way
  (seek to a position, the app's own skip).
- **Grok's `apple_tv` tool**: status, now_playing (optionally as a card with the artwork and a
  progress bar), open_app (by name, fuzzy), apps, open_url, play, pause, play_pause, stop, next,
  previous, skip, seek, press, type_text / append_text / clear_text / read_text, swipe, volume,
  profiles, switch_profile, wake, sleep. Anything that changes the Apple TV's screen wakes it and
  switches the TV to HDMI 1 first. After opening an app (or a URL) it looks at the screen once:
  an app's "Who's watching?" picker is read (names in order), and the profile in the `appProfile`
  setting (default "Wilson") is picked with left/right/select; `pick_profile` does it on demand.
  The TV's own `open_app` falls back to the Apple TV for an app the TV doesn't have.
- **HTTP** (127.0.0.1:8791): `/atv/status`, `/atv/artwork` (JPEG), `/atv/apps`,
  `/atv/tool?action=…&…` (the tool, from a shell), `/atv/press?button=…&times=&hold=`,
  `/atv/repair` (pair again by itself), `/atv/discover`, `/atv/pair/start?name=…` then
  `/atv/pair/finish?pin=1234`.
- **The Grok app** has an Apple TV section: connected or not, awake or asleep, what's playing, and
  *Pair again*.
- If the Apple TV rejects the keys, the helper pairs again by itself: it switches to HDMI 1, asks
  to pair, reads the code off a screenshot with the vision model and finishes. If it can't read
  the code, it shows a toast asking you to pair from the Grok app.
- **Home on HDMI 1, with no black:** `tv/remote-grab.py` (started at boot by
  `tv/62-remote-grab`, log `/var/lib/grokvoice/remote-grab.log`) grabs the Magic Remote's input
  device ("LGE M-RCU - Builtin [0]", `EVIOCGRAB`) and passes everything through a uinput copy with
  the same name and capabilities. The exception is Home (key 773) while the Apple TV is in front.
  It never reaches LG unless held: **one press** is the Apple TV's Home, **two quick presses**
  (within 0.35 s) are its Home twice (the app switcher), both sent over the network through the
  helper (`/atv/press?button=home&times=`), and **holding** (0.6 s) passes Home on to LG, which opens
  the launcher. The remote's movement (and key 1198) is dropped while Home is down and for 0.5 s
  after, or LG's pointer pops up. While it runs (`/var/lib/grokvoice/remote-grab.active`), the
  helper's log-based Home handling and the launcher's pre-blank are off.
  The compositor (surface-manager) only takes input devices when it starts, so the boot hook
  restarts it once after the copy exists and brings back what was on screen. That's one brief blank
  at boot.
  - **If the grab exits** (crash, or the remote disconnecting), the kernel hands the real remote
    straight back to LG: everything keeps working, Home just becomes LG's again until the next
    boot or a rerun of the hook.
  - **Off:** `touch /var/lib/grokvoice/remote-grab-off`. **Now:** kill `remote-grab.py`.
  - **Remove:** delete `/var/lib/webosbrew/init.d/62-remote-grab`.
  - Without the grab, the helper's fallback still works: one press switches back to HDMI 1 after a
    brief black frame.
- HDMI-CEC can't do Home on the Apple TV: Root Menu does nothing, Top/Contents Menu open Control
  Center, and Exit is Back. (`tv/cec-key` sends raw CEC through `/dev/cec0`; tx_status is byte 9
  of `struct cec_msg`.)

## The launcher's inputs

The launcher asks the helper (`/inputs`, `/inputs/icon?app=`) each time it opens. Tile names, the
dock title and the Inputs menu follow the names set on the TV. The icons stay the launcher's own
(`/inputs/icon` still serves the TV's, unused).

## Grok: more

- The **Grok** app (`grok/settings-app`, `com.local.grok.settings`) has Conversations (the last
  100, from `/var/lib/grokvoice/history.json`: transcripts and cards) and the settings.
- On the overlay, cards wrap, fit the screen and scroll. Up/Down scrolls, OK keeps a card on
  screen, Back closes.
- `get_tv_details(section)`: Glasshouse's read-only API (system, panel hours, activity, HDMI
  signal, picture, audio, apps…), with secrets stripped, plus LG's model, serial and panel data.
  Manufacture date is estimated from the serial: 409… means September 2024.
- Ducking covers HDMI (stream type `umilivetv`). The sound comes back when the overlay closes,
  which the helper sees in the system log.
- Grok's voice is about half as loud over HDMI inputs as over apps. "Grok's volume" in the app
  adjusts it further.
- `bin/update-grok` also reloads the preloaded overlay, so changes show at once.

## Useful commands

```bash
# app in front
bin/tvsh 'luna-send -n 1 luna://com.webos.applicationManager/getForegroundAppInfo "{}"'
# open an app
bin/tvsh 'luna-send -n 1 luna://com.webos.applicationManager/launch "{\"id\":\"com.gathin.tvhome\"}"'
# close an app
bin/tvsh 'luna-send -n 1 luna://com.webos.applicationManager/closeByAppId "{\"id\":\"youtube.leanback.v4\"}"'
# install any .ipk (after tv-push)
bin/tvsh 'luna-send-pub -i luna://com.webos.appInstallService/dev/install "{\"id\":\"<app id>\",\"ipkUrl\":\"/tmp/x.ipk\",\"subscribe\":true}" & sleep 12; kill $!' 15
# homebrew/dev apps installed
bin/tvsh 'ls /media/developer/apps/usr/palm/applications'
# Glasshouse log (it logs every app the Home page opens)
bin/tvsh 'tail -20 /var/lib/tvweb/tvweb.log'
```

## Where things are on the TV

| Path | What |
|---|---|
| `/media/developer/apps/usr/palm/applications/` | Installed homebrew apps, including `com.gathin.tvhome` |
| `/var/lib/tvweb/` | Glasshouse: server, `tvweb.log`, `home-launcher/` (custom launchers) |
| `/var/lib/webosbrew/init.d/` | Boot scripts (`50-tvweb`, `50-lifesgoodwithoutspying`) |
| `/home/root/tvhome-backup-202612172248` | The launcher as it was before the 2026-12-17 update |

## Notes

- **No Developer Mode renewals needed.** `/var/luna/preferences/devmode_enabled` is a folder
  (the rooting setup) and the Developer Mode app is gone, so no session expires and wipes apps.
- **Don't reinstall the Developer Mode app.** The rooting guides advise against keeping it on a
  rooted TV.
- **No app-over-app picture-in-picture.** webOS shows only one app at a time. LG's Multi View
  (`com.webos.app.multiviewsettings`) pairs an app with an input, Live TV or screen share, not
  with another app.

## LG Channels, off

- LG's own switch: `option.channelplus` set to `off` (`setSystemSettings`), the same as turning LG
  Channels off in LG's menu. Back on: set it to `on`.
- LG still loads the app in the background now and then; the Grok helper closes it whenever it
  runs without being on screen (checked every 2 minutes and on each launch in the system log).
- The launcher leaves it and Live TV out of its tiles and Inputs menu (`launcher/config.js`).

## "Hi LG" opens Grok

- LG's own wake-word engine (`trigger_thinq`, always running) logs each detection as
  `NL_FARVOICE_TRIGGER {..."type":"HiLG",..."pass":"true"}`. The helper opens Grok on it: no
  listening of its own, no API calls until Grok is open.
- Grok then listens through the TV's far-field mic: `voiceinput startStreaming
  {"deviceType":"internal"}` gives LG's preprocessed (echo-cancelled) stream, **5 interleaved
  16 kHz 16-bit channels** (0, 1, 3 and 4 identical and cleanest, ~20 dB voice over noise; found by playing a 1 kHz tone with `paplay` and reading the spectrum:
  80,000 samples/s with images at fifths); channel 0 is kept as 16 kHz mono, with automatic gain.
- The mic button still uses the remote's mic. Its key code (428 on the MR23) is learned from the
  first press and then read straight from `tv/remote-grab.py`, ~0.9 s sooner than LG's log.

## While Grok listens on the Apple TV

The soundbar gets the Apple TV's sound untouched (eARC passthrough of Dolby), so the TV can't turn it
down (the ducking finds no stream it can change). Instead, when Grok opens (mic button or "Hi LG")
while the Apple TV is playing, the helper pauses it over the AirPlay/MRP connection, and plays it
again when Grok closes, unless Grok itself changed playback in between.
