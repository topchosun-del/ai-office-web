/* =========================================================================
   AI 비서실 대시보드 — 정적 프런트엔드
   프레임워크·빌드 없음. 외부 스크립트는 Google GIS 하나뿐입니다.
   비밀값은 넣지 않습니다(config.js의 RELAY_URL, GOOGLE_CLIENT_ID만).
   세션 토큰은 sessionStorage에만 저장합니다(브라우저 영구 저장소는 쓰지 않습니다).
   ========================================================================= */
(function () {
  'use strict';

  /* --------------------------------------------------------------- 설정 */
  var cfg = window.AI_OFFICE_CONFIG || {};
  var RELAY_URL = String(cfg.RELAY_URL || '').trim().replace(/\/+$/, '');
  var CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || '').trim();

  var POLL_MS = 25000;            // 비서실 지시: 답변 폴링 주기
  var FEED_MS = 28000;            // 에이전트 채팅방: 피드 동기화 주기
  var FEED_OVERLAP_MS = 5 * 60 * 1000;
  var REPLY_OVERLAP_MS = 1500;
  var AWAIT_TIMEOUT_MS = 10 * 60 * 1000;
  var MAX_FEED_RECORDS = 300;
  var TURN_CHOICES = [4, 6, 8];

  var KEYS = {
    token: 'ai-office:token',
    email: 'ai-office:email',
    mode: 'ai-office:mode',
    turns: 'ai-office:turns',
    target: 'ai-office:target'
  };

  /* --------------------------------------------------------------- 상태 */
  var state = {
    token: readStore(KEYS.token, ''),
    email: readStore(KEYS.email, ''),
    mode: readStore(KEYS.mode, 'meeting') === 'single' ? 'single' : 'meeting',
    turns: normalizeTurns(readStore(KEYS.turns, '4')),
    target: readStore(KEYS.target, 'muse') === 'pickle' ? 'pickle' : 'muse',

    officeItems: [],              // 비서실 지시 탭의 화면 기록
    seenReplies: Object.create(null),
    feed: Object.create(null),    // id -> record
    feedIds: [],
    feedCursor: '',
    replyCursor: '',
    awaiting: null,               // {until, turns}
    lastReplyAt: 0,
    lastFeedAt: 0,
    feedError: '',
    relayDownAt: 0,
    sending: false,
    polling: false,
    feeding: false,
    timers: { replies: 0, feed: 0 }
  };

  var gsiReady = false;
  var toastTimer = 0;
  var el = {};

  /* --------------------------------------------------------------- 유틸 */
  function readStore(key, fallback) {
    try {
      var v = sessionStorage.getItem(key);
      return v === null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function writeStore(key, value) {
    try { sessionStorage.setItem(key, value); } catch (e) { /* storage 막힘 무시 */ }
  }
  function dropStore(key) {
    try { sessionStorage.removeItem(key); } catch (e) { /* 무시 */ }
  }
  function normalizeTurns(value) {
    var n = parseInt(value, 10);
    return (TURN_CHOICES.indexOf(n) >= 0) ? n : 4;
  }
  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }
  function str(v) { return typeof v === 'string' ? v : ''; }

  function formatTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var h = d.getHours();
    var m = String(d.getMinutes()).padStart(2, '0');
    var ap = h < 12 ? '오전' : '오후';
    var hh = h % 12 === 0 ? 12 : h % 12;
    var now = new Date();
    var sameDay = d.getFullYear() === now.getFullYear() &&
                  d.getMonth() === now.getMonth() &&
                  d.getDate() === now.getDate();
    return (sameDay ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + ap + ' ' + hh + ':' + m;
  }

  function laterIso(a, b) {
    if (!a) return b || '';
    if (!b) return a;
    var ta = Date.parse(a), tb = Date.parse(b);
    if (!isFinite(ta)) return b;
    if (!isFinite(tb)) return a;
    return ta >= tb ? a : b;
  }

  function authorOf(source) {
    return source === 'pickle' ? '피클' : '뮤즈';
  }

  function emailFromJwt(jwt) {
    try {
      var part = String(jwt).split('.')[1] || '';
      var padded = part.replace(/-/g, '+').replace(/_/g, '/');
      while (padded.length % 4) padded += '=';
      var payload = JSON.parse(decodeURIComponent(escape(atob(padded))));
      return str(payload.email);
    } catch (e) { return ''; }
  }

  function asList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    var keys = ['replies', 'items', 'results', 'records', 'feed', 'data'];
    for (var i = 0; i < keys.length; i += 1) {
      if (Array.isArray(data[keys[i]])) return data[keys[i]];
    }
    if (data.data && typeof data.data === 'object') return asList(data.data);
    return [];
  }

  /* ----------------------------------------------------------- API 호출 */
  function ApiError(message, status) {
    this.name = 'ApiError';
    this.message = message;
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function api(path, options) {
    options = options || {};
    if (!RELAY_URL) return Promise.reject(new ApiError('RELAY_URL이 비어 있어요.'));
    var headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.auth !== false && state.token) headers.Authorization = 'Bearer ' + state.token;

    return fetch(RELAY_URL + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      credentials: 'omit'
    }).then(function (res) {
      if (res.status === 401) {
        if (options.auth === false) {
          throw new ApiError('로그인이 허용되지 않았어요. 등록된 대표님 계정인지 확인해 주세요.', 401);
        }
        handleUnauthorized();
        throw new ApiError('세션이 끝났어요. 다시 로그인해 주세요.', 401);
      }
      if (!res.ok) throw new ApiError('릴레이 응답 오류 (' + res.status + ')', res.status);
      if (res.status === 204) return null;
      return res.json().catch(function () { return null; });
    }, function () {
      throw new ApiError('릴레이에 연결하지 못했어요. 주소와 네트워크를 확인해 주세요.');
    });
  }

  /* -------------------------------------------------------------- 부팅 */
  function boot() {
    cacheDom();
    bindEvents();
    paintConfigState();
    paintComposer();
    refreshStatus();
    if (state.token) enterApp(); else showLogin();
  }

  function cacheDom() {
    var ids = [
      'config-banner', 'config-missing', 'config-check',
      'login-screen', 'gsi-button', 'login-hint',
      'app-screen', 'who-email', 'logout-btn', 'toast',
      'tab-btn-office', 'tab-btn-room', 'tab-office', 'tab-room',
      'office-thread', 'office-form', 'office-input', 'office-send', 'office-status',
      'target-select', 'mode-toggle', 'turns-pills',
      'room-thread', 'room-sync'
    ];
    ids.forEach(function (id) {
      el[toCamel(id)] = document.getElementById(id);
    });
  }

  function toCamel(id) {
    return id.replace(/-([a-z])/g, function (_, c) { return c.toUpperCase(); });
  }

  function bindEvents() {
    el.logoutBtn.addEventListener('click', logout);
    el.officeForm.addEventListener('submit', function (e) {
      e.preventDefault();
      submitInstruction();
    });
    el.officeInput.addEventListener('input', autoGrow);
    el.officeInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitInstruction();
      }
    });
    el.modeToggle.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-mode]');
      if (btn) setMode(btn.getAttribute('data-mode'));
    });
    el.turnsPills.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-turns]');
      if (btn) setTurns(parseInt(btn.getAttribute('data-turns'), 10));
    });
    el.targetSelect.addEventListener('change', function () {
      state.target = el.targetSelect.value === 'pickle' ? 'pickle' : 'muse';
      writeStore(KEYS.target, state.target);
      paintComposer();
    });
    el.tabBtnOffice.addEventListener('click', function () { switchTab('office'); });
    el.tabBtnRoom.addEventListener('click', function () { switchTab('room'); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden || !state.token) return;
      pollReplies();
      if (!el.tabRoom.hidden) syncFeed();
    });
  }

  /* ------------------------------------------------------- 설정 안내 */
  function missingKeys() {
    var missing = [];
    if (!RELAY_URL) missing.push('RELAY_URL');
    if (!CLIENT_ID) missing.push('GOOGLE_CLIENT_ID');
    return missing;
  }

  function paintConfigState() {
    var missing = missingKeys();

    if (missing.length) {
      el.configBanner.hidden = false;
      el.configMissing.textContent =
        '비어 있는 값: ' + missing.join(', ') + ' — 값은 대표님이 config.js에 채워 주세요.';
    } else {
      el.configBanner.hidden = true;
    }

    if (el.configCheck) {
      var items = el.configCheck.querySelectorAll('li');
      Array.prototype.forEach.call(items, function (li) {
        var key = li.getAttribute('data-key');
        var ok = key === 'RELAY_URL' ? !!RELAY_URL : !!CLIENT_ID;
        li.classList.toggle('is-ok', ok);
        li.classList.toggle('is-missing', !ok);
        var mark = li.querySelector('.config-check__state');
        if (mark) mark.textContent = ok ? '✓ 채워짐' : '✗ 비어 있음';
      });
    }
  }

  /* -------------------------------------------------------------- 로그인 */
  function showLogin(message) {
    stopTimers();
    el.appScreen.hidden = true;
    el.loginScreen.hidden = false;
    el.whoEmail.textContent = '';
    if (message) setLoginHint(message);
    paintConfigState();
    initGoogleSignIn();
  }

  function setLoginHint(text, kind) {
    el.loginHint.textContent = text || '';
    if (kind) el.loginHint.setAttribute('data-kind', kind);
    else el.loginHint.removeAttribute('data-kind');
  }

  function initGoogleSignIn() {
    if (!CLIENT_ID) {
      setLoginHint('config.js의 GOOGLE_CLIENT_ID가 비어 있어 Google 로그인 버튼을 만들 수 없어요.', 'error');
      el.gsiButton.innerHTML = '';
      return;
    }
    if (gsiReady) return;

    var tries = 0;
    var watch = window.setInterval(function () {
      tries += 1;
      if (window.google && google.accounts && google.accounts.id) {
        window.clearInterval(watch);
        mountGsiButton();
      } else if (tries >= 60) {
        window.clearInterval(watch);
        setLoginHint('Google 로그인 스크립트를 불러오지 못했어요. 새로고침 해 주세요.', 'error');
      }
    }, 200);
  }

  function mountGsiButton() {
    if (gsiReady) return;
    try {
      google.accounts.id.initialize({
        client_id: CLIENT_ID,
        callback: onCredentialResponse,
        auto_select: false,
        cancel_on_tap_outside: true
      });
      google.accounts.id.renderButton(el.gsiButton, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: 'signin_with',
        shape: 'pill',
        locale: 'ko',
        width: 280
      });
      gsiReady = true;
      setLoginHint('대표님 계정으로만 들어올 수 있어요.');
    } catch (e) {
      setLoginHint('Google 로그인을 초기화하지 못했어요: ' + (e && e.message ? e.message : e), 'error');
    }
  }

  function onCredentialResponse(resp) {
    if (!resp || !resp.credential) {
      setLoginHint('로그인 정보를 받지 못했어요. 다시 시도해 주세요.', 'error');
      return;
    }
    setLoginHint('확인 중이에요…');
    api('/api/auth/google', {
      method: 'POST',
      auth: false,
      body: { credential: resp.credential }
    }).then(function (data) {
      var token = data && (data.token || data.access_token);
      if (!token) throw new ApiError('세션 토큰을 받지 못했어요.');
      state.token = token;
      state.email = str(data.email) || emailFromJwt(resp.credential);
      writeStore(KEYS.token, state.token);
      writeStore(KEYS.email, state.email);
      setLoginHint('');
      enterApp();
    }).catch(function (e) {
      setLoginHint(errorText(e), 'error');
    });
  }

  function enterApp() {
    el.loginScreen.hidden = true;
    el.appScreen.hidden = false;
    el.whoEmail.textContent = state.email || '로그인됨';
    el.whoEmail.title = state.email || '';
    if (!state.replyCursor) state.replyCursor = new Date().toISOString();
    renderOffice();
    renderRoom();
    startTimers();
    pollReplies();
    if (!el.tabRoom.hidden) syncFeed();
  }

  function handleUnauthorized() {
    stopTimers();
    state.token = '';
    state.email = '';
    dropStore(KEYS.token);
    dropStore(KEYS.email);
    showLogin('세션이 끝났어요. 다시 Google로 로그인해 주세요.');
  }

  function logout() {
    stopTimers();
    state.token = '';
    state.email = '';
    state.officeItems = [];
    state.seenReplies = Object.create(null);
    state.feed = Object.create(null);
    state.feedIds = [];
    state.feedCursor = '';
    state.replyCursor = '';
    state.awaiting = null;
    dropStore(KEYS.token);
    dropStore(KEYS.email);
    try {
      if (window.google && google.accounts && google.accounts.id && google.accounts.id.disableAutoSelect) {
        google.accounts.id.disableAutoSelect();
      }
    } catch (e) { /* 무시 */ }
    showLogin('로그아웃했어요. 다시 로그인해 주세요.');
  }

  /* ---------------------------------------------------------------- 타이머 */
  function startTimers() {
    stopTimers();
    state.timers.replies = window.setInterval(pollReplies, POLL_MS);
    state.timers.feed = window.setInterval(function () {
      if (!el.tabRoom.hidden) syncFeed();
    }, FEED_MS);
  }

  function stopTimers() {
    if (state.timers.replies) window.clearInterval(state.timers.replies);
    if (state.timers.feed) window.clearInterval(state.timers.feed);
    state.timers.replies = 0;
    state.timers.feed = 0;
  }

  function schedulePollSoon(delay) {
    window.setTimeout(function () {
      if (state.token) pollReplies();
    }, delay || 3000);
  }

  /* ---------------------------------------------------------------- 탭 */
  function switchTab(name) {
    var office = name === 'office';
    el.tabBtnOffice.classList.toggle('is-active', office);
    el.tabBtnRoom.classList.toggle('is-active', !office);
    el.tabBtnOffice.setAttribute('aria-selected', office ? 'true' : 'false');
    el.tabBtnRoom.setAttribute('aria-selected', office ? 'false' : 'true');
    el.tabOffice.hidden = !office;
    el.tabRoom.hidden = office;
    if (office) {
      scrollToEnd(el.officeThread);
    } else {
      syncFeed();
    }
  }

  /* ------------------------------------------------------------ 입력창 상태 */
  function setMode(mode) {
    state.mode = mode === 'single' ? 'single' : 'meeting';
    writeStore(KEYS.mode, state.mode);
    paintComposer();
    refreshStatus();
  }

  function setTurns(turns) {
    state.turns = normalizeTurns(turns);
    writeStore(KEYS.turns, String(state.turns));
    paintComposer();
    refreshStatus();
  }

  function paintComposer() {
    var single = state.mode === 'single';

    Array.prototype.forEach.call(el.modeToggle.querySelectorAll('[data-mode]'), function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-mode') === state.mode);
    });
    el.turnsPills.hidden = single;
    Array.prototype.forEach.call(el.turnsPills.querySelectorAll('[data-turns]'), function (btn) {
      var on = parseInt(btn.getAttribute('data-turns'), 10) === state.turns;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    el.targetSelect.value = state.target;

    var who = state.target === 'pickle' ? '피클' : '뮤즈';
    el.officeInput.placeholder = single
      ? who + '에게 한 번 물어볼 질문을 적어 주세요'
      : '회의 주제나 첫 질문을 적어 주세요 (' + state.turns + '턴)';
    el.officeSend.textContent = single ? '묻기' : '회의 소집';
    autoGrow();
  }

  function autoGrow() {
    var t = el.officeInput;
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight || 44, 168) + 'px';
  }

  function refreshStatus() {
    var text = '';
    var kind = '';

    if (state.sending) {
      text = '보내는 중이에요…';
    } else if (state.relayDownAt && Date.now() - state.relayDownAt < 60000) {
      text = '릴레이에 연결하지 못했어요 · 잠시 뒤 다시 확인할게요.';
      kind = 'error';
    } else if (state.awaiting && state.awaiting.until > Date.now()) {
      text = '답변을 기다리는 중이에요 · 25초마다 확인해요. 다음 답변은 기다려 주세요.';
      kind = 'waiting';
    } else if (state.awaiting) {
      text = '아직 답이 오지 않았어요 · 채팅방 탭에서 상태를 확인해 보세요.';
      kind = 'error';
    } else if (state.lastReplyAt && Date.now() - state.lastReplyAt < 120000) {
      text = '답변을 받았어요. 전체 기록은 채팅방 탭에서 볼 수 있어요.';
    } else if (state.mode === 'single') {
      text = '1회 질문 — ' + (state.target === 'pickle' ? '피클' : '뮤즈') + '가 한 번 답해요.';
    } else {
      text = '자동 회의 ' + state.turns + '턴 — 뮤즈와 피클이 번갈아 답해요.';
    }

    el.officeStatus.textContent = text;
    if (kind) el.officeStatus.setAttribute('data-kind', kind);
    else el.officeStatus.removeAttribute('data-kind');
  }

  /* -------------------------------------------------------------- 발송 */
  function submitInstruction() {
    var text = el.officeInput.value.trim();
    if (!text) {
      el.officeInput.focus();
      return;
    }
    if (state.sending) return;
    if (!state.token) {
      toast('로그인이 필요해요.');
      showLogin('다시 Google로 로그인해 주세요.');
      return;
    }
    if (!RELAY_URL) {
      toast('config.js의 RELAY_URL이 비어 있어요.');
      return;
    }

    var meetingTurns = state.mode === 'single' ? 1 : state.turns;
    var target = state.target;
    var at = new Date().toISOString();
    var item = {
      kind: 'sent',
      key: 'sent:' + at + ':' + Math.random().toString(36).slice(2, 8),
      text: text,
      at: at,
      turns: meetingTurns,
      target: target,
      sendState: 'sending'
    };

    state.sending = true;
    state.officeItems.push(item);
    el.officeInput.value = '';
    autoGrow();
    paintSending();
    renderOffice();
    refreshStatus();

    var payload = {
      message: text,
      topic: text.replace(/\s+/g, ' ').slice(0, 120),
      meeting_turns: meetingTurns
    };
    if (target === 'pickle') payload.target = 'pickle';

    api('/api/muse-chat/send', { method: 'POST', body: payload }).then(function (data) {
      item.sendState = 'sent';
      item.recordId = data && data.id ? String(data.id) : '';
      state.awaiting = { until: Date.now() + AWAIT_TIMEOUT_MS, turns: meetingTurns };
      state.lastReplyAt = 0;
      schedulePollSoon(3000);
      toast(meetingTurns > 1
        ? '회의를 열었어요 · ' + meetingTurns + '턴까지 답을 모아요.'
        : '보냈어요 · 답이 오면 화면에 붙여요.');
    }).catch(function (e) {
      item.sendState = 'error';
      item.error = errorText(e);
      if (e && e.status !== 401) toast(errorText(e));
    }).then(function () {
      state.sending = false;
      paintSending();
      renderOffice();
      refreshStatus();
    });
  }

  function paintSending() {
    el.officeSend.disabled = state.sending;
    el.officeSend.textContent = state.sending
      ? '보내는 중…'
      : (state.mode === 'single' ? '묻기' : '회의 소집');
  }

  /* ---------------------------------------------------- 답변 폴링(25초) */
  function pollReplies() {
    if (!state.token || !RELAY_URL || state.polling) return;
    state.polling = true;

    var since = state.replyCursor;
    if (since) {
      var t = Date.parse(since);
      if (isFinite(t)) since = new Date(t - REPLY_OVERLAP_MS).toISOString();
    }
    var query = since ? '?since=' + encodeURIComponent(since) : '';

    api('/api/muse-chat/replies' + query).then(function (data) {
      state.relayDownAt = 0;
      var list = asList(data).map(normalizeReply).filter(function (r) {
        return r.id && r.status !== 'pending';
      });
      var fresh = list.filter(function (r) { return !state.seenReplies[r.id]; });
      if (!fresh.length) return;

      fresh.forEach(function (r) {
        state.seenReplies[r.id] = true;
        state.replyCursor = laterIso(state.replyCursor, r.at);
        state.officeItems.push({
          kind: 'reply',
          id: r.id,
          source: r.source,
          text: r.text,
          at: r.at,
          turnIndex: r.turnIndex,
          maxTurns: r.maxTurns,
          turnsLeft: r.turnsLeft
        });
      });

      noteReply(fresh[fresh.length - 1]);
      renderOffice();
      refreshStatus();

      var ids = fresh.map(function (r) { return r.id; });
      ackReplies(ids);
      scheduleFeedSoon();
    }).catch(function (e) {
      if (e && e.status === 401) return;
      state.relayDownAt = Date.now();
      refreshStatus();
    }).then(function () {
      state.polling = false;
    });
  }

  function noteReply(r) {
    state.lastReplyAt = Date.now();
    if (r.maxTurns > 1) {
      var finished = (r.turnIndex >= r.maxTurns) || r.turnsLeft === 0;
      state.awaiting = finished ? null : { until: Date.now() + AWAIT_TIMEOUT_MS, turns: r.maxTurns };
    } else {
      state.awaiting = null;
    }
  }

  function ackReplies(ids) {
    if (!ids.length) return;
    api('/api/muse-chat/ack', { method: 'POST', body: { ids: ids } }).catch(function () {
      /* 다음 폴링에서 같은 id가 다시 와도 화면에는 한 번만 붙습니다. */
    });
  }

  function scheduleFeedSoon() {
    window.setTimeout(function () {
      if (state.token && !el.tabRoom.hidden) syncFeed();
    }, 4000);
  }

  /* ------------------------------------------------ 채팅방 피드(28초) */
  function feedSince() {
    var base = state.feedCursor;
    var oldestPending = '';
    Object.keys(state.feed).forEach(function (id) {
      var r = state.feed[id];
      if (r.status !== 'pending' || !r.createdAt) return;
      if (!oldestPending || Date.parse(r.createdAt) < Date.parse(oldestPending)) {
        oldestPending = r.createdAt;
      }
    });
    if (oldestPending) base = oldestPending;
    if (!base) return '';
    var t = Date.parse(base);
    if (!isFinite(t)) return '';
    return new Date(Math.max(0, t - FEED_OVERLAP_MS)).toISOString();
  }

  function syncFeed() {
    if (!state.token || !RELAY_URL || state.feeding) return;
    state.feeding = true;

    var since = feedSince();
    var query = since ? '?since=' + encodeURIComponent(since) : '';

    api('/api/agent-chat/feed' + query).then(function (data) {
      state.relayDownAt = 0;
      state.feedError = '';
      var list = asList(data).map(normalizeRecord).filter(Boolean);
      var changed = false;

      list.forEach(function (rec) {
        var prev = state.feed[rec.id];
        if (!prev) {
          state.feed[rec.id] = rec;
          state.feedIds.push(rec.id);
          changed = true;
        } else if (prev.status !== rec.status || prev.reply !== rec.reply ||
                   prev.message !== rec.message || prev.repliedAt !== rec.repliedAt) {
          state.feed[rec.id] = rec;
          changed = true;
        }
        state.feedCursor = laterIso(state.feedCursor, rec.createdAt);
      });

      pruneFeed();
      state.lastFeedAt = Date.now();
      if (changed) renderRoom();
      paintRoomSync();
    }).catch(function (e) {
      if (e && e.status === 401) return;
      state.feedError = errorText(e);
      state.relayDownAt = Date.now();
      paintRoomSync();
    }).then(function () {
      state.feeding = false;
    });
  }

  function pruneFeed() {
    if (state.feedIds.length <= MAX_FEED_RECORDS) return;
    var sorted = state.feedIds.slice().sort(function (a, b) {
      return Date.parse(state.feed[a].createdAt || 0) - Date.parse(state.feed[b].createdAt || 0);
    });
    while (sorted.length > MAX_FEED_RECORDS) {
      var victim = sorted.shift();
      delete state.feed[victim];
    }
    state.feedIds = state.feedIds.filter(function (id) { return !!state.feed[id]; });
  }

  function paintRoomSync() {
    if (state.feedError) {
      el.roomSync.textContent = '동기화 실패 — ' + state.feedError + ' · 28초마다 다시 시도해요.';
    } else if (state.lastFeedAt) {
      el.roomSync.textContent = '28초마다 새로 고침 · 마지막 확인 ' + formatTime(new Date(state.lastFeedAt).toISOString());
    } else {
      el.roomSync.textContent = '28초마다 새로 고침 · 불러오는 중…';
    }
  }

  /* -------------------------------------------------------- 정규화 */
  function normalizeReply(raw) {
    var r = raw && typeof raw === 'object' ? raw : {};
    return {
      id: r.id === undefined || r.id === null ? '' : String(r.id),
      text: str(r.reply) || str(r.message) || str(r.text) || str(r.content),
      source: str(r.source) || str(r.agent) || 'web',
      status: str(r.status) || 'done',
      at: str(r.replied_at) || str(r.created_at) || '',
      turnIndex: num(r.turn_index),
      maxTurns: num(r.max_turns),
      turnsLeft: r.turns_left === undefined || r.turns_left === null ? null : num(r.turns_left),
      meetingId: r.meeting_id ? String(r.meeting_id) : ''
    };
  }

  function normalizeRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = raw.id === undefined || raw.id === null ? '' : String(raw.id);
    if (!id) return null;
    return {
      id: id,
      message: str(raw.message),
      source: str(raw.source) || 'web',
      status: raw.status === 'pending' ? 'pending' : 'done',
      reply: str(raw.reply),
      createdAt: str(raw.created_at) || '',
      repliedAt: str(raw.replied_at) || '',
      asked: !!raw.asked,
      meetingId: raw.meeting_id ? String(raw.meeting_id) : '',
      topic: str(raw.topic),
      turnIndex: num(raw.turn_index) || 1,
      maxTurns: num(raw.max_turns),
      turnsLeft: raw.turns_left === undefined || raw.turns_left === null ? null : num(raw.turns_left)
    };
  }

  /* -------------------------------------------------------- 화면 그리기 */
  function renderOffice() {
    var thread = el.officeThread;
    preserveScroll(thread, function () {
      thread.innerHTML = '';
      if (!state.officeItems.length) {
        thread.appendChild(emptyState(
          '아직 지시가 없어요',
          '아래에 질문을 적어 보내면 뮤즈가 답해요. 회의를 걸면 뮤즈와 피클이 번갈아 답해요. 이전 기록은 채팅방 탭에 있어요.'
        ));
        return;
      }
      state.officeItems.forEach(function (item) {
        if (item.kind === 'reply') thread.appendChild(replyNode(item));
        else if (item.kind === 'notice') thread.appendChild(noticeNode(item));
        else thread.appendChild(sentNode(item));
      });
    });
    refreshStatus();
  }

  function renderRoom() {
    var thread = el.roomThread;
    preserveScroll(thread, function () {
      thread.innerHTML = '';
      var records = state.feedIds
        .map(function (id) { return state.feed[id]; })
        .filter(Boolean)
        .sort(function (a, b) { return Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0); });

      if (!records.length) {
        thread.appendChild(emptyState(
          '채팅방이 조용해요',
          '보낸 지시와 답변이 여기에 모여요. 28초마다 새로 고쳐 볼게요.'
        ));
        return;
      }
      records.forEach(function (rec) {
        thread.appendChild(roomBlock(rec));
      });
    });
  }

  function roomBlock(rec) {
    var wrap = document.createElement('div');
    wrap.className = 'block';

    var meeting = rec.maxTurns > 1;
    var turn = rec.turnIndex || 1;
    var author = authorOf(rec.source);

    if (meeting && turn > 1) {
      wrap.appendChild(relayPill(rec, author));
    } else {
      wrap.appendChild(sentNode({
        text: rec.message,
        at: rec.createdAt,
        turns: meeting ? rec.maxTurns : 1,
        target: rec.source === 'pickle' ? 'pickle' : 'muse',
        sendState: 'sent'
      }));
      if (rec.status === 'pending') wrap.appendChild(waitingNode(author));
    }

    if (rec.status === 'done' && rec.reply) {
      wrap.appendChild(replyNode({
        source: rec.source,
        text: rec.reply,
        at: rec.repliedAt || rec.createdAt,
        turnIndex: turn,
        maxTurns: rec.maxTurns
      }));
    }

    return wrap;
  }

  function sentNode(item) {
    var node = msgShell('user', '대표님', item.at, function (head) {
      if (item.turns > 1) head.appendChild(badge('회의 1/' + item.turns));
      if (item.target === 'pickle') head.appendChild(badge('→ 피클'));
    });

    var bubble = document.createElement('div');
    bubble.className = 'bubble bubble--user';
    if (item.turns > 1) {
      var note = document.createElement('span');
      note.className = 'meeting-note';
      note.textContent = '(자동 회의 1/' + item.turns + ') ';
      bubble.appendChild(note);
    }
    bubble.appendChild(document.createTextNode(item.text || '(빈 메시지)'));
    node.appendChild(bubble);

    if (item.sendState === 'sending' || item.sendState === 'error') {
      var st = document.createElement('p');
      st.className = 'msg__state';
      st.textContent = item.sendState === 'sending' ? '보내는 중…' : ('보내지 못했어요 — ' + (item.error || '다시 시도해 주세요.'));
      if (item.sendState === 'error') st.setAttribute('data-kind', 'error');
      node.appendChild(st);
    }
    return node;
  }

  function replyNode(item) {
    var author = authorOf(item.source);
    var side = item.source === 'pickle' ? 'pickle' : 'muse';
    var node = msgShell(side, author, item.at, function (head) {
      if (item.maxTurns > 1 && item.turnIndex) {
        head.appendChild(badge('회의 ' + item.turnIndex + '/' + item.maxTurns));
      }
    });

    var bubble = document.createElement('div');
    bubble.className = 'bubble bubble--' + side;
    bubble.textContent = item.text || '(빈 답변)';
    node.appendChild(bubble);
    return node;
  }

  function msgShell(side, name, at, decorateHead) {
    var node = document.createElement('article');
    node.className = 'msg msg--' + side;

    var head = document.createElement('div');
    head.className = 'msg__head';

    var avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = name.charAt(0);

    var label = document.createElement('span');
    label.className = 'msg__name';
    label.textContent = name;

    head.appendChild(avatar);
    head.appendChild(label);
    if (typeof decorateHead === 'function') decorateHead(head);

    var time = document.createElement('time');
    time.className = 'msg__time';
    if (at) time.setAttribute('datetime', at);
    time.textContent = formatTime(at);
    head.appendChild(time);

    node.appendChild(head);
    return node;
  }

  function badge(text) {
    var span = document.createElement('span');
    span.className = 'badge';
    span.textContent = text;
    return span;
  }

  function relayPill(rec, author) {
    var details = document.createElement('details');
    details.className = 'relay';

    var summary = document.createElement('summary');
    summary.textContent = rec.status === 'done'
      ? '회의 ' + rec.turnIndex + '/' + rec.maxTurns + ' · ' + author + ' 전달 완료'
      : '⏳ 회의 ' + rec.turnIndex + '/' + rec.maxTurns + ' · ' + author + '에게 전달 중';
    details.appendChild(summary);

    var body = document.createElement('p');
    body.className = 'relay__body';
    body.textContent = rec.message || '(중계문이 비어 있어요)';
    details.appendChild(body);
    return details;
  }

  function waitingNode(author) {
    var p = document.createElement('p');
    p.className = 'waiting';
    p.textContent = '⏳ ' + author + '가 답을 준비하고 있어요 · 다음 답변은 기다려요';
    return p;
  }

  function noticeNode(item) {
    var p = document.createElement('p');
    p.className = 'notice';
    p.textContent = item.text || '';
    return p;
  }

  function emptyState(title, desc) {
    var box = document.createElement('div');
    box.className = 'empty';
    var h = document.createElement('p');
    h.className = 'empty__title';
    h.textContent = title;
    var p = document.createElement('p');
    p.className = 'empty__desc';
    p.textContent = desc;
    box.appendChild(h);
    box.appendChild(p);
    return box;
  }

  function preserveScroll(thread, mutate) {
    var atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    var top = thread.scrollTop;
    mutate();
    if (atBottom) scrollToEnd(thread);
    else thread.scrollTop = top;
  }

  function scrollToEnd(thread) {
    thread.scrollTop = thread.scrollHeight;
  }

  /* -------------------------------------------------------------- 토스트 */
  function toast(text) {
    el.toast.textContent = text;
    el.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      el.toast.hidden = true;
    }, 3200);
  }

  function errorText(e) {
    if (!e) return '알 수 없는 오류가 났어요.';
    return e.message || String(e);
  }

  /* ---------------------------------------------------------------- 시작 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
