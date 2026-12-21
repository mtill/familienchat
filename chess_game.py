"""Schach für Chats mit genau zwei Personen. Die Regeln prüft python-chess."""
import threading
import time

import chess
from flask import abort, jsonify, request


NAMES = {1: "Bauer", 2: "Springer", 3: "Läufer", 4: "Turm", 5: "Dame", 6: "König"}


def is_draw(board):
    return (board.is_stalemate() or board.is_insufficient_material()
            or board.is_repetition(3) or board.halfmove_clock >= 100)


def describe(board, move):
    """Text für den Zug, bevor er auf dem Brett ausgeführt wird."""
    if board.is_castling(move):
        text = "Kurze Rochade" if board.is_kingside_castling(move) else "Lange Rochade"
    else:
        text = (f"{NAMES[board.piece_type_at(move.from_square)]} {chess.square_name(move.from_square)} "
                f"{'schlägt auf' if board.is_capture(move) else '→'} {chess.square_name(move.to_square)}")
        if move.promotion:
            text += f", wird {NAMES[move.promotion]}"
    after = board.copy()
    after.push(move)
    if after.is_checkmate():
        text += ". Schachmatt!"
    elif is_draw(after):
        text += ". Unentschieden."
    elif after.is_check():
        text += ". Schach!"
    return "♟ " + text


def register(app, connect, auth, channel_for, db, cfg, deliver, web_push):
    conn = connect()
    conn.execute("CREATE TABLE IF NOT EXISTS chess (channel TEXT PRIMARY KEY, game INTEGER NOT NULL,"
                 " white TEXT NOT NULL, moves TEXT NOT NULL DEFAULT '', resigned TEXT)")
    conn.commit()
    conn.close()

    def check(cid):
        uid = auth()
        ch = channel_for(uid, cid)
        if not cfg["features"]["chess"] or len(ch["participants"]) != 2:
            abort(404)
        return uid, next(p for p in ch["participants"] if p != uid)

    def load(cid):
        row = db().execute("SELECT * FROM chess WHERE channel=?", (cid,)).fetchone()
        board = chess.Board()
        for m in (row["moves"].split() if row else []):
            board.push_uci(m)
        return row, board

    def result(row, board):
        """None while the game runs, otherwise (winner colour or None, reason)."""
        if row["resigned"]:
            return ("b" if row["resigned"] == row["white"] else "w"), "resign"
        if board.is_checkmate():
            return ("b" if board.turn else "w"), "mate"
        if is_draw(board):
            return None, "draw"
        return None

    def state(uid, other, cid):
        row, board = load(cid)
        out = {"opponent": cfg["users"][other]["name"], "game": None}
        if row:
            end = result(row, board)
            out.update(
                game=row["game"], ply=len(board.move_stack), color="w" if row["white"] == uid else "b",
                turn="w" if board.turn else "b", fen=board.board_fen(), check=board.is_check(),
                last=board.peek().uci() if board.move_stack else None,
                legal=[] if end else [m.uci() for m in board.legal_moves],
                over={"winner": end[0], "reason": end[1]} if end else None)
        return jsonify(out)

    def tell(uid, other, cid, text, mid=None):
        user = cfg["users"][other]
        if web_push and user["push"]:
            payload = {"title": cfg["users"][uid]["name"], "body": text, "channel": cid,
                       "url": f"/u/{user['token']}#{cid}"}
            handled = (cid, mid) if mid and cfg["notify_digest_hours"] > 0 else None
            threading.Thread(target=deliver, args=(other, payload, None, handled), daemon=True).start()

    @app.get("/api/<token>/channels/<cid>/chess")
    def api_chess(token, cid):
        uid, other = check(cid)
        return state(uid, other, cid)

    @app.post("/api/<token>/channels/<cid>/chess")
    def api_chess_act(token, cid):
        uid, other = check(cid)
        data = request.get_json(silent=True) or {}
        d = db()
        d.execute("BEGIN IMMEDIATE")  # two devices must not move at the same time
        row, board = load(cid)
        running = bool(row) and not result(row, board)
        action, note, mid = data.get("action"), None, None
        stale = (row["game"] if row else None) != data.get("game")
        if not stale and action == "new" and not running:
            white = other if row and row["white"] == uid else uid  # colours alternate
            d.execute("REPLACE INTO chess(channel, game, white) VALUES (?,?,?)",
                      (cid, (row["game"] if row else 0) + 1, white))
            note = "Neues Schachspiel. Schau mal rein!"
        elif not stale and action == "resign" and running:
            d.execute("UPDATE chess SET resigned=? WHERE channel=?", (uid, cid))
            note = "Ich habe beim Schach aufgegeben."
        elif (not stale and action == "move" and running and data.get("ply") == len(board.move_stack)
              and (row["white"] == uid) == board.turn
              and data.get("move") in [m.uci() for m in board.legal_moves]):
            d.execute("UPDATE chess SET moves=? WHERE channel=?",
                      (f"{row['moves']} {data['move']}".strip(), cid))
            move = chess.Move.from_uci(data["move"])
            note = describe(board, move)
            mid = d.execute("INSERT INTO messages(channel, sender, text, kind, created_at) VALUES (?,?,?,'chess',?)",
                            (cid, uid, note, int(time.time()))).lastrowid
        d.commit()
        if note:
            tell(uid, other, cid, note, mid)
        return state(uid, other, cid)
