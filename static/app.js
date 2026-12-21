(() => {
  'use strict';

  const token = document.body.dataset.token;
  const siteName = document.body.dataset.site;
  let maxUploadMb = Number(document.body.dataset.maxUpload) || 25;
  const API = `/api/${token}`;

  const els = {};
  [
    'hello', 'homeSub', 'homeView', 'chatView', 'channelList', 'backBtn', 'title', 'titleAvatars', 'subtitle',
    'netBanner', 'messages', 'olderBtn', 'msgList', 'emptyNote', 'newBtn', 'composer', 'queued',
    'queuedCancel', 'chips', 'text', 'micBtn', 'micIcon', 'micLabel', 'voiceBtn', 'photoBtn', 'fileBtn',
    'sendBtn', 'sendLabel', 'draftStatus', 'photoInput', 'fileInput', 'toast', 'lightbox',
    'lbImg', 'lbDownload', 'lbClose', 'fontDown', 'fontUp', 'recBar', 'recTime', 'recStop',
    'recCancel', 'devicePanel', 'deviceList', 'drawBtn', 'drawPanel', 'drawArea', 'drawCanvas', 'drawColors',
    'photoChoice', 'choiceCamera', 'choiceGallery', 'choiceCancel', 'cameraInput', 'camPanel', 'camVideo', 'camPreview',
    'camMsg', 'camCancel', 'camSwitch', 'camShutter', 'camRetake', 'camUse', 'camApp',
    'historyBar', 'hbWho', 'hbText', 'hbNew', 'drawSizes', 'drawEraser', 'drawUndo', 'drawClear', 'drawCancel', 'drawDone',
  ].forEach((id) => { els[id] = document.getElementById(id); });

  const state = {
    me: null, people: {}, channels: [],
    features: { voice_messages: false, drawing: false, read_aloud: false, read_receipts: false, web_push: false },
    current: null,            // channel currently open
    messages: [], lastId: 0, lastDay: '', hasMore: false, loaded: false,
    receipts: {}, others: [],
    stick: true, unseen: false, readSent: 0, polling: false,
    draft: null, typed: false, syncTimer: null,
    uploads: [], sending: false,
    listening: false, recognition: null,
    recording: null, focusMode: false, hbNew: 0,
    push: { supported: false, subscribed: false, permission: 'default' },
    installPrompt: null,
  };

  const canRecord = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  const canSpeak = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;

  /* ------------------------------------------------------------ helpers */
  const uuid = () => (crypto.randomUUID
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    }));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fileUrl = (id) => `${API}/files/${id}`;
  const firstName = (n) => String(n || '').trim().split(/\s+/)[0];
  const nameOf = (id) => (state.people[id] && state.people[id].name) || 'Unbekannt';
  const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function svgIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    s.setAttribute('class', 'icon');
    s.setAttribute('aria-hidden', 'true');
    const u = document.createElementNS(ns, 'use');
    u.setAttribute('href', `#i-${name}`);
    s.appendChild(u);
    return s;
  }

  function avatar(personId) {
    const p = state.people[personId] || { name: '?', color: '#46607A' };
    const a = el('span', p.emoji ? 'avatar emoji' : 'avatar', p.emoji || (p.name.trim()[0] || '?').toUpperCase());
    a.style.background = p.color;
    a.setAttribute('aria-hidden', 'true');
    return a;
  }

  // overlapping circles of the given people; if there are too many, the last circle says "+n"
  function avatarStack(ids, max, stack) {
    stack = stack || el('span', 'avatars');
    const shown = ids.length > max ? max - 1 : ids.length;
    ids.slice(0, shown).forEach((p) => stack.append(avatar(p)));
    if (ids.length > max) stack.append(el('span', 'avatar more', `+${ids.length - shown}`));
    return stack;
  }

  function joinNames(names) {
    if (names.length <= 1) return names.join('');
    return `${names.slice(0, -1).join(', ')} und ${names[names.length - 1]}`;
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} Byte`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`;
  }

  const dayKey = (ts) => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
  const timeLabel = (ts) => new Date(ts * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  function dayLabel(ts) {
    const d = new Date(ts * 1000);
    const today = new Date();
    const yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
    if (dayKey(ts) === dayKey(today.getTime() / 1000)) return 'Heute';
    if (dayKey(ts) === dayKey(yesterday.getTime() / 1000)) return 'Gestern';
    const opts = { weekday: 'long', day: 'numeric', month: 'long' };
    if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('de-DE', opts);
  }

  let toastTimer;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 5000);
  }

  function setOnline(ok) { els.netBanner.hidden = ok; }

  async function api(method, path, body) {
    const opts = { method, headers: {}, cache: 'no-store' };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(API + path, opts);
    } catch (e) {
      setOnline(false);
      const err = new Error('Keine Verbindung zum Server.');
      err.retryable = true;
      throw err;
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* no body */ }
    if (res.status >= 502 && res.status <= 504) { setOnline(false); } else { setOnline(true); }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Es ist ein Fehler aufgetreten.');
      err.status = res.status;
      err.retryable = res.status >= 500;
      throw err;
    }
    return data;
  }

  /* ------------------------------------------------------------ font size */
  const FONT_LEVELS = [1, 1.15, 1.3, 1.5];
  let fontLevel = 1;
  function applyFont() {
    document.documentElement.style.setProperty('--scale', FONT_LEVELS[fontLevel]);
    els.fontDown.disabled = fontLevel === 0;
    els.fontUp.disabled = fontLevel === FONT_LEVELS.length - 1;
    try { localStorage.setItem('fontLevel', String(fontLevel)); } catch (e) { /* ignore */ }
  }
  function initFont() {
    try {
      const v = parseInt(localStorage.getItem('fontLevel'), 10);
      if (v >= 0 && v < FONT_LEVELS.length) fontLevel = v;
    } catch (e) { /* ignore */ }
    applyFont();
  }

  /* ------------------------------------------------------------ overview / home */
  async function loadOverview() {
    const d = await api('GET', '/overview');
    state.me = d.me;
    state.people = d.people;
    state.channels = d.channels;
    state.features = d.features;
    if (d.max_upload_mb) maxUploadMb = d.max_upload_mb;
    applyFeatures();
    const unread = state.channels.reduce((n, c) => n + c.unread, 0);
    document.title = unread ? `(${unread}) ${siteName}` : siteName;
    try {
      if (unread && navigator.setAppBadge) navigator.setAppBadge(unread);
      else if (navigator.clearAppBadge) navigator.clearAppBadge();
    } catch (e) { /* not supported */ }
    if (!state.current) renderHome();
  }

  function applyFeatures() {
    els.voiceBtn.hidden = !(state.features.voice_messages && canRecord);
    els.drawBtn.hidden = !state.features.drawing;
    layoutTools();
  }

  // tell the CSS how many tool buttons are visible (decides how they wrap on narrow screens)
  function layoutTools() {
    const box = document.querySelector('.tools');
    const vis = Array.from(box.querySelectorAll('.tool')).filter((b) => !b.hidden);
    box.dataset.count = String(vis.length);
    vis.forEach((b, i) => {
      b.classList.toggle('tail1', i === vis.length - 1);
      b.classList.toggle('tail2', i === vis.length - 2);
    });
  }

  function renderHome() {
    els.hello.textContent = `Hallo ${state.me.name}!`;
    els.homeSub.textContent = state.channels.length
      ? 'Wähle einen Chat, um Nachrichten zu lesen und zu schreiben.'
      : 'Für dich ist noch kein Chat eingerichtet.';
    els.channelList.replaceChildren(...state.channels.map(channelCard));
    renderDevicePanel();
  }

  function previewText(ch) {
    const l = ch.last;
    if (!l) return 'Noch keine Nachrichten';
    const who = l.sender === state.me.id ? 'Du' : firstName(nameOf(l.sender));
    let what = l.text.replace(/\s+/g, ' ').trim();
    if (!what) what = { image: 'Foto gesendet', voice: 'Sprachnachricht gesendet' }[l.attachment] || 'Datei gesendet';
    return `${who}: ${what}`;
  }

  function channelCard(ch) {
    const li = el('li');
    const btn = el('button', `channel${ch.unread ? ' unread' : ''}`);
    btn.type = 'button';

    // three circles on wide screens, two on phones (more room for the chat name); not your own circle
    const max = window.matchMedia('(max-width: 639px)').matches ? 2 : 3;
    const stack = avatarStack(ch.participants.filter((p) => p !== state.me.id), max);

    const body = el('span', 'channel-body');
    body.append(el('span', 'channel-name', ch.name), el('span', 'channel-last', previewText(ch)));

    btn.append(stack, body);
    if (ch.unread) {
      const b = el('span', 'badge', String(ch.unread));
      b.setAttribute('aria-label', ch.unread === 1 ? '1 neue Nachricht' : `${ch.unread} neue Nachrichten`);
      btn.append(b);
    } else {
      btn.append(svgIcon('next'));
    }
    btn.addEventListener('click', () => { location.hash = `#${ch.id}`; });
    li.append(btn);
    return li;
  }

  /* ------------------------------------------------------------ app install & push (this device) */
  let swReg = null;
  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const hideInstall = () => { try { return localStorage.getItem('hideInstall') === '1'; } catch (e) { return false; } };

  function b64ToBytes(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try { swReg = await navigator.serviceWorker.register('/sw.js'); } catch (e) { return; }
    refreshPush();
  }

  async function refreshPush() {
    const p = { supported: false, subscribed: false, permission: 'default' };
    if (state.features.web_push && swReg && 'PushManager' in window && 'Notification' in window) {
      p.supported = true;
      p.permission = Notification.permission;
      try {
        const sub = await swReg.pushManager.getSubscription();
        p.subscribed = !!sub && Notification.permission === 'granted';
        if (p.subscribed) api('POST', '/push/subscribe', { subscription: sub.toJSON() }).catch(() => {});
      } catch (e) { /* ignore */ }
    }
    state.push = p;
    renderDevicePanel();
  }

  async function enablePush() {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        toast('Benachrichtigungen wurden nicht erlaubt.');
        refreshPush();
        return;
      }
      const { key } = await api('GET', '/push/key');
      let sub = await swReg.pushManager.getSubscription();
      if (!sub) sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
      await api('POST', '/push/subscribe', { subscription: sub.toJSON() });
      toast('Benachrichtigungen sind jetzt eingeschaltet.');
    } catch (e) {
      toast('Benachrichtigungen konnten nicht eingeschaltet werden.');
    }
    refreshPush();
  }

  async function installApp() {
    const ev = state.installPrompt;
    if (!ev) return;
    ev.prompt();
    try { await ev.userChoice; } catch (e) { /* ignore */ }
    state.installPrompt = null;
    renderDevicePanel();
  }

  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installPrompt = e; renderDevicePanel(); });
  window.addEventListener('appinstalled', () => { state.installPrompt = null; renderDevicePanel(); });

  function deviceRow(text, buttons) {
    const row = el('div', 'device-row');
    row.append(el('p', '', text));
    if (buttons && buttons.length) {
      const box = el('div', 'actions');
      buttons.forEach(([label, cls, fn, icon]) => {
        const b = el('button', `btn ${cls || ''}`);
        b.type = 'button';
        if (icon) b.append(svgIcon(icon));
        b.append(document.createTextNode(label));
        b.addEventListener('click', fn);
        box.append(b);
      });
      row.append(box);
    }
    return row;
  }

  function renderDevicePanel() {
    if (!state.me) return;
    const rows = [];
    const f = state.features;

    if (!isStandalone() && !hideInstall()) {
      const dismiss = ['Ausblenden', 'btn-small', () => {
        try { localStorage.setItem('hideInstall', '1'); } catch (e) { /* ignore */ }
        renderDevicePanel();
      }];
      if (state.installPrompt) {
        rows.push(deviceRow('Lege den Chat als App auf dein Gerät. Dann ist er immer mit einem Tipp erreichbar.',
          [['Als App installieren', 'btn-primary', installApp, 'download'], dismiss]));
      } else if (isIOS()) {
        rows.push(deviceRow(
          `Tippe unten auf „Teilen“ und dann auf „Zum Home-Bildschirm“. Dann liegt der Chat als App auf deinem Gerät${f.web_push ? ' und du kannst Benachrichtigungen einschalten' : ''}.`,
          [dismiss],
        ));
      }
    }

    if (f.web_push && state.push.supported) {
      if (state.push.permission === 'denied') {
        rows.push(deviceRow('Benachrichtigungen sind in den Einstellungen deines Browsers gesperrt. Erlaube sie dort, um sie einzuschalten.'));
      } else if (!state.push.subscribed) {
        rows.push(deviceRow('Lass dich auf diesem Gerät melden, wenn eine neue Nachricht kommt.',
          [['Benachrichtigungen einschalten', 'btn-primary', enablePush, 'bell']]));
      }
    }

    els.deviceList.replaceChildren(...rows);
    els.devicePanel.hidden = rows.length === 0;
  }

  /* ------------------------------------------------------------ routing */
  function route() {
    const cid = decodeURIComponent(location.hash.slice(1));
    const ch = state.channels.find((c) => c.id === cid);
    if (ch) {
      showChat(ch);
    } else {
      if (cid) history.replaceState(null, '', location.pathname);
      showHome();
    }
  }

  function showHome() {
    leaveChat();
    els.chatView.hidden = true;
    els.homeView.hidden = false;
    els.backBtn.hidden = true;
    document.querySelector('.topbar').classList.remove('in-chat');
    els.subtitle.hidden = true;
    els.titleAvatars.hidden = true;
    els.title.textContent = siteName;
    renderHome();
    loadOverview().catch(() => {});
  }

  function showChat(ch) {
    if (state.current && state.current.id === ch.id) return;
    leaveChat();
    state.current = ch;
    state.messages = []; state.lastId = 0; state.lastDay = '';
    state.hasMore = false; state.loaded = false; state.stick = true;
    state.unseen = false; state.readSent = 0; state.receipts = {};
    setFocusMode(false);
    state.others = ch.participants.filter((p) => p !== state.me.id);

    els.homeView.hidden = true;
    els.chatView.hidden = false;
    els.backBtn.hidden = false;
    document.querySelector('.topbar').classList.add('in-chat');
    els.title.textContent = ch.name;
    // the other person's circle next to the title, only in chats of two (the title of a group already names everyone)
    els.titleAvatars.replaceChildren();
    avatarStack(state.others, 1, els.titleAvatars);
    els.titleAvatars.hidden = state.others.length !== 1;
    els.subtitle.textContent = `Mit ${joinNames(state.others.map(nameOf))}`;
    els.subtitle.hidden = false;
    els.msgList.replaceChildren();
    els.olderBtn.hidden = true;
    els.emptyNote.hidden = true;
    els.newBtn.hidden = true;

    initDraft(ch);
    pollChat();
  }

  function leaveChat() {
    const ch = state.current;
    if (!ch) return;
    stopDictation();
    cancelRecording();
    closeDrawing();
    stopSpeaking();
    setFocusMode(false);
    state.uploads.forEach((u) => { try { if (u.xhr) u.xhr.abort(); } catch (e) { /* ignore */ } });
    state.uploads = [];
    clearTimeout(state.syncTimer);
    const d = state.draft;
    state.current = null;
    state.draft = null;
    if (d && d.dirty) syncDraft(ch, d);
  }

  /* ------------------------------------------------------------ read aloud */
  let speakingBtn = null;

  function setSpeaking(btn, on) {
    btn.classList.toggle('speaking', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.querySelector('span').textContent = on ? 'Stopp' : 'Vorlesen';
    btn.replaceChild(svgIcon(on ? 'stop' : 'speaker'), btn.querySelector('svg'));
    if (on) speakingBtn = btn; else if (speakingBtn === btn) speakingBtn = null;
  }

  function stopSpeaking() {
    if (!canSpeak) return;
    window.speechSynthesis.cancel();
    if (speakingBtn) setSpeaking(speakingBtn, false);
  }

  /* --- voice choice: pick the best German voice the device offers --- */
  let germanVoice = null;

  function pickGermanVoice() {
    const voices = window.speechSynthesis.getVoices()
      .filter((v) => v.lang && v.lang.toLowerCase().replace('_', '-').startsWith('de'));
    if (!voices.length) return null;
    // Better voices first: neural/"natural" voices, then cloud voices, then the rest
    const score = (v) => {
      const n = v.name.toLowerCase();
      let s = 0;
      if (/natural|neural|online|premium|enhanced|erweitert/.test(n)) s += 100;
      if (/google/.test(n)) s += 50;                                       // Chrome/Android: Google Deutsch
      if (/anna|petra|markus|katja|conrad|amala|vicki/.test(n)) s += 30;   // common good German voices
      if (!v.localService) s += 20;                                        // cloud voices usually sound better
      if (/compact/.test(n)) s -= 50;                                      // iOS "compact" voices are the worst
      if (v.lang.toLowerCase().replace('_', '-') === 'de-de') s += 10;
      return s;
    };
    return voices.sort((a, b) => score(b) - score(a))[0];
  }

  if (canSpeak) {
    const refreshVoice = () => { germanVoice = pickGermanVoice(); };
    refreshVoice();
    window.speechSynthesis.addEventListener('voiceschanged', refreshVoice);
  }

  // Prepare text for speech: shorten links, add pauses at line breaks
  function speechText(raw) {
    return raw
      .replace(/https?:\/\/\S+/g, ' (Link) ')
      .replace(/\n{2,}/g, '. ')
      .replace(/\n/g, ', ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Split into sentence chunks: sounds more natural and avoids Chrome cutting off long texts
  function chunkSentences(text) {
    const parts = text.match(/[^.!?…]+[.!?…]*\s*/g) || [text];
    const chunks = [];
    let cur = '';
    for (const p of parts) {
      if ((cur + p).length > 200 && cur) { chunks.push(cur.trim()); cur = p; } else cur += p;
    }
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  }

  function speak(m, btn) {
    if (speakingBtn === btn) { stopSpeaking(); return; }
    stopSpeaking();
    const intro = m.sender === state.me.id ? '' : `${nameOf(m.sender)} schreibt. `;
    const chunks = chunkSentences(intro + speechText(m.text));
    if (!germanVoice) germanVoice = pickGermanVoice();
    setSpeaking(btn, true);
    chunks.forEach((c, i) => {
      const u = new SpeechSynthesisUtterance(c);
      u.lang = 'de-DE';
      u.rate = 1;        // default tempo sounds most natural
      u.pitch = 1;
      if (germanVoice) u.voice = germanVoice;
      if (i === chunks.length - 1) {
        u.onend = () => setSpeaking(btn, false);
      }
      u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled') setSpeaking(btn, false); };
      window.speechSynthesis.speak(u);
    });
  }

  /* ------------------------------------------------------------ messages */
  function renderText(container, text) {
    const re = /https?:\/\/[^\s<]+[^\s<.,;:!?)\]}'"]/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) container.append(document.createTextNode(text.slice(last, m.index)));
      const a = el('a', '', m[0]);
      a.href = m[0]; a.target = '_blank'; a.rel = 'noopener noreferrer';
      container.append(a);
      last = m.index + m[0].length;
    }
    if (last < text.length) container.append(document.createTextNode(text.slice(last)));
  }

  function attachmentEl(a) {
    if (a.deleted) {
      return el('div', 'deleted-note', `„${a.name}“ wurde automatisch gelöscht, weil sie schon sehr alt war.`);
    }
    if (a.image) {
      const btn = el('button', 'photo');
      btn.type = 'button';
      btn.setAttribute('aria-label', `Foto vergrößern: ${a.name}`);
      const img = el('img');
      img.src = fileUrl(a.id); img.alt = a.name; img.loading = 'lazy';
      img.addEventListener('load', () => { if (state.stick) scrollToBottom(); });
      btn.append(img);
      btn.addEventListener('click', () => openLightbox(a));
      return btn;
    }
    if (a.audio) {
      const box = el('div', 'voice-box');
      box.append(el('div', 'voice-label', a.name.startsWith('Sprachnachricht') ? 'Sprachnachricht' : a.name));
      const au = el('audio', 'voice');
      au.controls = true; au.preload = 'none'; au.src = fileUrl(a.id);
      box.append(au);
      return box;
    }
    const card = el('a', 'file-card');
    card.href = fileUrl(a.id);
    card.setAttribute('download', a.name);
    const meta = el('span', 'meta');
    meta.append(el('span', 'name', a.name), el('span', 'sub', `${formatSize(a.size)} · Tippen zum Speichern`));
    card.append(svgIcon('file'), meta, svgIcon('download'));
    return card;
  }

  // "Gesendet" -> "Zugestellt" -> "Gelesen"
  function receiptInfo(id) {
    const r = state.receipts;
    const others = state.others;
    const readers = others.filter((p) => r[p] && r[p].read >= id);
    const reached = others.filter((p) => r[p] && Math.max(r[p].delivered, r[p].read) >= id);
    const names = (list) => joinNames(list.map((p) => firstName(nameOf(p))));
    if (others.length && readers.length === others.length) return { level: 'read', text: others.length === 1 ? 'Gelesen' : 'Von allen gelesen' };
    if (readers.length) return { level: 'read', text: `Gelesen von ${names(readers)}` };
    if (others.length && reached.length === others.length) return { level: 'delivered', text: 'Zugestellt' };
    if (reached.length) return { level: 'delivered', text: `Zugestellt an ${names(reached)}` };
    return { level: 'sent', text: 'Gesendet' };
  }

  function fillReceipt(span, id) {
    const info = receiptInfo(id);
    span.className = `receipt ${info.level}`;
    span.replaceChildren(svgIcon(info.level === 'sent' ? 'check' : 'check2'), document.createTextNode(info.text));
  }

  function updateReceipts() {
    if (!state.features.read_receipts) return;
    els.msgList.querySelectorAll('.receipt[data-id]').forEach((span) => fillReceipt(span, Number(span.dataset.id)));
  }

  function messageEl(m) {
    const mine = m.sender === state.me.id;
    const row = el('article', `msg ${mine ? 'mine' : 'theirs'}`);
    if (!mine) row.append(avatar(m.sender));
    const bubble = el('div', 'bubble');
    if (!mine) bubble.append(el('div', 'who', nameOf(m.sender)));
    if (m.text) {
      const t = el('div', 'text');
      renderText(t, m.text);
      if (m.kind === 'chess' && state.features.chess && state.others.length === 1) { // öffnet das Brett, siehe chess.js
        bubble.classList.add('chess-move');
        t.setAttribute('role', 'button');
        t.tabIndex = 0;
      }
      bubble.append(t);
    }
    m.attachments.forEach((a) => bubble.append(attachmentEl(a)));

    const meta = el('div', 'meta-row');
    const chessMove = m.kind === 'chess'; // Schachzüge werden nicht vorgelesen
    if (m.text && !chessMove && state.features.read_aloud && canSpeak) {
      const sp = el('button', 'speak');
      sp.type = 'button';
      sp.setAttribute('aria-pressed', 'false');
      sp.append(svgIcon('speaker'), el('span', '', 'Vorlesen'));
      sp.addEventListener('click', () => speak(m, sp));
      meta.append(sp);
    }
    const time = el('div', 'time');
    time.append(document.createTextNode(timeLabel(m.ts)));
    if (mine && state.features.read_receipts) {
      const rc = el('span');
      rc.dataset.id = String(m.id);
      fillReceipt(rc, m.id);
      time.append(rc);
    }
    meta.append(time);
    bubble.append(meta);
    row.append(bubble);
    return row;
  }

  function buildFragment(list, startDay) {
    const frag = document.createDocumentFragment();
    let day = startDay;
    for (const m of list) {
      const k = dayKey(m.ts);
      if (k !== day) { frag.append(el('div', 'day', dayLabel(m.ts))); day = k; }
      frag.append(messageEl(m));
    }
    return { frag, day };
  }

  function renderList(messages) {
    state.messages = messages;
    state.lastId = messages.length ? messages[messages.length - 1].id : 0;
    const { frag, day } = buildFragment(messages, '');
    state.lastDay = day;
    els.msgList.replaceChildren(frag);
    els.emptyNote.hidden = messages.length > 0;
  }

  function appendMessages(list) {
    const fresh = list.filter((m) => m.id > state.lastId);
    if (!fresh.length) return false;
    const { frag, day } = buildFragment(fresh, state.lastDay);
    state.lastDay = day;
    els.msgList.append(frag);
    state.messages.push(...fresh);
    state.lastId = fresh[fresh.length - 1].id;
    els.emptyNote.hidden = true;
    return true;
  }

  const scrollToBottom = () => { els.messages.scrollTop = els.messages.scrollHeight; };

  /* Small displays: while writing, the history folds into one slim bar so the text field gets the room. */
  const compactMQ = window.matchMedia('(max-width: 639px), (max-height: 520px)');

  function updateHistoryBar() {
    const last = state.messages[state.messages.length - 1];
    if (!last) {
      els.hbWho.textContent = '';
      els.hbText.textContent = 'Noch keine Nachrichten';
    } else {
      const a = last.attachments[0];
      const what = (last.text || '').replace(/\s+/g, ' ').trim()
        || (a ? (a.audio ? 'Sprachnachricht' : (a.image ? 'Foto' : 'Datei')) : '');
      els.hbWho.textContent = `${last.sender === state.me.id ? 'Du' : firstName(nameOf(last.sender))}:`;
      els.hbText.textContent = what;
    }
    els.hbNew.hidden = state.hbNew === 0;
    els.hbNew.textContent = state.hbNew === 1 ? '1 neue' : `${state.hbNew} neue`;
    els.historyBar.setAttribute('aria-label', state.hbNew ? `Verlauf anzeigen, ${els.hbNew.textContent}` : 'Verlauf anzeigen');
  }

  function setFocusMode(on) {
    if (on && !compactMQ.matches) return;
    if (state.focusMode === on) return;
    state.focusMode = on;
    state.hbNew = 0;
    els.chatView.classList.toggle('focus-input', on);
    els.historyBar.hidden = !on;
    els.historyBar.setAttribute('aria-expanded', String(!on));
    if (on) {
      updateHistoryBar();
    } else {
      scrollToBottom();
      state.stick = true;
      els.newBtn.hidden = true;
      markRead();
    }
  }

  // Safari verkleinert die Seite nicht, wenn die Tastatur erscheint: Höhe an den sichtbaren Bereich anpassen
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      if (vv.scale > 1.01) return; // beim Zoomen nichts ändern
      const root = document.documentElement;
      const open = window.innerHeight - vv.height > 120;
      root.classList.toggle('kbd', open);
      root.classList.toggle('kbd-low', open && vv.height < 520);
      if (open) {
        root.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
        window.scrollTo(0, 0);
      } else root.style.removeProperty('--app-h');
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }

  els.messages.addEventListener('scroll', () => {
    const m = els.messages;
    state.stick = m.scrollHeight - m.scrollTop - m.clientHeight < 100;
    if (state.stick) {
      els.newBtn.hidden = true;
      if (state.unseen) { state.unseen = false; markRead(); }
    }
  });
  els.newBtn.addEventListener('click', () => { scrollToBottom(); });
  // Wer unten ist, bleibt unten, auch wenn Inhalte nachträglich wachsen oder das Fenster kleiner wird
  if (window.ResizeObserver) {
    const keepAtEnd = new ResizeObserver(() => { if (state.stick) scrollToBottom(); });
    keepAtEnd.observe(els.messages);
    keepAtEnd.observe(els.msgList);
  }

  async function loadInitial(ch) {
    const res = await api('GET', `/channels/${ch.id}/messages`);
    if (state.current !== ch) return;
    state.loaded = true;
    state.hasMore = res.has_more;
    state.receipts = res.receipts || {};
    renderList(res.messages);
    els.olderBtn.hidden = !state.hasMore;
    scrollToBottom();
    state.stick = true;
    markRead();
  }

  async function loadOlder() {
    const ch = state.current;
    if (!ch || !state.messages.length) return;
    els.olderBtn.disabled = true;
    try {
      const res = await api('GET', `/channels/${ch.id}/messages?before=${state.messages[0].id}`);
      if (state.current !== ch) return;
      const box = els.messages;
      const prevHeight = box.scrollHeight;
      const prevTop = box.scrollTop;
      const all = res.messages.concat(state.messages);
      const lastId = state.lastId;
      renderList(all);
      state.lastId = lastId;
      box.scrollTop = prevTop + (box.scrollHeight - prevHeight);
      state.hasMore = res.has_more;
      els.olderBtn.hidden = !state.hasMore;
    } catch (e) {
      toast(e.message);
    } finally {
      els.olderBtn.disabled = false;
    }
  }
  els.olderBtn.addEventListener('click', loadOlder);

  async function pollChat() {
    const ch = state.current;
    if (!ch || state.polling) return;
    state.polling = true;
    try {
      if (!state.loaded) {
        await loadInitial(ch);
      } else {
        const res = await api('GET', `/channels/${ch.id}/messages?after=${state.lastId}`);
        if (state.current !== ch) return;
        state.receipts = res.receipts || {};
        if (res.messages.length) onNewMessages(res.messages);
        updateReceipts();
      }
    } catch (e) { /* offline: try again on next tick */ } finally {
      state.polling = false;
    }
  }

  function onNewMessages(list) {
    const wasStick = state.stick;
    if (!appendMessages(list)) return;
    if (state.focusMode) {                      // history is folded: only update the slim bar
      state.hbNew += list.filter((m) => m.sender !== state.me.id).length;
      updateHistoryBar();
      return;
    }
    if (wasStick) {
      scrollToBottom();
      markRead();
    } else if (list.some((m) => m.sender !== state.me.id)) {
      state.unseen = true;
      els.newBtn.hidden = false;
    }
  }

  function markRead() {
    const ch = state.current;
    if (!ch || document.hidden || state.focusMode || state.lastId <= state.readSent) return;
    const id = state.lastId;
    state.readSent = id;
    api('POST', `/channels/${ch.id}/read`, { last_id: id }).catch(() => { state.readSent = 0; });
  }

  /* ------------------------------------------------------------ lightbox */
  function openLightbox(a) {
    els.lbImg.src = fileUrl(a.id);
    els.lbImg.alt = a.name;
    els.lbDownload.href = fileUrl(a.id);
    els.lbDownload.setAttribute('download', a.name);
    els.lightbox.hidden = false;
    els.lbClose.focus();
  }
  function closeLightbox() { els.lightbox.hidden = true; els.lbImg.removeAttribute('src'); }
  els.lbClose.addEventListener('click', closeLightbox);
  els.lightbox.addEventListener('click', (e) => { if (e.target === els.lightbox) closeLightbox(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !els.lightbox.hidden) closeLightbox(); });

  /* ------------------------------------------------------------ drafts */
  const emptyDraft = () => ({ text: '', attachments: [], client_id: null, dirty: false, queued: false, rev: 0, dead: false });
  const draftKey = (cid) => `draft:${token.slice(0, 10)}:${cid}`;

  function loadLocalDraft(cid) {
    try {
      const raw = localStorage.getItem(draftKey(cid));
      return raw ? Object.assign(emptyDraft(), JSON.parse(raw), { dead: false }) : null;
    } catch (e) { return null; }
  }
  function saveLocal(cid, d) {
    try {
      const empty = !d.text.trim() && !d.attachments.length;
      if (empty && !d.queued) localStorage.removeItem(draftKey(cid));
      else localStorage.setItem(draftKey(cid), JSON.stringify(d, (k, v) => (k === 'syncing' || k === 'dead' ? undefined : v)));
    } catch (e) { /* storage unavailable */ }
  }
  function removeLocal(cid) { try { localStorage.removeItem(draftKey(cid)); } catch (e) { /* ignore */ } }

  function setDraftStatus(kind) {
    const s = els.draftStatus;
    s.className = 'draft-status';
    if (state.listening) { s.textContent = 'Ich höre zu … Sprich jetzt.'; s.classList.add('listening'); return; }
    if (kind === 'saved') s.textContent = 'Entwurf gespeichert';
    else if (kind === 'saving') s.textContent = 'Entwurf wird gespeichert …';
    else if (kind === 'local') { s.textContent = 'Entwurf ist auf diesem Gerät gesichert und wird gespeichert, sobald die Verbindung wieder da ist.'; s.classList.add('local'); }
    else s.textContent = '';
  }

  async function initDraft(ch) {
    const local = loadLocalDraft(ch.id);
    state.draft = local || emptyDraft();
    state.typed = false;
    applyDraftToUI();
    if (state.draft.dirty) scheduleSync();
    try {
      const res = await api('GET', `/channels/${ch.id}/draft`);
      if (state.current !== ch) return;
      const d = state.draft;
      if (d.dirty || d.queued || state.typed) return;
      const s = res.draft;
      if (s) {
        d.text = s.text; d.attachments = s.attachments;
      } else {
        d.text = ''; d.attachments = [];
      }
      saveLocal(ch.id, d);
      applyDraftToUI();
    } catch (e) { /* offline: local draft stays */ }
  }

  function applyDraftToUI() {
    const d = state.draft;
    els.text.value = d.text;
    autosize();
    renderChips();
    updateComposerState();
    setDraftStatus(d.text || d.attachments.length ? (d.dirty ? 'local' : 'saved') : '');
    if (d.dirty && !state.sending) setDraftStatus('saving');
  }

  function scheduleSync() {
    clearTimeout(state.syncTimer);
    const ch = state.current, d = state.draft;
    if (!ch || !d) return;
    state.syncTimer = setTimeout(() => syncDraft(ch, d), 1200);
  }

  function syncDraft(ch, d) {
    if (!ch || !d || d.dead || !d.dirty) return Promise.resolve();
    const rev = d.rev;
    const show = (k) => { if (state.draft === d) setDraftStatus(k); };
    show('saving');
    d.syncing = (async () => {
      try {
        await api('PUT', `/channels/${ch.id}/draft`, { text: d.text, attachments: d.attachments.map((a) => a.id) });
        if (d.rev === rev) { d.dirty = false; saveLocal(ch.id, d); }
        show('saved');
      } catch (e) {
        show('local');
        if (!d.dead && e.retryable !== false) {
          clearTimeout(state.syncTimer);
          state.syncTimer = setTimeout(() => syncDraft(ch, d), 8000);
        }
      } finally {
        d.syncing = null;
      }
    })();
    return d.syncing;
  }

  function touchDraft() {
    const ch = state.current, d = state.draft;
    if (!ch || !d) return;
    d.rev += 1;
    d.dirty = true;
    saveLocal(ch.id, d);
    scheduleSync();
    setDraftStatus('saving');
  }

  function autosize() {
    const t = els.text;
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight + 4, window.innerHeight * 0.4)}px`;
  }

  els.text.addEventListener('input', () => {
    if (!state.draft) return;
    state.typed = true;
    state.draft.text = els.text.value;
    autosize();
    touchDraft();
  });
  els.text.addEventListener('focus', () => setFocusMode(true));
  els.historyBar.addEventListener('click', () => { els.text.blur(); setFocusMode(false); });
  const onCompactChange = (e) => { if (!e.matches) setFocusMode(false); };
  if (compactMQ.addEventListener) compactMQ.addEventListener('change', onCompactChange); else compactMQ.addListener(onCompactChange);
  els.text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendNow(); }
  });

  /* ------------------------------------------------------------ attachments */
  function renderChips() {
    const nodes = [];
    const d = state.draft;
    if (d) d.attachments.forEach((a) => nodes.push(chipEl({ att: a })));
    state.uploads.forEach((u) => nodes.push(chipEl({ upload: u })));
    els.chips.replaceChildren(...nodes);
    els.chips.hidden = nodes.length === 0;
  }

  function chipEl({ att, upload }) {
    const chip = el('div', 'chip');
    const thumb = el('span', 'thumb');
    const info = el('span', 'info');
    const label = (att ? att.name : upload.name);
    info.append(el('span', 'name', label.startsWith('Sprachnachricht') ? 'Sprachnachricht' : label));
    const locked = state.draft && state.draft.queued;

    if (att) {
      if (att.image) {
        const img = el('img'); img.src = fileUrl(att.id); img.alt = '';
        thumb.append(img);
      } else thumb.append(svgIcon(att.audio ? 'rec' : 'file'));
      if (att.audio) {
        info.classList.add('audio');
        const au = el('audio');
        au.controls = true; au.preload = 'metadata'; au.src = fileUrl(att.id);
        info.append(au);
      } else {
        info.append(el('span', 'sub', formatSize(att.size)));
      }
      const rm = el('button', 'chip-btn');
      rm.type = 'button'; rm.disabled = !!locked;
      rm.setAttribute('aria-label', `Anhang entfernen: ${att.name}`);
      rm.append(svgIcon('x'));
      rm.addEventListener('click', () => removeAttachment(att));
      chip.append(thumb, info, rm);
    } else {
      thumb.append(svgIcon(upload.voice ? 'rec' : (/\.(jpe?g|png|gif|webp|heic)$/i.test(upload.name) ? 'photo' : 'file')));
      if (upload.status === 'uploading') {
        info.append(el('span', 'sub', 'Wird hochgeladen …'));
        const bar = el('span', 'bar'); const fill = el('i');
        fill.style.width = `${Math.round(upload.progress * 100)}%`;
        bar.append(fill); info.append(bar);
        upload.barEl = fill;
      } else {
        chip.classList.add('error');
        info.append(el('span', 'sub', upload.error));
      }
      chip.append(thumb, info);
      if (upload.status === 'error') {
        const retry = el('button', 'chip-btn');
        retry.type = 'button'; retry.setAttribute('aria-label', `Noch einmal versuchen: ${upload.name}`);
        retry.append(svgIcon('retry'));
        retry.addEventListener('click', () => runUpload(upload));
        chip.append(retry);
      }
      const cancel = el('button', 'chip-btn');
      cancel.type = 'button'; cancel.setAttribute('aria-label', `Abbrechen: ${upload.name}`);
      cancel.append(svgIcon('x'));
      cancel.addEventListener('click', () => {
        try { if (upload.xhr) upload.xhr.abort(); } catch (e) { /* ignore */ }
        state.uploads = state.uploads.filter((x) => x !== upload);
        renderChips();
      });
      chip.append(cancel);
    }
    return chip;
  }

  function removeAttachment(att) {
    const d = state.draft;
    if (!d) return;
    d.attachments = d.attachments.filter((a) => a.id !== att.id);
    touchDraft();
    renderChips();
    api('DELETE', `/attachments/${att.id}`).catch(() => {});
  }

  async function prepareFile(file) {
    // Big phone photos are shrunk first so that they upload quickly on slow connections.
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.2 * 1024 * 1024) return file;
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const scale = Math.min(1, 1920 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
      if (blob && blob.size < file.size) {
        return new File([blob], `${file.name.replace(/\.\w+$/, '')}.jpg`, { type: 'image/jpeg' });
      }
    } catch (e) { /* use the original */ }
    return file;
  }

  function addFiles(fileList, opts = {}) {
    const files = Array.from(fileList || []);
    if (!files.length || !state.current || !state.draft) return;
    for (const file of files) {
      if (file.size > maxUploadMb * 1024 * 1024) {
        toast(`„${file.name}“ ist zu groß. Erlaubt sind höchstens ${maxUploadMb} MB.`);
        continue;
      }
      if (state.draft.attachments.length + state.uploads.length >= 10) {
        toast('Es sind höchstens 10 Anhänge pro Nachricht möglich.');
        break;
      }
      const u = { file, name: file.name, voice: !!opts.voice, progress: 0, status: 'uploading', xhr: null, error: '', barEl: null };
      state.uploads.push(u);
      runUpload(u);
    }
    renderChips();
  }

  async function runUpload(u) {
    const ch = state.current, d = state.draft;
    if (!ch || !d) return;
    u.status = 'uploading'; u.progress = 0; u.error = '';
    renderChips();
    const prepared = u.voice ? u.file : await prepareFile(u.file);
    if (!state.uploads.includes(u)) return; // cancelled meanwhile
    const form = new FormData();
    form.append('file', prepared, prepared.name);
    if (u.voice) form.append('voice', '1');
    const xhr = new XMLHttpRequest();
    u.xhr = xhr;
    xhr.open('POST', `${API}/channels/${ch.id}/upload`);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      u.progress = e.loaded / e.total;
      if (u.barEl) u.barEl.style.width = `${Math.round(u.progress * 100)}%`;
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300 && data && data.attachment) {
        state.uploads = state.uploads.filter((x) => x !== u);
        if (state.draft === d && !d.dead) {
          d.attachments.push(data.attachment);
          touchDraft();
        }
      } else {
        u.status = 'error';
        u.error = (data && data.error) || 'Das Hochladen hat nicht geklappt.';
      }
      if (state.draft === d) renderChips();
    };
    xhr.onerror = () => {
      u.status = 'error';
      u.error = 'Keine Verbindung. Bitte noch einmal versuchen.';
      if (state.draft === d) renderChips();
    };
    xhr.send(form);
  }

  els.fileBtn.addEventListener('click', () => els.fileInput.click());
  [els.photoInput, els.cameraInput, els.fileInput].forEach((inp) => inp.addEventListener('change', () => {
    addFiles(inp.files);
    inp.value = '';
  }));

  /* ------------------------------------------------------------ voice messages (audio recording) */
  const MAX_RECORD_SECONDS = 300;

  async function startRecording() {
    if (!canRecord) { toast('Aufnehmen wird in diesem Browser nicht unterstützt.'); return; }
    if (state.recording || !state.current) return;
    stopDictation();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      toast(e && e.name === 'NotFoundError'
        ? 'Es wurde kein Mikrofon gefunden.'
        : 'Das Mikrofon ist nicht erlaubt. Bitte erlaube den Zugriff in den Einstellungen des Browsers.');
      return;
    }
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
      .find((t) => window.MediaRecorder.isTypeSupported && window.MediaRecorder.isTypeSupported(t)) || '';
    let recorder;
    try {
      recorder = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      toast('Aufnehmen hat nicht geklappt.');
      return;
    }
    const rec = { recorder, stream, chunks: [], cancelled: false, ch: state.current, started: Date.now(), timer: null };
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(rec.timer);
      if (state.recording === rec) state.recording = null;
      els.recBar.hidden = true;
      updateComposerState();
      if (rec.cancelled || !rec.chunks.length || state.current !== rec.ch) return;
      const mime = (recorder.mimeType || type || 'audio/webm');
      const blob = new Blob(rec.chunks, { type: mime });
      const ext = /mp4/.test(mime) ? 'm4a' : (/ogg/.test(mime) ? 'ogg' : 'webm');
      addFiles([new File([blob], `Sprachnachricht.${ext}`, { type: mime })], { voice: true });
    };
    state.recording = rec;
    recorder.start();
    els.recTime.textContent = '0:00';
    els.recBar.hidden = false;
    updateComposerState();
    rec.timer = setInterval(() => {
      const s = Math.floor((Date.now() - rec.started) / 1000);
      els.recTime.textContent = clock(s);
      if (s >= MAX_RECORD_SECONDS) finishRecording();
    }, 250);
  }

  function finishRecording() {
    const rec = state.recording;
    if (rec && rec.recorder.state !== 'inactive') rec.recorder.stop();
  }

  function cancelRecording() {
    const rec = state.recording;
    if (!rec) return;
    rec.cancelled = true;
    if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    else { rec.stream.getTracks().forEach((t) => t.stop()); clearInterval(rec.timer); state.recording = null; els.recBar.hidden = true; }
  }

  els.voiceBtn.addEventListener('click', startRecording);
  els.recStop.addEventListener('click', finishRecording);
  els.recCancel.addEventListener('click', cancelRecording);

  /* ------------------------------------------------------------ drawing */
  const DRAW_COLORS = [
    ['Schwarz', '#1A1A1A'], ['Rot', '#D62828'], ['Orange', '#F77F00'], ['Gelb', '#F6C000'],
    ['Grün', '#2E9E4F'], ['Blau', '#1D5FBF'], ['Violett', '#7B4AA8'], ['Braun', '#8B5A2B'],
  ];
  const DRAW_SIZES = { s: 5, m: 12, l: 26 };   // in canvas pixels (the canvas is 900x1200 or 1200x900)
  const draw = { open: false, W: 0, H: 0, strokes: [], cur: null, color: DRAW_COLORS[0][1], size: 'm', erase: false, ctx: null };

  function paintStroke(ctx, s) {
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = s.size;
    if (s.pts.length === 1) {
      ctx.beginPath(); ctx.arc(s.pts[0].x, s.pts[0].y, s.size / 2, 0, Math.PI * 2); ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(s.pts[0].x, s.pts[0].y);
    for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i].x, s.pts[i].y);
    ctx.stroke();
  }

  function redrawAll() {
    const ctx = draw.ctx;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, draw.W, draw.H);
    draw.strokes.forEach((s) => paintStroke(ctx, s));
    els.drawUndo.disabled = els.drawClear.disabled = draw.strokes.length === 0;
  }

  function fitCanvas() {
    const r = els.drawArea.getBoundingClientRect();
    const pad = 16;
    const k = Math.min((r.width - pad) / draw.W, (r.height - pad) / draw.H);
    if (!(k > 0)) return;
    els.drawCanvas.style.width = `${Math.floor(draw.W * k)}px`;
    els.drawCanvas.style.height = `${Math.floor(draw.H * k)}px`;
  }

  function updateDrawTools() {
    els.drawColors.querySelectorAll('.swatch').forEach((b) => b.setAttribute('aria-checked', String(!draw.erase && b.dataset.color === draw.color)));
    els.drawSizes.querySelectorAll('.size').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.size === draw.size)));
    els.drawEraser.setAttribute('aria-pressed', String(draw.erase));
  }

  function buildSwatches() {
    if (els.drawColors.children.length) return;
    DRAW_COLORS.forEach(([name, hex]) => {
      const b = el('button', 'swatch');
      b.type = 'button'; b.dataset.color = hex;
      b.setAttribute('role', 'radio'); b.setAttribute('aria-label', name); b.title = name;
      b.style.background = hex;
      b.addEventListener('click', () => { draw.color = hex; draw.erase = false; updateDrawTools(); });
      els.drawColors.append(b);
    });
  }

  function openDrawing() {
    if (!state.current || !state.draft || state.recording) return;
    const ctx = els.drawCanvas.getContext && els.drawCanvas.getContext('2d');
    if (!ctx) { toast('Zeichnen wird von diesem Browser nicht unterstützt.'); return; }
    stopDictation();
    const portrait = window.innerHeight >= window.innerWidth;
    draw.W = portrait ? 900 : 1200;
    draw.H = portrait ? 1200 : 900;
    els.drawCanvas.width = draw.W;
    els.drawCanvas.height = draw.H;
    draw.ctx = ctx; draw.strokes = []; draw.cur = null; draw.erase = false; draw.open = true;
    buildSwatches();
    els.drawPanel.hidden = false;
    fitCanvas();
    redrawAll();
    updateDrawTools();
    els.drawDone.focus();
  }

  function closeDrawing() {
    if (!draw.open) return;
    draw.open = false; draw.cur = null; draw.strokes = [];
    els.drawPanel.hidden = true;
  }

  function cancelDrawing() {
    if (draw.strokes.length && !confirm('Die Zeichnung verwerfen?')) return;
    closeDrawing();
  }

  async function finishDrawing() {
    if (!draw.strokes.length) { closeDrawing(); return; }
    const blob = await new Promise((r) => els.drawCanvas.toBlob(r, 'image/png'));
    closeDrawing();
    if (blob) addFiles([new File([blob], 'Zeichnung.png', { type: 'image/png' })]);
    else toast('Die Zeichnung konnte nicht gespeichert werden.');
  }

  function canvasPoint(e) {
    const r = els.drawCanvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * draw.W / r.width, y: (e.clientY - r.top) * draw.H / r.height };
  }

  els.drawCanvas.addEventListener('pointerdown', (e) => {
    if (!draw.open || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    try { els.drawCanvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const stroke = { color: draw.erase ? '#fff' : draw.color, size: DRAW_SIZES[draw.size] * (draw.erase ? 2 : 1), pts: [canvasPoint(e)] };
    draw.cur = stroke;
    draw.strokes.push(stroke);
    paintStroke(draw.ctx, stroke);
    els.drawUndo.disabled = els.drawClear.disabled = false;
  });
  els.drawCanvas.addEventListener('pointermove', (e) => {
    const s = draw.cur;
    if (!s) return;
    e.preventDefault();
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (events.length ? events : [e])) {
      const p = canvasPoint(ev);
      const prev = s.pts[s.pts.length - 1];
      if (Math.abs(p.x - prev.x) + Math.abs(p.y - prev.y) < 0.5) continue;
      s.pts.push(p);
      paintStroke(draw.ctx, { color: s.color, size: s.size, pts: [prev, p] });
    }
  });
  ['pointerup', 'pointercancel'].forEach((t) => els.drawCanvas.addEventListener(t, () => { draw.cur = null; }));

  els.drawSizes.querySelectorAll('.size').forEach((b) => b.addEventListener('click', () => { draw.size = b.dataset.size; updateDrawTools(); }));
  els.drawEraser.addEventListener('click', () => { draw.erase = !draw.erase; updateDrawTools(); });
  els.drawUndo.addEventListener('click', () => { draw.strokes.pop(); redrawAll(); });
  els.drawClear.addEventListener('click', () => {
    if (draw.strokes.length && confirm('Alles löschen und neu anfangen?')) { draw.strokes = []; redrawAll(); }
  });
  els.drawCancel.addEventListener('click', cancelDrawing);
  els.drawDone.addEventListener('click', finishDrawing);
  els.drawBtn.addEventListener('click', openDrawing);
  window.addEventListener('resize', () => { if (draw.open) fitCanvas(); });
  document.addEventListener('keydown', (e) => {
    if (!draw.open) return;
    if (e.key === 'Escape') cancelDrawing();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); draw.strokes.pop(); redrawAll(); }
  });

  /* ------------------------------------------------------------ photo: choice and camera */
  // "Foto" asks: take a new photo (own camera view) or pick from the gallery.
  // Without browser access to the camera (no HTTPS, no permission, no device) the phone's own camera app is used instead.
  const cam = { open: false, stream: null, facing: 'environment', blob: null, url: '', token: 0, resume: false };
  const canLiveCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.isSecureContext);

  function openPhotoChoice() {
    if (!state.current || !state.draft || state.recording) return;
    els.photoChoice.hidden = false;
    els.choiceCamera.focus();
  }
  function closePhotoChoice() {
    if (els.photoChoice.hidden) return;
    els.photoChoice.hidden = true;
    els.photoBtn.focus();
  }

  function setCamMode(mode, msg) {
    els.camPanel.dataset.mode = mode;
    els.camMsg.textContent = msg || '';
    els.camShutter.disabled = mode !== 'live';
  }

  function stopCamStream() {
    const s = cam.stream;
    cam.stream = null;
    if (s) s.getTracks().forEach((t) => { t.onended = null; try { t.stop(); } catch (e) { /* ignore */ } });
    els.camVideo.srcObject = null;
  }

  function clearCamShot() {
    if (cam.url) URL.revokeObjectURL(cam.url);
    cam.url = ''; cam.blob = null;
    els.camPreview.removeAttribute('src');
  }

  function camErrorText(e) {
    const n = e && e.name;
    let why = 'Die Kamera konnte nicht gestartet werden.';
    if (n === 'NotAllowedError' || n === 'SecurityError') why = 'Der Zugriff auf die Kamera ist nicht erlaubt.';
    else if (n === 'NotFoundError' || n === 'OverconstrainedError') why = 'Es wurde keine Kamera gefunden.';
    else if (n === 'NotReadableError' || n === 'AbortError') why = 'Die Kamera wird gerade von etwas anderem benutzt.';
    return `${why} Tippe unten auf den Knopf, dann öffnet sich stattdessen die Kamera deines Handys.`;
  }

  async function startCamera() {
    const my = ++cam.token;
    stopCamStream();
    clearCamShot();
    setCamMode('loading', 'Kamera wird gestartet …');
    let stream;
    try {
      const md = navigator.mediaDevices;
      try {
        stream = await md.getUserMedia({
          video: { facingMode: { ideal: cam.facing }, width: { ideal: 1920 }, height: { ideal: 1920 } }, audio: false,
        });
      } catch (e) {
        if (!e || e.name !== 'OverconstrainedError') throw e;
        stream = await md.getUserMedia({ video: true, audio: false });
      }
    } catch (e) {
      if (my !== cam.token || !cam.open) return;
      setCamMode('error', camErrorText(e));
      els.camApp.focus();
      return;
    }
    if (my !== cam.token || !cam.open) { stream.getTracks().forEach((t) => t.stop()); return; }
    cam.stream = stream;
    const track = stream.getVideoTracks()[0];
    const st = (track && track.getSettings && track.getSettings()) || {};
    if (st.facingMode) cam.facing = st.facingMode;
    els.camVideo.classList.toggle('mirror', cam.facing === 'user');   // selfie view is mirrored, the saved photo is not
    els.camVideo.srcObject = stream;
    try { await els.camVideo.play(); } catch (e) { /* autoplay attribute does the job */ }
    if (my !== cam.token || !cam.open) return;
    if (track) {
      track.onended = () => {
        if (cam.stream !== stream || !cam.open) return;
        stopCamStream();
        setCamMode('error', 'Die Kamera wurde unterbrochen. Tippe unten auf den Knopf, dann öffnet sich stattdessen die Kamera deines Handys.');
      };
    }
    setCamMode('live');
    els.camShutter.focus();
    navigator.mediaDevices.enumerateDevices()
      .then((list) => { if (cam.open) els.camSwitch.hidden = list.filter((d) => d.kind === 'videoinput').length < 2; })
      .catch(() => {});
  }

  function openCamera() {
    if (cam.open || !state.current || !state.draft || state.recording) return;
    stopDictation();
    cam.open = true; cam.resume = false;
    els.camSwitch.hidden = true;
    els.camPanel.hidden = false;
    startCamera();
  }

  function closeCamera() {
    if (!cam.open) return;
    cam.open = false; cam.resume = false; cam.token++;
    stopCamStream();
    clearCamShot();
    els.camPanel.hidden = true;
    els.camVideo.classList.remove('mirror');
  }

  async function takeCamPhoto() {
    const v = els.camVideo;
    if (!cam.stream || !v.videoWidth || !v.videoHeight) return;
    const k = Math.min(1, 2560 / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * k);
    c.height = Math.round(v.videoHeight * k);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
    if (!cam.open || !cam.stream) return;
    if (!blob) { els.camMsg.textContent = 'Das Foto konnte nicht gespeichert werden. Bitte noch einmal versuchen.'; return; }
    stopCamStream();                       // camera (and its light) off while looking at the result
    clearCamShot();
    cam.blob = blob;
    cam.url = URL.createObjectURL(blob);
    els.camPreview.src = cam.url;
    setCamMode('review');
    els.camUse.focus();
  }

  function useCamPhoto() {
    const blob = cam.blob;
    if (!blob) return;
    const d = new Date(), p = (n) => String(n).padStart(2, '0');
    const name = `Foto-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`;
    closeCamera();
    addFiles([new File([blob], name, { type: 'image/jpeg' })]);
  }

  function switchCamera() {
    cam.facing = cam.facing === 'user' ? 'environment' : 'user';
    startCamera();
  }

  els.photoBtn.addEventListener('click', openPhotoChoice);
  els.choiceCancel.addEventListener('click', closePhotoChoice);
  els.photoChoice.addEventListener('click', (e) => { if (e.target === els.photoChoice) closePhotoChoice(); });
  els.choiceGallery.addEventListener('click', () => {
    els.photoChoice.hidden = true;
    els.photoInput.click();
  });
  els.choiceCamera.addEventListener('click', () => {
    els.photoChoice.hidden = true;
    if (canLiveCamera) openCamera();
    else els.cameraInput.click();          // no browser camera access: the phone's camera app takes the photo
  });
  els.camApp.addEventListener('click', () => { closeCamera(); els.cameraInput.click(); });
  els.camCancel.addEventListener('click', () => { closeCamera(); els.photoBtn.focus(); });
  els.camShutter.addEventListener('click', takeCamPhoto);
  els.camSwitch.addEventListener('click', switchCamera);
  els.camRetake.addEventListener('click', startCamera);
  els.camUse.addEventListener('click', useCamPhoto);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (cam.open) { closeCamera(); els.photoBtn.focus(); } else closePhotoChoice();
  });
  // Release the camera when the page is hidden, take it up again when the person comes back.
  document.addEventListener('visibilitychange', () => {
    if (!cam.open) return;
    const mode = els.camPanel.dataset.mode;
    if (document.hidden) {
      if (mode === 'live' || mode === 'loading') { cam.resume = true; cam.token++; stopCamStream(); }
    } else if (cam.resume) {
      cam.resume = false;
      startCamera();
    }
  });
  window.addEventListener('pagehide', stopCamStream);

  /* ------------------------------------------------------------ speech to text (dictation) */
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

  function setListeningUI(on) {
    state.listening = on;
    els.micBtn.classList.toggle('listening', on);
    els.micBtn.setAttribute('aria-pressed', String(on));
    els.micLabel.textContent = on ? 'Fertig' : 'Diktieren';
    els.micIcon.replaceChildren();
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', on ? '#i-stop' : '#i-mic');
    els.micIcon.append(u);
    const d = state.draft;
    setDraftStatus(d && (d.text || d.attachments.length) ? (d.dirty ? 'saving' : 'saved') : '');
  }

  function startDictation() {
    if (!SpeechRec) {
      toast('Diktieren wird in diesem Browser nicht unterstützt. Bitte verwende Chrome, Edge oder Safari.');
      return;
    }
    const rec = new SpeechRec();
    rec.lang = 'de-DE';
    rec.interimResults = true;
    rec.continuous = true;
    const base = els.text.value;
    const sep = base && !/\s$/.test(base) ? ' ' : '';
    let finalText = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
      }
      const spoken = (finalText + interim).replace(/^\s+/, '');
      els.text.value = base + (spoken ? sep + spoken : '');
      els.text.dispatchEvent(new Event('input'));
      els.text.scrollTop = els.text.scrollHeight;
    };
    rec.onerror = (e) => {
      const msgs = {
        'not-allowed': 'Das Mikrofon ist nicht erlaubt. Bitte erlaube den Zugriff in den Einstellungen des Browsers.',
        'service-not-allowed': 'Das Mikrofon ist nicht erlaubt. Bitte erlaube den Zugriff in den Einstellungen des Browsers.',
        'no-speech': 'Ich habe nichts gehört. Bitte versuche es noch einmal.',
        'audio-capture': 'Es wurde kein Mikrofon gefunden.',
        network: 'Die Spracherkennung braucht eine Internetverbindung.',
      };
      if (e.error !== 'aborted') toast(msgs[e.error] || 'Das Diktieren hat nicht geklappt. Bitte versuche es noch einmal.');
    };
    rec.onend = () => { if (state.recognition === rec) { state.recognition = null; setListeningUI(false); } };
    try {
      rec.start();
      state.recognition = rec;
      setListeningUI(true);
    } catch (e) {
      toast('Das Diktieren konnte nicht gestartet werden.');
    }
  }

  function stopDictation() {
    const rec = state.recognition;
    if (!rec) return;
    state.recognition = null;
    try { rec.stop(); } catch (e) { /* ignore */ }
    setListeningUI(false);
  }

  els.micBtn.addEventListener('click', () => { if (state.listening) stopDictation(); else startDictation(); });

  /* ------------------------------------------------------------ sending */
  function updateComposerState() {
    const d = state.draft;
    const locked = !!(d && d.queued);
    const recording = !!state.recording;
    els.text.readOnly = locked;
    els.queued.hidden = !locked;
    [els.micBtn, els.voiceBtn, els.drawBtn, els.photoBtn, els.fileBtn].forEach((b) => { b.disabled = locked || recording; });
    els.sendBtn.disabled = state.sending || locked || recording;
    els.sendLabel.textContent = state.sending ? 'Sende …' : 'Senden';
  }

  async function sendNow(auto = false) {
    const ch = state.current, d = state.draft;
    if (!ch || !d || state.sending || state.recording) return;
    stopDictation();
    const text = els.text.value.trim();
    if (!text && !d.attachments.length) {
      if (!auto) toast('Bitte schreibe zuerst eine Nachricht.');
      return;
    }
    if (state.uploads.some((u) => u.status === 'uploading')) {
      if (!auto) toast('Bitte warte einen Moment, bis die Datei hochgeladen ist.');
      return;
    }
    if (state.uploads.some((u) => u.status === 'error')) {
      if (!auto) toast('Eine Datei konnte nicht hochgeladen werden. Bitte versuche es noch einmal oder entferne sie.');
      return;
    }
    d.text = els.text.value;
    d.client_id = d.client_id || uuid();
    saveLocal(ch.id, d);
    state.sending = true;
    updateComposerState();
    clearTimeout(state.syncTimer);
    if (d.syncing) { try { await d.syncing; } catch (e) { /* ignore */ } }
    try {
      const res = await api('POST', `/channels/${ch.id}/messages`, {
        text, attachments: d.attachments.map((a) => a.id), client_id: d.client_id,
      });
      d.dead = true;
      removeLocal(ch.id);
      if (state.draft === d && state.current === ch) {
        state.draft = emptyDraft();
        state.typed = false;
        applyDraftToUI();
        if (appendMessages([res.message])) { scrollToBottom(); state.stick = true; markRead(); updateHistoryBar(); }
        els.text.focus();
      }
    } catch (e) {
      if (state.draft !== d) return;
      if (e.retryable) {
        d.queued = true;
        saveLocal(ch.id, d);
      } else {
        d.queued = false;
        toast(e.message);
      }
    } finally {
      state.sending = false;
      if (state.draft) updateComposerState();
    }
  }

  els.composer.addEventListener('submit', (e) => { e.preventDefault(); sendNow(); });

  els.queuedCancel.addEventListener('click', () => {
    const d = state.draft;
    if (!d) return;
    d.queued = false;
    d.client_id = null;
    saveLocal(state.current.id, d);
    updateComposerState();
    els.text.focus();
  });

  // Retry automatically while a message is waiting to be sent.
  setInterval(() => { if (state.draft && state.draft.queued && !state.sending) sendNow(true); }, 8000);

  /* ------------------------------------------------------------ navigation & lifecycle */
  els.backBtn.addEventListener('click', () => {
    if (state.uploads.some((u) => u.status === 'uploading')
      && !confirm('Eine Datei wird noch hochgeladen. Trotzdem zurückgehen?')) return;
    location.hash = '';
  });

  els.fontDown.addEventListener('click', () => { if (fontLevel > 0) { fontLevel--; applyFont(); } });
  els.fontUp.addEventListener('click', () => { if (fontLevel < FONT_LEVELS.length - 1) { fontLevel++; applyFont(); } });

  window.addEventListener('hashchange', route);
  window.addEventListener('online', () => {
    setOnline(true);
    tick();
    if (state.current && state.draft && state.draft.dirty) syncDraft(state.current, state.draft);
  });
  window.addEventListener('offline', () => setOnline(false));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { stopSpeaking(); return; }
    tick();
    if (state.stick) markRead();
  });
  window.addEventListener('pagehide', stopSpeaking);

  function tick() {
    if (document.hidden) return;
    if (state.current) pollChat(); else loadOverview().catch(() => {});
  }

  async function init() {
    initFont();
    while (true) {
      try { await loadOverview(); break; } catch (e) { els.hello.textContent = 'Verbindung wird hergestellt …'; await sleep(4000); }
    }
    initServiceWorker();
    route();
    setInterval(tick, 4000);
  }
  init();
})();
