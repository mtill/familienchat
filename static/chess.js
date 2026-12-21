(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const btn = $('chessBtn'), panel = $('chessPanel'), boardEl = $('chessBoard');
  const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
  const NAME = { k: 'König', q: 'Dame', r: 'Turm', b: 'Läufer', n: 'Springer', p: 'Bauer' };
  let cid = '', s = null, sel = null, promo = null, busy = false, seq = 0, shown = '';

  const url = () => `/api/${document.body.dataset.token}/channels/${encodeURIComponent(cid)}/chess`;

  async function call(body) {
    const mine = ++seq, chat = cid;
    try {
      const res = await fetch(url(), body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { cache: 'no-store' });
      if (mine !== seq || chat !== cid) return;
      if (res.status === 404) { cid = ''; btn.hidden = true; close(); return; } // kein Schach hier: nicht weiter fragen
      if (!res.ok) throw new Error();
      const raw = await res.text();
      if (raw === shown) return; // nichts Neues: Brett nicht neu aufbauen
      shown = raw;
      const next = JSON.parse(raw);
      if (!s || next.game !== s.game || next.ply !== s.ply || !!next.over !== !!s.over) { sel = null; promo = null; }
      s = next;
      btn.hidden = false;
      render();
    } catch (e) {
      shown = '';
      if (!panel.hidden && mine === seq) $('chessStatus').textContent = 'Keine Verbindung. Bitte gleich noch einmal versuchen.';
    }
  }

  async function act(action, move) {
    if (busy) return;
    busy = true;
    await call({ action, move, game: s.game, ply: s.ply });
    busy = false;
  }

  function pieces() {
    const map = {};
    s.fen.split('/').forEach((row, i) => {
      let f = 0;
      for (const c of row) {
        if (c >= '1' && c <= '8') f += Number(c);
        else map['abcdefgh'[f++] + (8 - i)] = c;
      }
    });
    return map;
  }

  function status() {
    if (!s.game) return `Spiele eine Partie mit ${s.opponent}.`;
    if (s.over) {
      if (!s.over.winner) return 'Unentschieden.';
      const won = s.over.winner === s.color;
      if (s.over.reason === 'resign') return won ? `${s.opponent} hat aufgegeben. Du gewinnst!` : 'Du hast aufgegeben.';
      return `Schachmatt. ${won ? 'Du gewinnst!' : `${s.opponent} gewinnt.`}`;
    }
    const check = s.check ? 'Schach! ' : '';
    return check + (s.turn === s.color ? 'Du bist am Zug.' : `${s.opponent} ist am Zug.`);
  }

  function render() {
    const due = !!s.game && !s.over && s.turn === s.color;
    btn.classList.toggle('due', due);
    btn.setAttribute('aria-label', due ? 'Schach, du bist am Zug' : 'Schach');
    if (panel.hidden) return;
    $('chessStatus').textContent = status();
    $('chessSide').textContent = s.game ? `Du spielst ${s.color === 'w' ? 'Weiß' : 'Schwarz'}.` : '';
    $('chessNew').hidden = !!s.game && !s.over;
    $('chessResign').hidden = !s.game || !!s.over;
    $('chessPromo').hidden = !promo;
    boardEl.hidden = !s.game;
    if (!s.game) return;
    const map = pieces(), flip = s.color === 'b';
    const focused = document.activeElement && document.activeElement.dataset.sq;
    boardEl.replaceChildren();
    for (let i = 0; i < 64; i++) {
      const n = flip ? 63 - i : i;
      const file = n % 8, rank = 8 - Math.floor(n / 8), sq = 'abcdefgh'[file] + rank;
      const p = map[sq], b = document.createElement('button');
      b.type = 'button';
      b.dataset.sq = sq;
      b.className = (file + rank) % 2 ? 'dark' : 'light';
      if (s.last && [s.last.slice(0, 2), s.last.slice(2, 4)].includes(sq)) b.classList.add('last');
      if (sel === sq) b.classList.add('sel');
      if (sel && s.legal.some((m) => m.startsWith(sel + sq))) b.classList.add(p ? 'take' : 'dot');
      let label = sq;
      if (p) {
        const white = p === p.toUpperCase(), k = p.toLowerCase();
        const piece = document.createElement('span');
        piece.className = white ? 'w' : 'b';
        piece.textContent = GLYPH[k] + '\uFE0E';
        b.append(piece);
        label += `, ${NAME[k]} ${white ? 'weiß' : 'schwarz'}`;
        if (s.check && k === 'k' && (white ? 'w' : 'b') === s.turn) b.classList.add('checked');
      }
      b.setAttribute('aria-label', label);
      boardEl.append(b);
      if (focused === sq) b.focus();
    }
  }

  boardEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || busy || s.over || s.turn !== s.color) return;
    const sq = b.dataset.sq;
    const moves = sel ? s.legal.filter((m) => m.startsWith(sel + sq)) : [];
    promo = null;
    if (moves.length > 1) promo = sel + sq;
    else if (moves.length) { act('move', moves[0]); sel = null; }
    else sel = sel !== sq && s.legal.some((m) => m.startsWith(sq)) ? sq : null;
    render();
  });
  $('chessPromo').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && promo) { act('move', promo + b.dataset.p); promo = null; sel = null; render(); }
  });
  $('chessNew').addEventListener('click', () => act('new'));
  $('chessResign').addEventListener('click', () => { if (confirm('Wirklich aufgeben?')) act('resign'); });

  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    $('messages').scrollTop = $('messages').scrollHeight; // zurück zur neuesten Nachricht
  }
  btn.addEventListener('click', () => { panel.hidden = false; render(); call(); $('chessClose').focus(); });
  $('chessClose').addEventListener('click', () => { close(); btn.focus(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  // Zug-Nachrichten öffnen beim Antippen das Brett
  const list = $('msgList');
  list.addEventListener('click', (e) => {
    if (!btn.hidden && e.target.closest('.chess-move') && !e.target.closest('button, a')) btn.click();
  });
  list.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('.chess-move > .text')) { e.preventDefault(); e.target.click(); }
  });

  function route() {
    cid = decodeURIComponent(location.hash.slice(1));
    s = null; sel = null; promo = null; shown = ''; seq++;
    btn.hidden = true;
    close();
    if (cid) call();
  }
  window.addEventListener('hashchange', route);
  setInterval(() => { if (cid && !document.hidden && !busy) call(); }, 4000);
  route();
})();
