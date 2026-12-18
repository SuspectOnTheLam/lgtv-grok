/*
 * Grok voice for the TV.
 *
 * Opened by the remote's microphone button (Glasshouse maps it to this app), or pressed again while
 * open (a relaunch), or OK: each starts listening. The remote's microphone comes from the grokvoice
 * helper on the TV (127.0.0.1:8791/mic, 16 kHz 16-bit mono PCM), and goes to xAI's realtime voice
 * API over a WebSocket opened with a short-lived token from the same helper (/token): the API key
 * stays on the TV, out of this page. xAI's server VAD ends the turn; Grok's spoken reply (24 kHz
 * PCM) plays through Web Audio while its words appear on screen. Press the mic again to interrupt.
 * It is a transparent overlay: the orb sits at the bottom over whatever is playing, with the words
 * above it. Back closes it, and it closes itself a few seconds after Grok has answered.
 */
(function () {
  'use strict';

  var HELPER = 'http://127.0.0.1:8791';
  var WS_URL = 'wss://api.x.ai/v1/realtime?model=grok-voice-latest';
  // Settings from the Grok Settings app (the helper's /settings), read each time it opens.
  var cfg = { voice: 'eve', style: 'orb', textSize: 'medium', closeAfter: 5, screen: true, voiceLevel: 1, front: '' };
  var INSTRUCTIONS =
    'You are Grok, the voice assistant built into a living-room LG TV, talking out loud. Keep replies short ' +
    'and conversational: one to three sentences unless asked for more. Plain speech only, no lists or ' +
    'markdown, and say numbers the way people say them. ' +
    'You can see the TV: call look_at_screen whenever the user mentions what they are watching, playing or ' +
    'looking at, or asks about anything that might be on screen (this show, that actor, the score, this menu). ' +
    'Answer from what you see; do not describe the whole screen unless asked. ' +
    'You know the TV: call get_tv_info for the time, date, where the TV is, what is on, the volume, the apps ' +
    'and the inputs, and get_tv_details for anything deeper (model, serial and age, panel hours, signal, ' +
    'settings, storage, what was watched when). You can control it: set_volume, open_app, switch_input, tv_power (only when clearly ' +
    'asked to turn it off). For the weather call get_weather: it puts a weather card on screen, so just give ' +
    'the gist out loud. When something is easier to see than to hear (a list, a schedule, scores, a recipe, ' +
    'a comparison), call show_card to put it on screen and keep the spoken answer brief. Use web_search and ' +
    'x_search for news, facts and anything recent. ' +
    'The Apple TV (HDMI 1) is connected to you directly: use apple_tv for anything on it. To get somewhere or do ' +
    'something on its screen (find a show, play an episode, get past an ad, open a menu, change a setting), call ' +
    'apple_tv navigate with the goal in plain words: it looks at the screen, sees what is selected and presses ' +
    'up, down, left, right, select, back and home by itself until the goal is reached, waiting out ads and loading. ' +
    'Give it one clear goal per call; if it reports stuck, look_at_screen and try a different goal. Open the app first ' +
    'with open_app (it gets past "Who\'s watching?" by itself), then navigate. press is for a quick single button or a ' +
    'known list of keys. now_playing gives the exact app, title, show, season, episode, position and time left: prefer ' +
    'it to look_at_screen for what is playing (show: true puts it on screen as a card). play, pause, skip (seconds, ' +
    'negative goes back) and seek (a position in seconds) control playback; type_text types into an open search box; ' +
    'switch_profile changes the Apple TV user; wake and sleep turn it on and off. These bring the Apple TV on screen ' +
    'by themselves. While you work through steps, do not announce each action: say at most a few words about what ' +
    'you are thinking when it helps, then the result.';
  function fn(name, description, properties) {
    return { type: 'function', name: name, description: description, parameters: { type: 'object', properties: properties || {} } };
  }
  var TOOLS = [
    { type: 'web_search' },
    { type: 'x_search' },
    fn('look_at_screen', 'See what was on the TV screen when the user pressed the mic: the show, movie, game, app ' +
       'or menu, with on-screen text and what is happening (a few frames from the last several seconds).',
       { question: { type: 'string', description: 'What to look for or answer about the screen, if anything specific.' } }),
    fn('get_tv_info', 'The TV and its surroundings: current date and time, the TV\'s location, what is on screen, ' +
       'volume, mute, sound output, power, network, installed apps and inputs.'),
    fn('get_tv_details', 'Everything else the TV knows, one section at a time: model (model, firmware, serial, ' +
       'when it was made, panel maker and condition), system (hardware, memory, storage, network addresses), stats, ' +
       'cpu, storage, processes, panel (OLED panel hours, pixel refresher, compensation), activity (what was on, ' +
       'when), history, screen_time, picture (picture settings), audio, hdmi (each input and its signal), inputs, ' +
       'apps, remotes, remote_keys, services, lg_settings, privacy, game, screensaver, idle_power_off, quick_access, ' +
       'now_playing, home_info, news, network, glasshouse (what the Glasshouse service offers).',
       { section: { type: 'string', enum: ['model', 'system', 'stats', 'cpu', 'storage', 'processes', 'panel', 'activity',
         'history', 'screen_time', 'picture', 'audio', 'hdmi', 'inputs', 'apps', 'remotes', 'remote_keys', 'services',
         'lg_settings', 'privacy', 'game', 'screensaver', 'idle_power_off', 'quick_access', 'now_playing', 'home_info',
         'news', 'network', 'glasshouse'] } }),
    fn('get_weather', 'Current weather and the forecast, shown as a weather card on screen. Defaults to where the TV is.',
       { place: { type: 'string', description: 'A city or place, if not where the TV is.' },
         days: { type: 'integer', description: 'Days of forecast, 1 to 7 (default 5).' } }),
    fn('set_volume', 'Change the TV volume (0 to 100) or mute it.',
       { level: { type: 'integer', description: 'Set the volume to this level.' },
         change: { type: 'integer', description: 'Turn the volume up (positive) or down (negative) by this much.' },
         mute: { type: 'boolean', description: 'Mute (true) or unmute (false).' } }),
    fn('open_app', 'Open an app on the TV, such as YouTube. An app the TV doesn\'t have opens on the Apple TV instead, by itself.', { name: { type: 'string', description: 'The app\'s name.' } }),
    fn('switch_input', 'Switch the TV to an input: Apple TV (HDMI 1), PS5 (HDMI 4), HDMI 3 or Sonos (HDMI 2).',
       { name: { type: 'string', description: 'The input, e.g. "Apple TV" or "HDMI 4".' } }),
    fn('apple_tv', 'The Apple TV on HDMI 1, controlled and read directly: what is playing, its apps, playback, ' +
       'typing into its search boxes, its buttons, profiles and power.',
       { action: { type: 'string', enum: ['navigate', 'status', 'now_playing', 'open_app', 'apps', 'open_url', 'play', 'pause',
           'play_pause', 'stop', 'next', 'previous', 'skip', 'seek', 'press', 'type_text', 'append_text', 'clear_text',
           'read_text', 'swipe', 'volume', 'profiles', 'switch_profile', 'pick_profile', 'wake', 'sleep', 'captions'] },
         goal: { type: 'string', description: 'navigate: what to get done on screen, e.g. "play season 2 episode 3 of The Bear" or "get past the ad and start the show".' },
         max_steps: { type: 'integer', description: 'navigate: most steps to take (default 16).' },
         keys: { type: 'array', items: { type: 'string', enum: ['up', 'down', 'left', 'right', 'select', 'back', 'home', 'play_pause'] },
                 description: 'press: several keys in order, when the way is already known.' },
         name: { type: 'string', description: 'open_app: the app; switch_profile: the Apple TV user; pick_profile: the app profile (default: the usual one).' },
         url: { type: 'string', description: 'open_url: a link or app URL to open on the Apple TV.' },
         button: { type: 'string', enum: ['home', 'back', 'select', 'up', 'down', 'left', 'right', 'play_pause',
           'pageup', 'pagedown', 'siri', 'screensaver', 'control_center'] },
         times: { type: 'integer', description: 'press: how many times (2 for a double press).' },
         hold: { type: 'boolean', description: 'press: a long press.' },
         seconds: { type: 'number', description: 'skip: seconds to jump (negative goes back); seek: the position to go to.' },
         text: { type: 'string', description: 'type_text / append_text: what to type.' },
         direction: { type: 'string', enum: ['left', 'right', 'up', 'down'], description: 'swipe.' },
         level: { type: 'integer', description: 'volume: 0 to 100 (leave out to read it).' },
         on: { type: 'boolean', description: 'captions: on or off.' },
         show: { type: 'boolean', description: 'now_playing: also put it on screen as a card.' } }),
    fn('tv_power', 'Turn the TV off, or just its screen. Only when the user clearly asks.',
       { action: { type: 'string', enum: ['off', 'screen_off'] } }),
    fn('show_card', 'Show a card on the TV screen, above the voice orb: for lists, schedules, scores, recipes, ' +
       'comparisons, definitions, anything easier to read than to hear. Fill in only what fits.',
       { title: { type: 'string' }, subtitle: { type: 'string' }, body: { type: 'string', description: 'A short paragraph.' },
         rows: { type: 'array', description: 'Label/value pairs, e.g. stats or a table row each.',
                 items: { type: 'object', properties: { label: { type: 'string' }, value: { type: 'string' } } } },
         items: { type: 'array', description: 'A list of entries.',
                  items: { type: 'object', properties: { title: { type: 'string' }, subtitle: { type: 'string' }, value: { type: 'string' } } } },
         footer: { type: 'string' } })
  ];

  var IN_RATE = 16000, OUT_RATE = 24000;
  var VOICE_GAIN = 2.2;             // Grok's voice, louder than the picture's sound (which is ducked)
  var FRAME = 3200;                 // 100 ms of 16 kHz 16-bit audio
  var TAIL_SILENCE = 41600;         // 1.3 s appended when the mic stops, so the VAD ends the turn
  var DONE_CLOSE_MS = 5000;          // after an answer, or nothing heard
  var ERROR_CLOSE_MS = 7000;
  var WIDGET_CLOSE_MS = 15000;       // a card on screen stays long enough to read

  var $ = function (id) { return document.getElementById(id); };
  var heardEl = $('heard'), replyEl = $('reply'), statusEl = $('status');
  var body = document.body;
  var STATES = ['idle', 'connecting', 'listening', 'thinking', 'speaking', 'error'];

  // The caption shows only while there are words in it.
  function text(el, t) {
    el.textContent = t;
    body.classList.toggle('has-text', !!(heardEl.textContent || replyEl.textContent));
  }

  // ---- state --------------------------------------------------------------------------------

  var state = 'idle';
  var LABELS = { idle: '', connecting: 'Connecting', listening: 'Listening', thinking: 'Thinking',
                 speaking: '', error: '' };
  var idleTimer = null, thinkTimer = null;

  function setState(s, label) {
    state = s;
    STATES.forEach(function (x) { body.classList.toggle(x, x === s); });
    body.classList.add('shown');
    statusEl.classList.remove('thought');
    statusEl.textContent = label !== undefined && label !== null ? label : LABELS[s];
    clearTimeout(idleTimer);
    if (pinned) return;                // a card kept on screen: stays until Back
    if (s === 'idle') idleTimer = setTimeout(close, body.classList.contains('has-widget') ? WIDGET_CLOSE_MS : cfg.closeAfter * 1000);
    if (s === 'error') idleTimer = setTimeout(close, ERROR_CLOSE_MS);
  }

  // ---- WebSocket ----------------------------------------------------------------------------

  var ws = null, wsReady = null, responding = false;

  function connect() {
    if (ws && ws.readyState === 1 && wsReady) return wsReady;
    if (wsReady && ws && ws.readyState === 0) return wsReady;
    wsReady = Promise.all([getToken(), settingsReady]).then(function (r) { return r[0]; }).then(function (tok) {
      return new Promise(function (resolve, reject) {
        ws = new WebSocket(WS_URL, ['xai-client-secret.' + tok.value]);
        ws.onopen = function () {
          send({ type: 'session.update', session: {
            voice: cfg.voice,
            instructions: INSTRUCTIONS,
            // Natural pauses mid-sentence shouldn't end the turn: wait ~1.1 s of silence; a bit
            // more sensitive than the default (the TV's own mic is quieter than the remote's).
            turn_detection: { type: 'server_vad', threshold: 0.42, prefix_padding_ms: 400, silence_duration_ms: 1100 },
            tools: cfg.screen ? TOOLS : TOOLS.filter(function (t) { return t.name !== 'look_at_screen'; }),
            audio: {
              input: { format: { type: 'audio/pcm', rate: IN_RATE }, transcription: { model: 'grok-transcribe' } },
              output: { format: { type: 'audio/pcm', rate: OUT_RATE } }
            }
          } });
          resolve();
        };
        ws.onmessage = function (m) { onEvent(JSON.parse(m.data)); };
        ws.onerror = function () { reject(new Error('Could not reach Grok')); };
        ws.onclose = function () { ws = null; wsReady = null; responding = false; };
      });
    });
    wsReady.catch(function () { wsReady = null; });
    return wsReady;
  }

  // A token for each connection, fetched when the button is pressed.
  var token = null;
  function getToken() {
    if (token && token.expires_at * 1000 - Date.now() > 60000) {
      var t = token;
      token = null;                  // each token opens one connection
      return Promise.resolve(t);
    }
    return fetch(HELPER + '/token').then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error('token: ' + t); });
      return r.json();
    });
  }

  function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

  function onEvent(e) {
    switch (e.type) {
      case 'input_audio_buffer.speech_started':
        stopPlayback();
        text(heardEl, '');
        if (state !== 'listening') setState('listening');
        break;
      case 'conversation.item.input_audio_transcription.updated':
      case 'conversation.item.input_audio_transcription.completed':
        if (e.transcript) text(heardEl, e.transcript);
        if (e.transcript) record({ heard: e.transcript, new: true });
        break;
      case 'input_audio_buffer.speech_stopped':
        stopMic();
        setState('thinking');
        break;
      case 'response.created':
        responding = true;
        clearTimeout(thinkTimer);
        replyText = '';
        replyDone = false;
        segments = [];
        shownChars = -1;
        frozen = false;
        text(replyEl, '');
        break;
      case 'response.output_audio_transcript.delta':
        replyText += e.delta || '';            // shown in step with the voice, by syncReply()
        break;
      case 'response.output_audio_transcript.done':
        if (e.transcript) replyText = e.transcript;
        if (replyText) record({ reply: replyText });
        break;
      case 'response.output_audio.delta':
        if (e.delta) { play(e.delta); if (state !== 'speaking') setState('speaking'); }
        break;
      case 'response.function_call_arguments.done':
        runTool(e.name, e.call_id, e.arguments);
        break;
      case 'response.done':
        responding = false;
        replyDone = true;
        if (toolsPending || needAnswer) { if (!toolsPending) answerTools(); break; }   // the answer comes next
        whenPlayed(function () { if (state === 'speaking' || state === 'thinking') setState('idle'); });
        break;
      case 'error':
        var msg = (e.error && (e.error.message || e.error.code)) || e.message || 'Something went wrong';
        if (/cancel/i.test(msg)) break;           // cancelling a finished response: harmless
        console.log('grok error', JSON.stringify(e));
        setState('error');
        text(replyEl, msg);
        break;
    }
  }
  var replyText = '';

  /*
   * The reply's words arrive well ahead of its voice, so they are shown in step with the audio:
   * the share of the reply's audio that has played, as a share of its text (whole words). The
   * ratio of text to audio is exact once the reply is done, and close to it before.
   */
  var replyDone = false, segments = [], shownChars = -1, frozen = false;

  function syncReply() {
    if (!ctx || frozen) return;
    var total = 0, played = 0, now = ctx.currentTime;
    for (var i = 0; i < segments.length; i++) {
      total += segments[i].dur;
      played += Math.min(segments[i].dur, Math.max(0, now - segments[i].at));
    }
    var len = replyText.length, n;
    if (!total) n = replyDone && !segments.length && !sources.length ? len : 0;   // a reply with no voice
    else if (replyDone && played >= total - 0.05) n = len;
    else {
      // Characters per second of speech: measured once there's enough audio, a usual pace before.
      var rate = replyDone || total > 2.5 ? len / total : 15;
      n = Math.min(len, Math.floor(played * rate));
      while (n > 0 && n < len && !/\s/.test(replyText.charAt(n))) n++;          // to the end of the word
    }
    if (n < shownChars) return;                  // only ever grows: no words flickering back out
    if (n === shownChars) return;
    shownChars = n;
    text(replyEl, replyText.slice(0, n));
  }

  // ---- the screen ---------------------------------------------------------------------------

  // ---- tools --------------------------------------------------------------------------------
  /*
   * Function calls: look_at_screen and the TV's tools run in the helper on the TV, show_card here.
   * Grok is asked to go on once every call it made has its output and its own response is over.
   */
  var toolsPending = 0, needAnswer = false;

  // Grok driving the TV: the edge glow fades in with the first step that changes something, stays
  // through the steps after it (looking at the screen included), and fades out once Grok has been
  // done for a moment.
  var AGENT_LINGER_MS = 3500;
  var agentTimer = null;
  var READ_ONLY = { status: 1, now_playing: 1, apps: 1, profiles: 1, read_text: 1 };
  function isControl(name, args) {
    if (name === 'open_app' || name === 'switch_input') return true;
    if (name === 'apple_tv') return !READ_ONLY[args.action] && !(args.action === 'volume' && typeof args.level !== 'number');
    return false;
  }
  function agentStep(name, args) {
    var on = body.classList.contains('agent');
    if (!on && !isControl(name, args)) return;
    clearTimeout(agentTimer);
    body.classList.add('agent');
  }
  function agentIdleSoon() {
    if (!body.classList.contains('agent')) return;
    clearTimeout(agentTimer);
    agentTimer = setTimeout(function () {
      if (toolsPending || state === 'thinking') return agentIdleSoon();
      body.classList.remove('agent');
    }, AGENT_LINGER_MS);
  }

  function runTool(name, callId, argText) {
    var args = {};
    try { args = JSON.parse(argText || '{}') || {}; } catch (e) {}
    toolsPending++;
    needAnswer = true;
    agentStep(name, args);
    clearTimeout(thinkTimer);
    setState('thinking', name === 'look_at_screen' ? 'Looking' : name === 'get_weather' ? 'Checking the weather' :
             name === 'apple_tv' ? 'Apple TV' : 'Working');
    var done, navPoll = null;
    if (name === 'apple_tv' && args.action === 'navigate') {
      // Show what it's thinking as it goes (the helper's loop updates it each step).
      navPoll = setInterval(function () {
        fetch(HELPER + '/atv/nav').then(function (r) { return r.json(); }).then(function (n) {
          if (n && n.thought && state === 'thinking') { statusEl.classList.add('thought'); statusEl.textContent = n.thought; }
        }).catch(function () {});
      }, 700);
    }
    if (name === 'look_at_screen') {
      done = fetch(HELPER + '/screen/describe' + (args.question ? '?q=' + encodeURIComponent(args.question) : ''))
        .then(function (r) { return r.ok ? r.json() : r.text().then(function (t) { throw new Error(t); }); })
        .then(function (d) { return d.text || 'The screen could not be described.'; });
    } else if (name === 'show_card') {
      showWidget(cardHtml(args), { kind: 'card', data: args });
      done = Promise.resolve('Shown on screen.');
    } else {
      done = fetch(HELPER + '/tool', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                       body: JSON.stringify({ name: name, args: args }) })
        .then(function (r) { return r.json(); })
        .then(function (out) {
          if (name === 'get_weather' && !out.error) showWidget(weatherHtml(out), { kind: 'weather', data: out });
          if (name === 'apple_tv' && out.card) showWidget(nowPlayingHtml(out), { kind: 'card', data: nowPlayingCard(out) });
          return JSON.stringify(out);
        });
    }
    done.catch(function (err) { return 'Failed: ' + (err.message || err); }).then(function (out) {
      if (navPoll) { clearInterval(navPoll); statusEl.classList.remove('thought'); }
      send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: String(out) } });
      toolsPending--;
      if (!toolsPending && !responding) answerTools();
      if (!toolsPending) agentIdleSoon();
    });
  }

  function answerTools() {
    needAnswer = false;
    send({ type: 'response.create' });
  }

  // ---- widgets (A2UI-style: declarative cards the model fills in, drawn here) ------------------

  var widgetEl = $('widget');
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function showWidget(html, data) {
    widgetEl.innerHTML = html + '<div class="w-hint"></div>';
    body.classList.add('has-widget');
    setPinned(false);
    if (data) record({ card: data });
    var card = widgetEl.querySelector('.card');
    body.classList.toggle('card-scrolls', !!card && card.scrollHeight > card.clientHeight + 4);
    hint();
  }
  function hideWidget() { body.classList.remove('has-widget', 'card-scrolls'); setPinned(false); }

  // The remote, while a card is up: Up/Down scroll it, OK keeps it on screen, Back closes.
  var pinned = false;
  function setPinned(on) {
    pinned = on;
    body.classList.toggle('pinned', on);
    if (on) clearTimeout(idleTimer);
    else if (state === 'idle') setState('idle');
    hint();
  }
  function hint() {
    var h = widgetEl.querySelector('.w-hint');
    if (!h) return;
    var scrolls = body.classList.contains('card-scrolls');
    h.textContent = pinned ? 'Kept on screen' + (scrolls ? ' \u00b7 \u2191\u2193 scroll' : '') + ' \u00b7 Back to close'
                           : (scrolls ? '\u2191\u2193 scroll \u00b7 ' : '') + 'OK keep on screen \u00b7 Back close';
  }
  function scrollCard(dir) {
    var card = widgetEl.querySelector('.card');
    if (card) card.scrollBy({ top: dir * 190, behavior: 'smooth' });
    clearTimeout(idleTimer);                 // reading: don't close underneath
    if (!pinned && state === 'idle') idleTimer = setTimeout(close, WIDGET_CLOSE_MS);
  }

  // ---- history: each conversation kept on the TV (the Grok app shows them) ------------------
  var history = { id: Date.now(), turns: [] };
  function record(part) {
    var t = history.turns[history.turns.length - 1];
    if (part.new || !t) { t = {}; history.turns.push(t); }
    if (part.heard) t.heard = part.heard;
    if (part.reply) t.reply = (t.reply ? t.reply + ' ' : '') + part.reply;
    if (part.card) t.card = part.card;
    t.at = Date.now();
    fetch(HELPER + '/history', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: history.id, turns: history.turns }) }).catch(function () {});
  }

  // What's playing on the Apple TV: artwork, title, the show or artist, and how far in.
  function npSubtitle(n) {
    if (n.series) return n.series + (n.season ? ' \u00b7 Season ' + n.season : '') + (n.episode ? ', Episode ' + n.episode : '');
    return [n.artist, n.album].filter(Boolean).join(' \u00b7 ');
  }
  function nowPlayingHtml(n) {
    var pct = n.duration && n.position !== undefined ? Math.min(100, 100 * n.position / n.duration) : null;
    return '<div class="card nowplaying">' +
      (n.artworkId ? '<img class="np-art" src="' + HELPER + '/atv/artwork?t=' + Date.now() + '" onerror="this.remove()">' : '') +
      '<div class="np-text"><div class="np-app">' + esc((n.app || 'Apple TV') + (n.state && n.state !== 'playing' ? ' \u00b7 ' + n.state : '')) + '</div>' +
      '<div class="w-title">' + esc(n.title || 'Nothing playing') + '</div>' +
      (npSubtitle(n) ? '<div class="w-sub">' + esc(npSubtitle(n)) + '</div>' : '') +
      (pct !== null ? '<div class="np-bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
        '<div class="np-times"><span>' + esc(n.position_text || '') + '</span><span>' +
        esc(n.remaining_text ? '\u2212' + n.remaining_text : (n.duration_text || '')) + '</span></div>' : '') +
      '</div></div>';
  }
  function nowPlayingCard(n) {       // for the conversation history (drawn as a plain card)
    var rows = [{ label: 'App', value: n.app }];
    if (n.duration_text) rows.push({ label: 'Length', value: n.duration_text });
    if (n.remaining_text) rows.push({ label: 'Time left', value: n.remaining_text });
    return { title: n.title, subtitle: npSubtitle(n), rows: rows.filter(function (r) { return r.value; }) };
  }

  function cardHtml(c) {
    var h = '';
    if (c.title) h += '<div class="w-title">' + esc(c.title) + '</div>';
    if (c.subtitle) h += '<div class="w-sub">' + esc(c.subtitle) + '</div>';
    if (c.body) h += '<div class="w-body">' + esc(c.body) + '</div>';
    if (c.rows && c.rows.length) {
      h += '<div class="w-rows">' + c.rows.slice(0, 8).map(function (r) {
        return '<div class="w-row"><span>' + esc(r.label) + '</span><b>' + esc(r.value) + '</b></div>';
      }).join('') + '</div>';
    }
    if (c.items && c.items.length) {
      h += '<div class="w-items">' + c.items.slice(0, 7).map(function (it) {
        return '<div class="w-item"><div><div class="w-it">' + esc(it.title) + '</div>' +
          (it.subtitle ? '<div class="w-is">' + esc(it.subtitle) + '</div>' : '') + '</div>' +
          (it.value ? '<b>' + esc(it.value) + '</b>' : '') + '</div>';
      }).join('') + '</div>';
    }
    if (c.footer) h += '<div class="w-foot">' + esc(c.footer) + '</div>';
    return '<div class="card">' + h + '</div>';
  }

  // Weather icons, drawn as SVG (no emoji font needed).
  var SUN = '<circle cx="32" cy="32" r="11" fill="#FFC94A"/><g stroke="#FFC94A" stroke-width="4" stroke-linecap="round">' +
    [0, 45, 90, 135, 180, 225, 270, 315].map(function (a) {
      var r = a * Math.PI / 180;
      return '<line x1="' + (32 + Math.cos(r) * 18).toFixed(1) + '" y1="' + (32 + Math.sin(r) * 18).toFixed(1) +
             '" x2="' + (32 + Math.cos(r) * 25).toFixed(1) + '" y2="' + (32 + Math.sin(r) * 25).toFixed(1) + '"/>';
    }).join('') + '</g>';
  var MOON = '<path d="M40 14a20 20 0 1 0 12 30a16 16 0 1 1-12-30z" fill="#E6E1FF"/>';
  var CLOUD = '<path d="M20 50h26a11 11 0 0 0 0-22a15 15 0 0 0-28 4a9 9 0 0 0 2 18z" fill="#DDE3EE"/>';
  function weatherIcon(code, day) {
    var sky = day === false ? MOON : SUN, extra = '';
    if (code === 0 || code === 1) return '<svg viewBox="0 0 64 64">' + sky + '</svg>';
    if (code === 2) return '<svg viewBox="0 0 64 64"><g transform="translate(-8,-8) scale(.8)">' + sky + '</g>' + CLOUD + '</svg>';
    if (code >= 51 && code <= 67 || code >= 80 && code <= 82)
      extra = '<g stroke="#6EC6FF" stroke-width="4" stroke-linecap="round"><line x1="24" y1="54" x2="21" y2="61"/><line x1="34" y1="54" x2="31" y2="61"/><line x1="44" y1="54" x2="41" y2="61"/></g>';
    else if (code >= 71 && code <= 77 || code === 85 || code === 86)
      extra = '<g fill="#FFFFFF"><circle cx="23" cy="58" r="3"/><circle cx="33" cy="60" r="3"/><circle cx="43" cy="58" r="3"/></g>';
    else if (code >= 95) extra = '<path d="M34 50l-7 9h6l-3 7l9-11h-6l3-5z" fill="#FFD54A"/>';
    else if (code === 45 || code === 48) extra = '<g stroke="#C9D1DC" stroke-width="3" stroke-linecap="round"><line x1="14" y1="56" x2="50" y2="56"/><line x1="18" y1="61" x2="46" y2="61"/></g>';
    return '<svg viewBox="0 0 64 64"><g transform="translate(0,-6)">' + CLOUD + '</g>' + extra + '</svg>';
  }
  function dayName(iso, i) {
    if (i === 0) return 'Today';
    return new Date(iso + 'T12:00:00').toLocaleDateString('en-CA', { weekday: 'short' });
  }
  function weatherHtml(w) {
    var n = w.now || {};
    var days = (w.days || []).slice(0, 5).map(function (d, i) {
      return '<div class="wx-day"><div class="wx-dn">' + esc(dayName(d.date, i)) + '</div>' + weatherIcon(d.code, true) +
        '<div class="wx-hl"><b>' + esc(d.high) + '°</b> ' + esc(d.low) + '°</div></div>';
    }).join('');
    return '<div class="card weather">' +
      '<div class="wx-top">' + weatherIcon(n.code, n.is_day) +
        '<div class="wx-now"><div class="wx-temp">' + esc(n.temperature) + '°</div>' +
        '<div class="wx-cond">' + esc(n.condition) + '</div></div>' +
        '<div class="wx-meta"><div class="wx-place">' + esc(w.place) + '</div>' +
        '<div>Feels like ' + esc(n.feels_like) + '° · Wind ' + esc(n.wind) + ' km/h</div>' +
        '<div>Humidity ' + esc(n.humidity) + '%</div></div></div>' +
      '<div class="wx-days">' + days + '</div></div>';
  }

  // ---- microphone ---------------------------------------------------------------------------

  var micAbort = null, micLevel = 0;

  function listen() {
    clearTimeout(thinkTimer);
    stopPlayback();
    if (responding) { send({ type: 'response.cancel' }); responding = false; }
    stopMic();
    text(heardEl, '');
    text(replyEl, '');
    hideWidget();
    setState('listening');           // the mic is already recording (the helper started at the press)
    fetch(HELPER + '/duck?on=1', { method: 'POST' }).catch(function () {});   // what's playing, turned down
    var ac = micAbort = new AbortController();
    var micReq = fetch(HELPER + '/mic', { signal: ac.signal });   // in parallel with connecting
    connect().then(function () {
      if (micAbort !== ac) return;
      setState('listening');
      return micReq.then(function (r) { return pump(r, ac); });
    }).catch(function (err) {
      if (ac.signal.aborted) return;
      setState('error');
      text(replyEl, err.message || String(err));
    });
  }

  function pump(res, ac) {
    var reader = res.body.getReader();
    var pending = new Uint8Array(0), total = 0;
    function step() {
      return reader.read().then(function (r) {
        if (r.done || ac.signal.aborted) return finish();
        total += r.value.length;
        var joined = new Uint8Array(pending.length + r.value.length);
        joined.set(pending); joined.set(r.value, pending.length);
        var off = 0;
        while (joined.length - off >= FRAME) {
          var frame = joined.subarray(off, off + FRAME);
          micLevel = Math.max(micLevel * 0.6, rms16(frame));
          send({ type: 'input_audio_buffer.append', audio: b64(frame) });
          off += FRAME;
        }
        pending = joined.slice(off);
        return step();
      });
    }
    function finish() {
      if (micAbort === ac) micAbort = null;
      if (ac.signal.aborted && state !== 'listening') return;
      if (!total) {
        setState('error');
        text(replyEl, 'The remote\u2019s microphone didn\u2019t open. Press \uD83C\uDFA4 and speak right away.');
        return;
      }
      // Let the VAD hear the end of the turn.
      var silence = new Uint8Array(FRAME);
      for (var i = 0; i < TAIL_SILENCE / FRAME; i++) send({ type: 'input_audio_buffer.append', audio: b64(silence) });
      if (state === 'listening') {
        setState('thinking');
        thinkTimer = setTimeout(function () { if (state === 'thinking') setState('idle'); }, 8000);
      }
    }
    return step().catch(function () { finish(); });
  }

  function stopMic() {
    if (micAbort) {
      var ac = micAbort;
      micAbort = null;
      ac.abort();                    // dropping the request ends that capture, and only that one
    }
  }

  function rms16(bytes) {
    var v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), sum = 0, n = bytes.byteLength >> 1;
    for (var i = 0; i < n; i++) { var s = v.getInt16(i * 2, true) / 32768; sum += s * s; }
    return Math.min(1, Math.sqrt(sum / n) * 4);
  }

  function b64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // ---- playback -----------------------------------------------------------------------------

  var ctx = null, analyser = null, gain = null, nextTime = 0, sources = [], outLevelBuf = null;

  // Grok's loudness: the setting, and about half over an HDMI input, whose sound reaches the
  // soundbar much quieter than the TV's own apps do.
  var HDMI_FACTOR = 0.45;
  function setGain() {
    if (!gain) return;
    var hdmi = /^com\.webos\.app\.hdmi/.test(cfg.front || '');
    gain.gain.value = VOICE_GAIN * (cfg.voiceLevel || 1) * (hdmi ? HDMI_FACTOR : 1);
  }

  function audio() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: OUT_RATE });
      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      // Louder than the TV's own level, with a limiter so the peaks don't clip.
      gain = ctx.createGain();
      setGain();
      var limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6; limiter.knee.value = 4; limiter.ratio.value = 12;
      limiter.attack.value = 0.003; limiter.release.value = 0.15;
      analyser.connect(gain);
      gain.connect(limiter);
      limiter.connect(ctx.destination);
      outLevelBuf = new Float32Array(analyser.fftSize);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function play(b64data) {
    var c = audio();
    var bin = atob(b64data), n = bin.length >> 1;
    var buf = c.createBuffer(1, n, OUT_RATE), ch = buf.getChannelData(0);
    for (var i = 0; i < n; i++) {
      var s = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
      ch[i] = (s >= 0x8000 ? s - 0x10000 : s) / 32768;
    }
    var src = c.createBufferSource();
    src.buffer = buf;
    src.connect(analyser);
    var at = Math.max(nextTime, c.currentTime + 0.06);
    src.start(at);
    nextTime = at + buf.duration;
    segments.push({ at: at, dur: buf.duration });
    sources.push(src);
    src.onended = function () { sources.splice(sources.indexOf(src), 1); };
  }

  function stopPlayback() {
    // Interrupted: the words stop where the voice did.
    if (sources.length) { syncReply(); frozen = true; }
    sources.slice().forEach(function (s) { try { s.stop(); } catch (e) {} });
    sources = [];
    nextTime = 0;
  }

  function whenPlayed(cb) {
    var wait = ctx ? Math.max(0, (nextTime - ctx.currentTime) * 1000) : 0;
    setTimeout(cb, wait + 150);
  }

  function outLevel() {
    if (!analyser || !sources.length) return 0;
    analyser.getFloatTimeDomainData(outLevelBuf);
    var sum = 0;
    for (var i = 0; i < outLevelBuf.length; i++) sum += outLevelBuf[i] * outLevelBuf[i];
    return Math.min(1, Math.sqrt(sum / outLevelBuf.length) * 5);
  }

  // ---- the orb ------------------------------------------------------------------------------

  var canvas = $('orb'), g = canvas.getContext('2d');
  // Orb: a 420x252 box at the bottom centre. Glow: a 1920x220 band along the bottom edge. Both
  // drawn at half size (soft anyway, and light on the GPU).
  var W = 210, H = 126, CX = 105, CY = 74, R = 27;
  function sizeCanvas() {
    if (cfg.style === 'glow') { W = 960; H = 160; } else { W = 210; H = 126; CX = 105; CY = 74; R = 27; }
    canvas.width = W; canvas.height = H;
  }
  sizeCanvas();

  function applySettings() {
    ['orb', 'glow', 'lite', 'liteglow'].forEach(function (x) { body.classList.toggle('style-' + x, cfg.style === x); });
    // The settings' orb and glow are drawn as lite layers (same layout classes kept).
    var useLite = lite();
    body.classList.toggle('lite-orb', useLite && (cfg.style === 'orb' || cfg.style === 'lite'));
    body.classList.toggle('lite-glow', useLite && (cfg.style === 'glow' || cfg.style === 'liteglow'));
    var motion = (bench && bench.motion) || cfg.motion || 'static';
    $('lorb').classList.toggle('pulse', motion === 'pulse'); $('lglow').classList.toggle('pulse', motion === 'pulse');
    ['small', 'medium', 'large'].forEach(function (x) { body.classList.toggle('text-' + x, cfg.textSize === x); });
    sizeCanvas();
  }
  var settingsReady = Promise.resolve();
  function loadSettings() {
    settingsReady = fetch(HELPER + '/settings').then(function (r) { return r.json(); }).then(function (st) {
      ['voice', 'style', 'textSize', 'closeAfter', 'screen', 'voiceLevel', 'front'].forEach(function (k) {
        if (st[k] !== undefined && !(bench && k === 'style')) cfg[k] = st[k];     // a benchmark keeps its own style
      });
      setGain();
      applySettings();
    }).catch(function () {});
    return settingsReady;
  }
  applySettings();

  // The edge glow: low, wide blooms drifting along the bottom edge, swelling a little with the
  // voices. Flattened ellipses that fade out well inside the strip (whose top is faded out by a CSS
  // mask too), so there's never an edge.
  function drawGlow(t) {
    g.clearRect(0, 0, W, H);
    g.globalCompositeOperation = 'lighter';
    var blooms = 3, flat = 0.32;
    for (var k = 0; k < blooms; k++) {
      var x = W * ((k + 0.5) / blooms) + Math.sin(t * (0.3 + k * 0.06) + k * 1.9) * W * 0.07;
      // Tallest (loud, at the peak of its sway) ~0.65 of the strip: it always fades out inside it.
      var rx = W * 0.3 * (1 + level * 0.6) * (0.85 + 0.2 * Math.sin(t * 0.8 + k * 1.3));
      var c = colors[k % 2 === 0 ? 0 : 1];
      g.save();
      g.translate(x, H);
      g.scale(1, flat);
      var gr = g.createRadialGradient(0, 0, 0, 0, 0, rx);
      gr.addColorStop(0, rgba(c, 0.32 + level * 0.25));
      gr.addColorStop(0.3, rgba(colors[1], 0.2 + level * 0.14));
      gr.addColorStop(0.65, rgba(colors[1], 0.06));
      gr.addColorStop(1, rgba(colors[2], 0));
      g.fillStyle = gr;
      g.beginPath(); g.arc(0, 0, rx, Math.PI, 2 * Math.PI); g.fill();
      g.restore();
    }
    g.globalCompositeOperation = 'source-over';
  }


  var PALETTES = {
    idle:       [[150, 156, 170], [90, 96, 112], [40, 44, 56]],
    connecting: [[150, 156, 170], [90, 96, 112], [40, 44, 56]],
    listening:  [[120, 215, 255], [58, 123, 255], [20, 40, 120]],
    thinking:   [[200, 184, 255], [110, 120, 255], [50, 30, 120]],
    speaking:   [[255, 196, 120], [255, 95, 158], [120, 40, 120]],
    error:      [[255, 120, 120], [200, 50, 60], [80, 20, 30]]
  };
  var colors = PALETTES.idle.map(function (c) { return c.slice(); });
  var level = 0, t0 = performance.now();

  var looping = false;
  // Measured (tv/bench.js): any per-frame motion costs the TV ~40-90% of a core; a still layer ~2%.
  // So the orb and the glow are pre-drawn, still layers; the canvas is only for benchmarks.
  function lite() { return !(bench && (bench.style === 'orb' || bench.style === 'glow')); }
  function drawing() { return body.classList.contains('shown') && !document.hidden && !lite(); }
  function startLoop() { if (!looping && drawing()) { looping = true; requestAnimationFrame(frame); } }
  // Light on the TV: about 20 frames a second while something is happening, 5 while idle.
  var drawn = 0;
  function nextFrame() {
    drawn++;
    var ms = bench && bench.fps ? (bench.fps >= 60 ? 0 : 1000 / bench.fps) : (state === 'idle' ? 200 : 50);
    if (!ms) requestAnimationFrame(frame); else setTimeout(function () { requestAnimationFrame(frame); }, ms);
  }
  function frame(now) {
    if (!drawing()) { looping = false; return; }     // hidden: draw nothing, use nothing
    var t = (now - t0) / 1000;
    var target = PALETTES[state] || PALETTES.idle;
    for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) colors[i][j] += (target[i][j] - colors[i][j]) * 0.06;

    var want = bench && bench.state && bench.state !== 'idle' ? 0.35 + 0.3 * Math.sin(t * 7) * Math.sin(t * 2.3) :
               state === 'listening' ? micLevel : state === 'speaking' ? outLevel() :
               state === 'thinking' ? 0.18 + 0.12 * Math.sin(t * 4) : 0.06 + 0.03 * Math.sin(t * 1.2);
    micLevel *= 0.92;
    level += (want - level) * 0.18;

    if (cfg.style === 'glow') { drawGlow(t); syncReply(); nextFrame(); return; }

    g.clearRect(0, 0, W, H);
    // One soft, breathing blob: little to draw.
    var spin = state === 'thinking' ? t * 1.6 : t * 0.35;
    var r0 = R * (0.95 + level * 0.6), amp = 0.05 + level * 0.2;
    g.beginPath();
    for (var a = 0; a <= 32; a++) {
      var th = (a / 32) * Math.PI * 2;
      var n = Math.sin(3 * th + spin) * 0.6 + Math.sin(2 * th - t * 0.8) * 0.4;
      var rr = r0 * (1 + amp * n);
      var x = CX + Math.cos(th) * rr, y = CY + Math.sin(th) * rr;
      if (a === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.closePath();
    var fill = g.createRadialGradient(CX - r0 * 0.25, CY - r0 * 0.3, r0 * 0.05, CX, CY, r0 * 1.15);
    fill.addColorStop(0, rgba([255, 255, 255], 0.55 + level * 0.35));
    fill.addColorStop(0.35, rgba(colors[0], 0.6));
    fill.addColorStop(0.75, rgba(colors[1], 0.35));
    fill.addColorStop(1, rgba(colors[2], 0));
    g.fillStyle = fill;
    g.fill();

    syncReply();
    nextFrame();
  }

  function rgba(c, a) { return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + Math.max(0, a).toFixed(3) + ')'; }

  // ---- lifecycle ----------------------------------------------------------------------------

  function close() {
    if (body.classList.contains('agent')) {       // let the glow fade out first
      clearTimeout(agentTimer);
      body.classList.remove('agent');
      return setTimeout(closeNow, 1000);
    }
    closeNow();
  }
  function closeNow() {
    stopMic();
    stopPlayback();
    if (ws) try { ws.close(); } catch (e) {}
    ws = null; wsReady = null; responding = false;
    // Hide, don't close: the page stays loaded (kept alive), so the next press shows it at once.
    // Hidden, it takes no keys; nothing is connected to xAI until the next press.
    var sysObj = window.webOSSystem || window.PalmSystem;
    if (sysObj && typeof sysObj.hide === 'function') {
      try {
        if (typeof sysObj.keepAlive === 'function') sysObj.keepAlive(true);
        hideWidget(); text(heardEl, ''); text(replyEl, '');
        body.classList.remove('shown');
        fetch(HELPER + '/hidden', { method: 'POST', keepalive: true }).catch(function () {});
        sysObj.hide();
        return;
      } catch (e) {}
    }
    // The helper loads it again, hidden, a moment after it closes: the next press shows it at once.
    fetch(HELPER + '/preload', { method: 'POST', keepalive: true }).catch(function () {});
    window.close();                  // an overlay closes itself; Back is not passed on
  }

  /*
   * Preloaded (launched hidden by the helper), it only gets ready: a token and the connection to
   * Grok. A press reveals it (a relaunch, and the page becoming visible), which makes it listen.
   * Both can come for one press, so one listen() per press.
   */
  var lastListen = 0;
  function wake() {
    var now = Date.now();
    if (now - lastListen < 800) return;
    lastListen = now;
    loadSettings();
    listen();
  }
  // Benchmark (tv/bench.js): shown in a given look, without the mic or xAI, until { bench: 'off' }.
  var bench = null, benchTimer = null;
  function runBench(b) {
    clearInterval(benchTimer);
    if (b === 'off') {      // never leaves the window up
      var was = bench; bench = null; body.classList.remove('agent');
      if (was) loadSettings();
      if (was || !document.hidden) closeNow();
      return;
    }
    bench = b;
    cfg.style = b.style || 'orb'; applySettings();
    setState(b.state || 'idle'); clearTimeout(idleTimer);
    body.classList.toggle('agent', !!b.agent);
    drawn = 0;
    var since = Date.now();
    benchTimer = setInterval(function () {
      fetch(HELPER + '/bench/fps?fps=' + (drawn * 1000 / (Date.now() - since)).toFixed(1) + '&mode=' + encodeURIComponent(b.name || '')).catch(function () {});
    }, 2000);
    startLoop();
  }
  // The helper asks to dismiss (Home was pressed) by relaunching with { dismiss: true }.
  function launchParams() { try { return JSON.parse((window.webOSSystem || window.PalmSystem).launchParams || '{}') || {}; } catch (e) { return {}; } }
  document.addEventListener('webOSRelaunch', function (e) {
    var p = (e && e.detail) || launchParams();
    if (p && p.bench) return runBench(p.bench);
    if (p && p.dismiss) { if (!document.hidden) close(); return; }
    wake();
  }, true);      // the mic button, while loaded
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    // The launch's own event (a benchmark, or a dismiss) may come just after: let it decide first.
    setTimeout(function () {
      var p = launchParams();
      if (!document.hidden && !p.dismiss && !p.bench && !bench) wake();
    }, 120);
  });
  window.addEventListener('keydown', function (e) {
    var k = e.keyCode, card = body.classList.contains('has-widget');
    if (card && (k === 38 || k === 40)) { e.preventDefault(); scrollCard(k === 38 ? -1 : 1); }      // Up/Down
    else if (k === 13) { e.preventDefault(); if (card) setPinned(!pinned); else listen(); }            // OK
    else if (e.keyCode === 461 || e.keyCode === 27 || e.keyCode === 8) { e.preventDefault(); close(); } // Back
  });

  // Lite: no frames drawn; the layer's size follows the voice ten times a second (compositor only).
  var liteLevel = 0;
  setInterval(function () {
    if (!lite() || document.hidden || !body.classList.contains('shown')) return;
    var motion = (bench && bench.motion) || cfg.motion || 'static';
    if (motion !== 'reactive') return;
    var t = Date.now() / 1000;
    var want = bench && bench.state && bench.state !== 'idle' ? 0.35 + 0.3 * Math.sin(t * 7) * Math.sin(t * 2.3) :
               state === 'listening' ? micLevel : state === 'speaking' ? outLevel() :
               state === 'thinking' ? 0.18 + 0.12 * Math.sin(t * 4) : 0.04;
    micLevel *= 0.8;
    liteLevel += (want - liteLevel) * 0.5;
    drawn++;
    if (body.classList.contains('lite-orb')) $('lorb').style.transform = 'scale(' + (0.92 + liteLevel * 0.45).toFixed(3) + ')';
    else $('lglow').style.transform = 'scaleY(' + (0.7 + liteLevel * 0.8).toFixed(3) + ')';
  }, 100);
  startLoop();
  setInterval(startLoop, 500);       // cheap: restarts the loop once the overlay is shown again
  document.addEventListener('visibilitychange', startLoop);
  loadSettings();
  try { (window.webOSSystem || window.PalmSystem).keepAlive(true); } catch (e) {}
  if (launchParams().bench) runBench(launchParams().bench);
  else if (document.hidden) {
    // Preloaded: nothing to do until shown. Nothing talks to xAI until the button is pressed
    // (no connection held open, no tokens fetched ahead), so no API credits go on waiting.
  } else {
    wake();
  }
})();
