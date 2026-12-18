/*
 * Grok Settings (com.local.grok.settings): the voice, the overlay's style, ducking, the account (the
 * xAI API key), driven by the remote. Settings live in the grokvoice helper on the TV
 * (127.0.0.1:8791/settings) and the Grok overlay reads them each time it opens.
 * Up/down moves, left/right changes a value (saved at once), OK acts or previews a voice, Back leaves.
 */
(function () {
  'use strict';

  var HELPER = 'http://127.0.0.1:8791';
  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('list'), toastEl = $('toast'), player = $('player');

  var st = {};            // the settings, as the helper has them
  var convs = [];         // past conversations, newest first
  var voices = [];        // [{ id, name, gender }]
  var rows = [], focus = 0, signOutArmed = 0;
  var sheet = null;       // 'phone' | 'key' | null
  var pollTimer = null;

  var DUCK = [[100, 'Off'], [40, 'A little'], [20, 'Medium'], [8, 'A lot'], [0, 'Mute it']];
  var STYLE = [['orb', 'Orb'], ['glow', 'Edge glow']];
  var SIZE = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']];
  var CLOSE = [[3, '3 seconds'], [5, '5 seconds'], [10, '10 seconds'], [20, '20 seconds']];
  var SCREEN = [[true, 'On'], [false, 'Off']];
  var LEVEL = [[0.6, 'Quieter'], [1, 'Normal'], [1.5, 'Louder']];

  function api(path, opts) {
    return fetch(HELPER + path, opts).then(function (r) { return r.json(); });
  }
  function post(path, body) {
    return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  var toastTimer;
  function toast(t) {
    toastEl.textContent = t;
    toastEl.classList.add('shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('shown'); }, 2200);
  }

  // ---- the list ---------------------------------------------------------------------------

  function build() {
    var acct = st.account || {};
    var v = voices.filter(function (x) { return x.id === st.voice; })[0];
    if (page === 'convs') return buildConvs();
    rows = [{ id: 'convs', label: 'Conversations',
              hint: convs.length ? 'Last: ' + when(convs[0].at) : 'Press the mic button and ask Grok anything',
              value: convs.length ? String(convs.length) : '', action: true }];
    rows = rows.concat(settingsRows(acct, v));
    render();
  }

  // Past conversations: a page of their own, so the settings are right below the one row above.
  function buildConvs() {
    rows = [{ section: 'Conversations' }];
    if (!convs.length) rows.push({ id: 'noconv', label: 'No conversations yet', hint: 'Press the mic button and ask Grok anything', info: true });
    convs.slice(0, 12).forEach(function (c, i) {
      var first = (c.turns[0] && (c.turns[0].heard || c.turns[0].reply)) || 'Conversation';
      var cards = c.turns.filter(function (t) { return t.card; }).length;
      rows.push({ id: 'conv', conv: i, label: first.length > 60 ? first.slice(0, 58) + '\u2026' : first,
                  hint: when(c.at) + ' \u00b7 ' + c.turns.length + (c.turns.length === 1 ? ' question' : ' questions') +
                        (cards ? ' \u00b7 ' + cards + (cards === 1 ? ' card' : ' cards') : ''),
                  value: 'Open', action: true });
    });
    render();
  }

  function settingsRows(acct, v) {
    var rows = [
      { section: 'Account' },
      { id: 'account', label: acct.set ? 'Signed in' : 'Not signed in',
        hint: acct.set ? 'xAI API key \u201c' + (acct.name || 'key') + '\u201d' : 'Grok needs an xAI API key',
        value: acct.set ? acct.ends : '', info: true },
      { id: 'phone', label: acct.set ? 'Use a different key' : 'Sign in with your phone', hint: 'Paste a key on a phone on this Wi-Fi', value: 'Open', action: true },
      { id: 'typekey', label: 'Enter a key on the TV', hint: 'With the on-screen keyboard', value: 'Type', action: true }
    ];
    if (acct.set) rows.push({ id: 'signout', label: 'Sign out', hint: 'Remove the key from this TV',
                              value: signOutArmed ? 'Press OK again' : '', action: true, danger: true });
    rows = rows.concat([
      { section: 'Voice' },
      { id: 'voice', label: 'Voice', hint: 'OK to hear it', choice: true,
        value: v ? v.name + ' \u00b7 ' + (v.gender || '') : st.voice },
      { id: 'voiceLevel', label: 'Grok\u2019s volume', hint: 'Matched to HDMI inputs and apps automatically', choice: true, value: label(LEVEL, st.voiceLevel) },
      { section: 'Overlay' },
      { id: 'style', label: 'Style', hint: 'An orb, or a glow along the bottom edge', choice: true, value: label(STYLE, st.style) },
      { id: 'textSize', label: 'Text size', choice: true, value: label(SIZE, st.textSize) },
      { id: 'closeAfter', label: 'Stay after answering', choice: true, value: label(CLOSE, st.closeAfter) },
      { section: 'While Grok talks' },
      { id: 'duck', label: 'Turn the show down', hint: 'What\u2019s playing, while Grok listens and talks', choice: true, value: label(DUCK, st.duck) },
      { id: 'screen', label: 'Let Grok see the screen', hint: 'Only sent to xAI when Grok looks', choice: true, value: label(SCREEN, st.screen) }
    ]);
    // The Apple TV: how Grok and the Home button reach it.
    rows.push({ section: 'Apple TV' });
    if (!atv || !atv.paired) rows.push({ id: 'atvinfo', label: 'Not paired', hint: 'Pair below: the code shows on the Apple TV and is read off the screen', info: true });
    else {
      var np = atv.nowPlaying || {};
      rows.push({ id: 'atvinfo', label: atv.name || 'Apple TV',
                  hint: (atv.remote ? 'Connected' : 'Reconnecting') + ' \u00b7 ' + ({ awake: 'awake', asleep: 'asleep', screensaver: 'screensaver', idle: 'idle' }[atv.power] || 'status unknown') +
                        ' \u00b7 what\u2019s playing: ' + (atv.nowPlayingConnected ? 'connected' : 'reconnecting'), info: true });
      if (np.title) rows.push({ id: 'atvnp', label: np.title, hint: [np.app, np.series || np.artist, np.state].filter(Boolean).join(' \u00b7 '), info: true });
    }
    rows.push({ id: 'atvpair', label: atv && atv.paired ? 'Pair again' : 'Pair the Apple TV', hint: 'If Grok or Home stop reaching it',
                value: atvPairing ? 'Pairing\u2026' : 'Start', action: true });
    return rows;
  }

  var page = 'main', mainFocus = 0;
  function showPage(p) {
    if (p === 'convs') { mainFocus = focus; focus = 0; } else focus = mainFocus;
    page = p; scrollY = 0; build();
  }

  function label(opts, val) {
    for (var i = 0; i < opts.length; i++) if (opts[i][0] === val) return opts[i][1];
    return String(val);
  }

  function focusable(i) { return rows[i] && !rows[i].section && !rows[i].info; }

  // Builds the list (when its contents change); moving the highlight is setFocus(), not a rebuild.
  var scrollY = 0;
  function render() {
    if (!focusable(focus)) focus = next(focus, 1);
    var h = '<div id="listInner">';
    rows.forEach(function (r, i) {
      if (r.section) { h += '<div class="section">' + r.section + '</div>'; return; }
      var cls = 'row' + (r.action ? ' action' : '') + (r.danger ? ' danger' : '') + (i === focus ? ' focused' : '');
      h += '<div class="' + cls + '" data-i="' + i + '"><div><div class="label">' + esc(r.label) + '</div>' +
        (r.hint ? '<div class="hint">' + esc(r.hint) + '</div>' : '') + '</div><div class="value">' +
        (r.choice ? '<span class="chev">\u2039</span>' : '') + esc(r.value || '') +
        (r.choice ? '<span class="chev">\u203a</span>' : '') + '</div></div>';
    });
    listEl.innerHTML = h + '</div>';
    scrollTo(false);
    document.body.classList.toggle('style-glow', st.style === 'glow');
    $('preview').className = st.style === 'glow' ? 'style-glow' : '';
    $('pvLabel').textContent = (st.style === 'glow' ? 'Edge glow' : 'Orb') + ' \u00b7 ' + label(SIZE, st.textSize).toLowerCase() + ' text';
  }

  function setFocus(i) {
    var old = listEl.querySelector('.focused');
    if (old) old.classList.remove('focused');
    focus = i;
    var el = listEl.querySelector('[data-i="' + i + '"]');
    if (el) el.classList.add('focused');
    scrollTo(true);
  }

  // Scrolls only when the highlighted row would leave the screen, and only as far as needed.
  function scrollTo(animate) {
    var el = listEl.querySelector('.focused'), inner = $('listInner');
    if (!el || !inner) return;
    var view = listEl.clientHeight, margin = 120;
    var top = el.offsetTop, bottom = top + el.offsetHeight;
    // A section title just above the first row of a section comes into view with it.
    var prev = el.previousElementSibling;
    if (prev && prev.classList.contains('section')) top = prev.offsetTop;
    if (top - margin < scrollY) scrollY = top - margin;
    if (bottom + margin > scrollY + view) scrollY = bottom + margin - view;
    scrollY = Math.max(0, Math.min(scrollY, inner.scrollHeight - view));
    inner.style.transition = animate ? '' : 'none';
    inner.style.transform = 'translateY(' + (-scrollY) + 'px)';
    if (!animate) { void inner.offsetHeight; inner.style.transition = ''; }
  }

  function next(i, dir) {
    var j = i;
    for (var k = 0; k < rows.length; k++) {
      j = (j + dir + rows.length) % rows.length;
      if (focusable(j)) return j;
    }
    return i;
  }

  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---- changing things --------------------------------------------------------------------

  function cycle(opts, cur, dir) {
    var i = 0;
    for (var k = 0; k < opts.length; k++) if (opts[k][0] === cur) i = k;
    return opts[(i + dir + opts.length) % opts.length][0];
  }

  function save(patch, msg) {
    for (var k in patch) st[k] = patch[k];
    build();
    post('/settings', patch).then(function (r) {
      if (r && r.error) toast('Not saved: ' + r.error); else toast(msg || 'Saved');
    }).catch(function () { toast('Couldn\u2019t reach Grok\u2019s service'); });
  }

  function change(dir) {
    var r = rows[focus];
    if (!r || !r.choice) return;
    if (r.id === 'voice') {
      if (!voices.length) return;
      var i = 0;
      voices.forEach(function (v, k) { if (v.id === st.voice) i = k; });
      save({ voice: voices[(i + dir + voices.length) % voices.length].id }, null);
    }
    else if (r.id === 'style') save({ style: cycle(STYLE, st.style, dir) });
    else if (r.id === 'textSize') save({ textSize: cycle(SIZE, st.textSize, dir) });
    else if (r.id === 'closeAfter') save({ closeAfter: cycle(CLOSE, st.closeAfter, dir) });
    else if (r.id === 'duck') save({ duck: cycle(DUCK, st.duck, dir) });
    else if (r.id === 'screen') save({ screen: cycle(SCREEN, st.screen, dir) });
    else if (r.id === 'voiceLevel') save({ voiceLevel: cycle(LEVEL, st.voiceLevel, dir) });
  }

  function activate() {
    var r = rows[focus];
    if (!r) return;
    if (r.id === 'convs') return showPage('convs');
    if (r.id === 'conv') return openConv(convs[r.conv]);
    if (r.id === 'voice') return previewVoice();
    if (r.choice) return change(1);
    if (r.id === 'phone') return openPhone();
    if (r.id === 'typekey') return openKey();
    if (r.id === 'atvpair' && !atvPairing) {
      atvPairing = true; build(); toast('Pairing: the Apple TV shows a code, Grok reads it\u2026');
      return api('/atv/repair').then(function (d) { toast(d && d.ok ? 'Apple TV paired' : 'Pairing failed' + (d && d.error ? ': ' + d.error : '')); })
        .catch(function () { toast('Pairing failed'); })
        .then(function () { atvPairing = false; loadAtv(); });
    }
    if (r.id === 'signout') {
      if (Date.now() - signOutArmed < 4000) {
        signOutArmed = 0;
        post('/settings/key', { key: '' }).then(function () { toast('Signed out'); reload(); });
      } else {
        signOutArmed = Date.now();
        build();
        setTimeout(function () { if (signOutArmed && Date.now() - signOutArmed >= 4000) { signOutArmed = 0; build(); } }, 4100);
      }
    }
  }

  function previewVoice() {
    toast('Playing ' + (voices.filter(function (v) { return v.id === st.voice; })[0] || { name: st.voice }).name + '\u2026');
    player.src = HELPER + '/settings/preview?voice=' + encodeURIComponent(st.voice) + '&t=' + Date.now();
    player.play().catch(function () { toast('Couldn\u2019t play the preview'); });
  }

  // ---- a past conversation ----------------------------------------------------------------

  function when(ms) {
    var d = new Date(ms), now = new Date();
    var day = d.toDateString() === now.toDateString() ? 'Today' :
              new Date(now - 86400000).toDateString() === d.toDateString() ? 'Yesterday' :
              d.toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
    return day + ', ' + d.toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
  }

  function openConv(c) {
    if (!c) return;
    var h = '<div class="conv-when">' + esc(when(c.at)) + '</div>';
    c.turns.forEach(function (t) {
      if (t.heard) h += '<div class="bubble you">' + esc(t.heard) + '</div>';
      if (t.reply) h += '<div class="bubble grok">' + esc(t.reply) + '</div>';
      if (t.card) h += '<div class="conv-card">' + (t.card.kind === 'weather' ? weatherHtml(t.card.data) : cardHtml(t.card.data)) + '</div>';
    });
    $('convBody').innerHTML = h;
    $('convBody').scrollTop = 0;
    sheet = 'conv';
    $('convSheet').classList.remove('hidden');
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


  // ---- signing in -------------------------------------------------------------------------

  function openPhone() {
    api('/settings/pair').then(function (p) {
      if (p.error) return toast(p.error);
      $('pairUrl').textContent = p.url.replace('http://', '');
      $('pairPin').textContent = p.pin;
      $('pairNote').textContent = 'Waiting for your phone\u2026 The code works for ' + p.minutes + ' minutes.';
      sheet = 'phone';
      $('sheet').classList.remove('hidden');
      var before = (st.account || {}).ends;
      clearInterval(pollTimer);
      pollTimer = setInterval(function () {
        api('/settings').then(function (s) {
          if (s.account && s.account.set && s.account.ends !== before) {
            st = s;
            closeSheet();
            toast('Signed in: \u201c' + (s.account.name || 'key') + '\u201d');
            build();
          }
        }).catch(function () {});
      }, 2000);
    }).catch(function () { toast('Couldn\u2019t reach Grok\u2019s service'); });
  }

  function openKey() {
    sheet = 'key';
    $('keyInput').value = '';
    $('keyNote').textContent = 'Press OK again when you\u2019re done, Back to cancel.';
    $('keySheet').classList.remove('hidden');
  }

  function submitKey() {
    var key = $('keyInput').value.trim();
    if (!key) return;
    $('keyNote').textContent = 'Checking with xAI\u2026';
    post('/settings/key', { key: key }).then(function (r) {
      if (r.error) { $('keyNote').textContent = r.error; return; }
      closeSheet();
      toast('Signed in: \u201c' + (r.name || 'key') + '\u201d');
      reload();
    });
  }

  function closeSheet() {
    clearInterval(pollTimer);
    $('sheet').classList.add('hidden');
    $('keySheet').classList.add('hidden');
    $('convSheet').classList.add('hidden');
    $('keyInput').blur();
    sheet = null;
  }

  // ---- keys -------------------------------------------------------------------------------

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (sheet) {
      if (k === 461 || k === 27) { e.preventDefault(); closeSheet(); return; }
      if (sheet === 'conv' && (k === 38 || k === 40)) { e.preventDefault(); $('convBody').scrollBy({ top: k === 38 ? -260 : 260, behavior: 'smooth' }); return; }
      if (sheet === 'key' && k === 13) {
        e.preventDefault();
        if (document.activeElement === $('keyInput') && $('keyInput').value.trim()) submitKey();
        else $('keyInput').focus();
      }
      return;
    }
    if (k === 38) setFocus(next(focus, -1));
    else if (k === 40) setFocus(next(focus, 1));
    else if (k === 37) change(-1);
    else if (k === 39) change(1);
    else if (k === 13) activate();
    else if (k === 461 || k === 27) { if (page === 'convs') showPage('main'); else window.close(); }
    else return;
    e.preventDefault();
  });

  // ---- start ------------------------------------------------------------------------------

  var atv = null, atvPairing = false;
  function loadAtv() { return api('/atv/status').then(function (a) { atv = a; build(); }).catch(function () {}); }

  function reload() {
    loadAtv();
    api('/history').then(function (h) { if (Array.isArray(h)) { convs = h; build(); } }).catch(function () {});
    return api('/settings').then(function (s) {
      st = s;
      if (s.account && s.account.set && !voices.length) {
        api('/settings/voices').then(function (v) { if (Array.isArray(v)) { voices = v; build(); } }).catch(function () {});
      }
      build();
      $('status').innerHTML = 'Grok\u2019s service: <b>running</b><br>Mic button: <b>opens Grok</b>';
    }).catch(function () {
      $('status').innerHTML = 'Grok\u2019s service: <b>not running</b>';
      st = st || {};
      build();
    });
  }

  document.addEventListener('webOSRelaunch', reload);
  reload();
})();
