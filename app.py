#!/usr/bin/env python3
"""Familien-Chat: a very simple messaging site for kids and elderly people.

Run (development):   python app.py
Print access links:  python app.py links
New random token:    python app.py token
Clean up now:        python app.py cleanup      (also runs automatically in the background)
Send digests now:    python app.py digest       (only with notify_digest_hours > 0; normally runs in the background)
Production:          gunicorn -w 2 -b 127.0.0.1:8000 app:app   (behind an HTTPS reverse proxy)
"""
import base64
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import smtplib
import sqlite3
import ssl
import sys
import threading
import time
import uuid
from email.message import EmailMessage
from itertools import combinations
from pathlib import Path

import yaml
from flask import Flask, abort, g, jsonify, render_template, request, send_file, send_from_directory

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None

try:
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid
    from pywebpush import WebPushException, webpush
    PUSH_LIB = True
except Exception:  # pywebpush not installed
    PUSH_LIB = False

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = Path(os.environ.get("CHAT_CONFIG", BASE_DIR / "config.yaml"))

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("chat")

AVATAR_COLORS = ["#B3204F", "#1B64A8", "#2B7A46", "#7B4AA8", "#B5560F", "#00797A", "#9C2F2F", "#4A5BA8"]
IMAGE_MIMES = {"image/jpeg", "image/png", "image/gif", "image/webp"}
AUDIO_MIMES = {"audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/aac", "audio/x-m4a"}
ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,}$")
MAX_TEXT = 5000
MAX_ATTACHMENTS = 10
MAX_PUSH_DEVICES = 10
PAGE_SIZE = 60


# --------------------------------------------------------------------------- config
def flag(d, key, default=True):
    v = d.get(key, default)
    return default if v is None else bool(v)


def whole(d, key, default):
    try:
        n = int(d.get(key, default))
    except (TypeError, ValueError):
        raise SystemExit(f"config.yaml: '{key}' must be a whole number.")
    if n < 0:
        raise SystemExit(f"config.yaml: '{key}' must not be negative.")
    return n


def section(cfg, name):
    value = cfg.get(name) or {}
    if not isinstance(value, dict):
        raise SystemExit(f"config.yaml: '{name}' must be a block of indented 'key: value' lines, not a single value.")
    return value


def load_config(path):
    try:
        with open(path, encoding="utf-8") as fh:
            cfg = yaml.safe_load(fh)
    except FileNotFoundError:
        raise SystemExit(f"Config file not found: {path}")
    except IsADirectoryError:
        raise SystemExit(f"{path} is a folder, not a file. Is the path in the volume mount correct?")
    except yaml.YAMLError as exc:
        raise SystemExit(f"{path} is not valid YAML: {exc}")
    if cfg is None:
        cfg = {}
    if not isinstance(cfg, dict):
        raise SystemExit(
            f"{path} does not contain settings in the form 'name: value' (found plain {type(cfg).__name__} instead). "
            "Wrong file mounted, or the content was replaced? It must start like the supplied config.yaml (site_name: ..., users: ..., channels: ...)."
        )

    cfg.setdefault("site_name", "Familien-Chat")
    cfg["base_url"] = str(cfg.get("base_url") or "http://localhost:5000").rstrip("/")
    cfg.setdefault("data_dir", "data")
    cfg.setdefault("max_upload_mb", 25)
    cfg.setdefault("notify_cooldown_minutes", 15)
    # E-mail digest: 0 = off (one e-mail per chat, see notify_cooldown_minutes), otherwise at most one
    # e-mail per person every N hours that summarises all chats (fractions like 0.5 are fine).
    try:
        digest_hours = float(cfg.get("notify_digest_hours") or 0)
    except (TypeError, ValueError):
        raise SystemExit("config.yaml: 'notify_digest_hours' must be a number.")
    if digest_hours < 0:
        raise SystemExit("config.yaml: 'notify_digest_hours' must not be negative.")
    cfg["notify_digest_hours"] = digest_hours
    # "email_include_preview" is the old name of this setting
    cfg["notify_include_preview"] = flag(cfg, "notify_include_preview", flag(cfg, "email_include_preview", True))
    # Automatic chat titles from the viewer's point of view. They are ON by default (key missing);
    # an empty value switches the rule off, and a channel can set its own fixed "title".
    def title_template(key, default, placeholder):
        value = default if key not in cfg else ("" if cfg[key] in (None, False) else str(cfg[key]).strip())
        if value and placeholder not in value:
            raise SystemExit(f"config.yaml: '{key}' must contain {placeholder}, e.g. \"{default}\".")
        return value

    cfg["pair_chat_title"] = title_template("pair_chat_title", "Chat mit {name}", "{name}")      # exactly 2 people
    cfg["group_chat_title"] = title_template("group_chat_title", "{names}", "{names}")          # 3 or more people
    cfg["smtp"] = section(cfg, "smtp")
    if os.environ.get("CHAT_SMTP_PASSWORD"):
        cfg["smtp"]["password"] = os.environ["CHAT_SMTP_PASSWORD"]

    feat = section(cfg, "features")
    cfg["features"] = {
        "voice_messages": flag(feat, "voice_messages"),
        "drawing": flag(feat, "drawing"),
        "chess": flag(feat, "chess"),
        "read_aloud": flag(feat, "read_aloud"),
        "read_receipts": flag(feat, "read_receipts"),
        "web_push": flag(feat, "web_push"),
    }
    push = section(cfg, "push")
    cfg["push"] = {
        "contact": str(push.get("contact") or "mailto:admin@example.org"),
        "skip_email_when_push": flag(push, "skip_email_when_push"),
    }
    cl = section(cfg, "cleanup")
    cfg["cleanup"] = {
        "enabled": flag(cl, "enabled"),
        "delete_files_after_days": whole(cl, "delete_files_after_days", 365),
        "pending_upload_days": whole(cl, "pending_upload_days", 14),
        "draft_days": whole(cl, "draft_days", 90),
        "max_messages_per_chat": whole(cl, "max_messages_per_chat", 0),
        "interval_hours": max(1, whole(cl, "interval_hours", 24)),
    }

    users = section(cfg, "users")
    if not users:
        raise SystemExit("config.yaml: 'users' is missing or empty.")
    seen_tokens = set()
    for i, (uid, u) in enumerate(users.items()):
        if not ID_RE.match(str(uid)):
            raise SystemExit(f"config.yaml: user id '{uid}' may only contain letters, digits, - and _.")
        u = users[uid] = u or {}
        if not isinstance(u, dict):
            raise SystemExit(f"config.yaml: user '{uid}' must be a block of indented 'key: value' lines (name, email, token).")
        token = str(u.get("token", ""))
        if not TOKEN_RE.match(token):
            raise SystemExit(
                f"config.yaml: user '{uid}' needs a token of at least 20 characters "
                "(letters, digits, - and _). Create one with: python app.py token"
            )
        if token in seen_tokens:
            raise SystemExit(f"config.yaml: token of user '{uid}' is not unique.")
        seen_tokens.add(token)
        u["token"] = token
        u.setdefault("name", uid)
        u["email"] = str(u.get("email") or "").strip()
        u["notify"] = flag(u, "notify")  # notify: false switches e-mails off for this user
        u["push"] = flag(u, "push")      # push: false switches push messages off for this user
        u.setdefault("color", AVATAR_COLORS[i % len(AVATAR_COLORS)])
        # optional emoji shown in the avatar circle instead of the first letter of the name
        u["emoji"] = str(u.get("emoji") or "").strip()
        if len(u["emoji"]) > 16:
            raise SystemExit(f"config.yaml: 'emoji' of user '{uid}' should be a single emoji.")
        # optional "groups": everyone in a group gets a 1:1 chat with every other member
        raw = u.get("groups") or []
        raw = [raw] if isinstance(raw, str) else raw
        if not isinstance(raw, list):
            raise SystemExit(f"config.yaml: 'groups' of user '{uid}' must be a list, e.g. groups: [familie].")
        u["groups"] = list(dict.fromkeys(str(g).strip() for g in raw))
        for g in u["groups"]:
            if not ID_RE.match(g):
                raise SystemExit(f"config.yaml: group '{g}' of user '{uid}' may only contain letters, digits, - and _.")

    channels = cfg["channels"] = section(cfg, "channels")
    for cid, c in channels.items():
        if not ID_RE.match(str(cid)):
            raise SystemExit(f"config.yaml: channel id '{cid}' may only contain letters, digits, - and _.")
        c = channels[cid] = c or {}
        if not isinstance(c, dict):
            raise SystemExit(f"config.yaml: channel '{cid}' must be a block of indented 'key: value' lines (name, participants).")
        parts = list(dict.fromkeys(c.get("participants") or []))
        unknown = [p for p in parts if p not in users]
        if unknown:
            raise SystemExit(f"config.yaml: channel '{cid}' has unknown participants: {unknown}")
        if len(parts) < 2:
            raise SystemExit(f"config.yaml: channel '{cid}' needs at least 2 participants.")
        c["participants"] = parts
        c.setdefault("name", cid)
        c["title"] = str(c.get("title") or "").strip()  # optional fixed title for everyone, overrides the automatic one

    # 1:1 chats from groups. A pair that already has its own 2-person channel keeps that one (history!).
    members = {}
    for uid, u in users.items():
        for g in u["groups"]:
            members.setdefault(g, []).append(uid)
    have = {frozenset(c["participants"]) for c in channels.values() if len(c["participants"]) == 2}
    for g, ids in members.items():
        if len(ids) < 2:
            log.warning("config.yaml: group '%s' has only one member (%s), so it creates no chats.", g, ids[0])
        for a, b in combinations(sorted(ids), 2):
            if frozenset((a, b)) in have:
                continue
            have.add(frozenset((a, b)))
            cid = f"dm_{a}_{b}"
            if cid in channels:
                raise SystemExit(f"config.yaml: the chat id '{cid}' made from groups is already used by a channel.")
            channels[cid] = {"participants": [a, b], "name": f"{users[a]['name']} & {users[b]['name']}", "title": ""}
    if not channels:
        raise SystemExit("config.yaml: no chats. Add 'channels' or give users a 'groups' list.")

    data_dir = Path(cfg["data_dir"])
    if not data_dir.is_absolute():
        data_dir = BASE_DIR / data_dir
    cfg["data_dir"] = data_dir
    return cfg


CFG = load_config(CONFIG_PATH)
DATA_DIR = CFG["data_dir"]
UPLOAD_DIR = DATA_DIR / "uploads"
DB_PATH = DATA_DIR / "chat.sqlite3"
VAPID_PATH = DATA_DIR / "vapid_private.pem"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = int(CFG["max_upload_mb"]) * 1024 * 1024 + 1024 * 1024
app.json.ensure_ascii = False


# --------------------------------------------------------------------------- web push keys
def load_vapid():
    """Create the server's VAPID key pair on first start; return (key object, public key for the browser)."""
    if VAPID_PATH.exists():
        vapid = Vapid.from_file(str(VAPID_PATH))
    else:
        vapid = Vapid()
        vapid.generate_keys()
        vapid.save_key(str(VAPID_PATH))
        try:
            os.chmod(VAPID_PATH, 0o600)
        except OSError:
            pass
        log.info("Neuer VAPID-Schlüssel für Web-Push erzeugt: %s", VAPID_PATH)
    raw = vapid.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return vapid, base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


WEB_PUSH, VAPID, VAPID_PUBLIC = False, None, ""
if CFG["features"]["web_push"]:
    if PUSH_LIB:
        VAPID, VAPID_PUBLIC = load_vapid()
        WEB_PUSH = True
    else:
        log.warning("features.web_push ist an, aber 'pywebpush' ist nicht installiert (pip install pywebpush). Web-Push ist aus.")


# --------------------------------------------------------------------------- database
SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    channel    TEXT    NOT NULL,
    sender     TEXT    NOT NULL,
    text       TEXT    NOT NULL DEFAULT '',
    client_id  TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_messages_channel ON messages(channel, id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_client ON messages(sender, client_id) WHERE client_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachments (
    id          TEXT PRIMARY KEY,
    owner       TEXT    NOT NULL,
    channel     TEXT    NOT NULL,
    message_id  INTEGER REFERENCES messages(id),
    filename    TEXT    NOT NULL,
    stored_name TEXT    NOT NULL,
    mime        TEXT    NOT NULL,
    size        INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    deleted_at  INTEGER
);
CREATE INDEX IF NOT EXISTS ix_attachments_message ON attachments(message_id);

CREATE TABLE IF NOT EXISTS drafts (
    user        TEXT NOT NULL,
    channel     TEXT NOT NULL,
    text        TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (user, channel)
);

-- last_id = read up to here, delivered_id = handed to the person's device up to here
CREATE TABLE IF NOT EXISTS reads (
    user         TEXT NOT NULL,
    channel      TEXT NOT NULL,
    last_id      INTEGER NOT NULL DEFAULT 0,
    updated_at   INTEGER NOT NULL,
    delivered_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user, channel)
);

-- sent_at = last e-mail for this chat, last_id = messages up to here are dealt with (mailed in a digest, or pushed)
CREATE TABLE IF NOT EXISTS notified (
    user    TEXT NOT NULL,
    channel TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    last_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user, channel)
);

CREATE TABLE IF NOT EXISTS push_subs (
    endpoint   TEXT PRIMARY KEY,
    user       TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_push_user ON push_subs(user);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def connect():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def has_column(conn, table, column):
    return any(r["name"] == column for r in conn.execute(f"PRAGMA table_info({table})"))


def init_db():
    conn = connect()
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(SCHEMA)
    # databases created by an older version
    if not has_column(conn, "attachments", "deleted_at"):
        conn.execute("ALTER TABLE attachments ADD COLUMN deleted_at INTEGER")
    if not has_column(conn, "reads", "delivered_id"):
        conn.execute("ALTER TABLE reads ADD COLUMN delivered_id INTEGER NOT NULL DEFAULT 0")
    if not has_column(conn, "notified", "last_id"):
        conn.execute("ALTER TABLE notified ADD COLUMN last_id INTEGER NOT NULL DEFAULT 0")
    if not has_column(conn, "messages", "kind"):
        conn.execute("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT ''")
        conn.execute("UPDATE messages SET kind='chess' WHERE text LIKE '♟ %'")  # Züge aus der ersten Version
    conn.commit()
    conn.close()


init_db()


def db():
    if "db" not in g:
        g.db = connect()
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


# --------------------------------------------------------------------------- helpers
def user_for_token(token):
    found = None
    for uid, u in CFG["users"].items():
        if hmac.compare_digest(u["token"].encode(), token.encode()):
            found = uid
    return found


def auth():
    uid = user_for_token(request.view_args.get("token", ""))
    if not uid:
        abort(404)
    return uid


def channel_for(uid, cid):
    ch = CFG["channels"].get(cid)
    if not ch or uid not in ch["participants"]:
        abort(404)
    return ch


def error(msg, status=400):
    return jsonify(error=msg), status


def attachment_dict(r):
    gone = r["deleted_at"] is not None
    return {
        "id": r["id"], "name": r["filename"], "mime": r["mime"], "size": r["size"],
        "image": not gone and r["mime"] in IMAGE_MIMES,
        "audio": not gone and r["mime"] in AUDIO_MIMES,
        "deleted": gone,
    }


def attachment_label(atts):
    if not atts:
        return ""
    mime = atts[0]["mime"]
    if mime in AUDIO_MIMES:
        return "Sprachnachricht"
    return "Foto" if mime in IMAGE_MIMES else "Datei"


def serialize_messages(rows):
    ids = [r["id"] for r in rows]
    by_msg = {}
    if ids:
        q = "SELECT * FROM attachments WHERE message_id IN (%s) ORDER BY created_at, rowid" % ",".join("?" * len(ids))
        for a in db().execute(q, ids).fetchall():
            by_msg.setdefault(a["message_id"], []).append(attachment_dict(a))
    return [
        {"id": r["id"], "sender": r["sender"], "text": r["text"], "kind": r["kind"], "ts": r["created_at"], "attachments": by_msg.get(r["id"], [])}
        for r in rows
    ]


def clean_filename(name):
    name = os.path.basename((name or "").replace("\\", "/"))
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip()
    if len(name) > 150:
        stem, ext = os.path.splitext(name)
        name = stem[: 150 - len(ext)] + ext
    return name or "Datei"


def pending_attachment(uid, cid, aid):
    if not isinstance(aid, str):
        return None
    return db().execute(
        "SELECT * FROM attachments WHERE id=? AND owner=? AND channel=? AND message_id IS NULL", (aid, uid, cid)
    ).fetchone()


def mark_delivered(d, uid, cid, rows):
    """Remember that these messages reached the person's device (used for 'Zugestellt')."""
    if not rows:
        return
    newest = max(r["id"] for r in rows)
    d.execute(
        "INSERT INTO reads(user, channel, last_id, updated_at, delivered_id) VALUES (?,?,0,0,?) "
        "ON CONFLICT(user, channel) DO UPDATE SET delivered_id=MAX(reads.delivered_id, excluded.delivered_id)",
        (uid, cid, newest),
    )
    d.commit()


def receipts_for(d, uid, cid, channel):
    if not CFG["features"]["read_receipts"]:
        return {}
    out = {}
    for pid in channel["participants"]:
        if pid == uid:
            continue
        r = d.execute("SELECT last_id, delivered_id FROM reads WHERE user=? AND channel=?", (pid, cid)).fetchone()
        out[pid] = {"delivered": max(r["delivered_id"], r["last_id"]) if r else 0, "read": r["last_id"] if r else 0}
    return out


def channel_title(channel, viewer_id):
    """Name of a chat as shown to one person.
    With 'pair_chat_title' set, a chat of exactly two people is titled after the other person
    (Tom sees "Chat mit Berta", Berta sees "Chat mit Tom"). With 'group_chat_title' set, a chat of
    three or more people lists the other participants (Tom sees "Berta, Lena")."""
    parts = channel["participants"]
    if channel["title"]:  # fixed title set for this channel in config.yaml
        return channel["title"]
    if viewer_id not in parts:
        return channel["name"]
    others = [CFG["users"][p]["name"] for p in parts if p != viewer_id]
    if len(parts) == 2 and CFG["pair_chat_title"]:
        return CFG["pair_chat_title"].replace("{name}", others[0])
    if len(parts) > 2 and CFG["group_chat_title"]:
        return CFG["group_chat_title"].replace("{names}", ", ".join(others))
    return channel["name"]


# --------------------------------------------------------------------------- notifications (push + e-mail)
def send_mail(to, subject, body):
    smtp = CFG["smtp"]
    if not smtp.get("host"):
        log.info("E-Mail (Testmodus, kein SMTP konfiguriert)\n  An: %s\n  Betreff: %s\n%s", to, subject, body)
        return
    msg = EmailMessage()
    msg["From"] = smtp.get("from") or smtp.get("user") or "chat@localhost"
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    try:
        port = int(smtp.get("port", 587))
        if smtp.get("ssl"):
            server = smtplib.SMTP_SSL(smtp["host"], port, timeout=20, context=ssl.create_default_context())
        else:
            server = smtplib.SMTP(smtp["host"], port, timeout=20)
        with server:
            if not smtp.get("ssl") and smtp.get("starttls", True):
                server.starttls(context=ssl.create_default_context())
            if smtp.get("user"):
                server.login(smtp["user"], smtp.get("password", ""))
            server.send_message(msg)
    except Exception:
        log.exception("E-Mail an %s konnte nicht gesendet werden", to)


def push_to_user(uid, payload):
    """Send a push message to every device of a user. Returns how many devices accepted it."""
    conn = connect()
    accepted = 0
    try:
        for sub in conn.execute("SELECT * FROM push_subs WHERE user=?", (uid,)).fetchall():
            try:
                webpush(
                    subscription_info={"endpoint": sub["endpoint"], "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]}},
                    data=json.dumps(payload, ensure_ascii=False),
                    vapid_private_key=VAPID,
                    vapid_claims={"sub": CFG["push"]["contact"]},
                    ttl=86400,
                )
                accepted += 1
            except WebPushException as exc:
                status = getattr(exc.response, "status_code", None)
                if status in (404, 410):  # device unsubscribed or app removed
                    conn.execute("DELETE FROM push_subs WHERE endpoint=?", (sub["endpoint"],))
                else:
                    log.warning("Push an %s fehlgeschlagen: %s", uid, exc)
            except Exception:
                log.exception("Push an %s fehlgeschlagen", uid)
        conn.commit()
    finally:
        conn.close()
    return accepted


def deliver(uid, push_payload, mail, handled=None):
    """handled = (channel, message id): in digest mode, a message that reached a device by push
    is left out of the digest e-mail (if push.skip_email_when_push is on)."""
    pushed = 0
    if push_payload:
        try:
            pushed = push_to_user(uid, push_payload)
        except Exception:
            log.exception("Push-Versand fehlgeschlagen")
    # e-mail only if no device could be reached by push (unless configured otherwise)
    if mail and not (pushed and CFG["push"]["skip_email_when_push"]):
        send_mail(*mail)
    if handled and pushed and CFG["push"]["skip_email_when_push"]:
        try:
            conn = connect()
            try:
                conn.execute(
                    "INSERT INTO notified(user, channel, sent_at, last_id) VALUES (?,?,0,?) "
                    "ON CONFLICT(user, channel) DO UPDATE SET last_id=MAX(notified.last_id, excluded.last_id)",
                    (uid, handled[0], handled[1]),
                )
                conn.commit()
            finally:
                conn.close()
        except Exception:
            log.exception("Digest: Push-Zustellung konnte nicht vermerkt werden")


def notify_participants(d, cid, channel, sender_id, text, atts, mid=None):
    """Push goes out for every message. E-mail is rate limited per chat (see notify_cooldown_minutes),
    or, with notify_digest_hours > 0, collected into one summary e-mail (see run_digest)."""
    now = int(time.time())
    digest = CFG["notify_digest_hours"] > 0
    cooldown = int(CFG["notify_cooldown_minutes"]) * 60
    include = CFG["notify_include_preview"]
    sender = CFG["users"][sender_id]["name"]
    label = attachment_label(atts)
    snippet = (text[:140] + "…") if len(text) > 140 else text
    jobs = []
    for pid in channel["participants"]:
        if pid == sender_id:
            continue
        user = CFG["users"][pid]

        push_payload = None
        if WEB_PUSH and user["push"] and d.execute("SELECT 1 FROM push_subs WHERE user=? LIMIT 1", (pid,)).fetchone():
            if include:
                body = snippet or f"({label})"
            else:
                body = "Neue Nachricht"
            push_payload = {
                "title": sender if len(channel["participants"]) == 2 else f"{sender} in „{channel_title(channel, pid)}“",
                "body": body,
                "channel": cid,
                "url": f"/u/{user['token']}#{cid}",
            }

        mail = None
        if user["email"] and user["notify"] and not digest:
            n = d.execute("SELECT sent_at FROM notified WHERE user=? AND channel=?", (pid, cid)).fetchone()
            r = d.execute("SELECT updated_at FROM reads WHERE user=? AND channel=?", (pid, cid)).fetchone()
            last_read = r["updated_at"] if r else 0
            if not (n and n["sent_at"] > last_read and now - n["sent_at"] < cooldown):
                d.execute(
                    "INSERT INTO notified(user, channel, sent_at) VALUES (?,?,?) "
                    "ON CONFLICT(user, channel) DO UPDATE SET sent_at=excluded.sent_at",
                    (pid, cid, now),
                )
                quote = f"\n\n    {snippet or f'({label})'}\n" if include else "\n"
                body = (
                    f"Hallo {user['name']},\n\n"
                    f"{sender} hat dir im Chat „{channel_title(channel, pid)}“ geschrieben.{quote}\n"
                    f"Hier kannst du lesen und antworten:\n{CFG['base_url']}/u/{user['token']}#{cid}\n\n"
                    f"Dieser Link gehört nur dir. Bitte gib ihn nicht weiter.\n\n"
                    f"– {CFG['site_name']}\n"
                )
                mail = (user["email"], f"Neue Nachricht von {sender}", body)

        if push_payload or mail:
            handled = (cid, mid) if digest and mid else None
            jobs.append((pid, push_payload, mail, handled))
    d.commit()
    for pid, push_payload, mail, handled in jobs:
        threading.Thread(target=deliver, args=(pid, push_payload, mail, handled), daemon=True).start()


# --------------------------------------------------------------------------- e-mail digest
def plural_messages(n):
    return "1 neue Nachricht" if n == 1 else f"{n} neue Nachrichten"


def join_names(names):
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " und " + names[-1]


def digest_pending(conn, uid, since):
    """Messages this person has not read and not yet been told about by e-mail (or push),
    as {channel id: [message dicts]}. Only messages from other people, sent since the digest was switched on."""
    out = {}
    for cid, ch in CFG["channels"].items():
        if uid not in ch["participants"]:
            continue
        floor = max(
            (conn.execute("SELECT last_id FROM reads WHERE user=? AND channel=?", (uid, cid)).fetchone() or {"last_id": 0})["last_id"],
            (conn.execute("SELECT last_id FROM notified WHERE user=? AND channel=?", (uid, cid)).fetchone() or {"last_id": 0})["last_id"],
        )
        rows = conn.execute(
            "SELECT id, sender, text, created_at FROM messages WHERE channel=? AND id>? AND sender!=? AND created_at>=? ORDER BY id",
            (cid, floor, uid, since),
        ).fetchall()
        if not rows:
            continue
        msgs = [dict(r) for r in rows]
        last = msgs[-1]
        last["label"] = attachment_label(conn.execute("SELECT mime FROM attachments WHERE message_id=? ORDER BY created_at, rowid", (last["id"],)).fetchall())
        out[cid] = msgs
    return out


def digest_mail(uid, pending):
    user = CFG["users"][uid]
    total = sum(len(m) for m in pending.values())
    include = CFG["notify_include_preview"]
    parts = []
    # chats with the newest message first
    for cid, msgs in sorted(pending.items(), key=lambda kv: -kv[1][-1]["id"]):
        senders = list(dict.fromkeys(CFG["users"][m["sender"]]["name"] for m in msgs if m["sender"] in CFG["users"]))
        head = f"{channel_title(CFG['channels'][cid], uid)}: {plural_messages(len(msgs))}"
        if senders:
            head += f" von {join_names(senders)}"
        part = head
        if include:
            last = msgs[-1]
            text = last["text"]
            snippet = (text[:140] + "…") if len(text) > 140 else text
            who = CFG["users"].get(last["sender"], {}).get("name", "")
            part += f"\n    {who}: {snippet or '(' + last['label'] + ')'}"
        parts.append(part)
    link = f"{CFG['base_url']}/u/{user['token']}" + (f"#{next(iter(pending))}" if len(pending) == 1 else "")
    body = (
        f"Hallo {user['name']},\n\n"
        f"für dich gibt es {plural_messages(total)}:\n\n"
        + "\n\n".join(parts)
        + f"\n\nHier kannst du lesen und antworten:\n{link}\n\n"
        f"Dieser Link gehört nur dir. Bitte gib ihn nicht weiter.\n\n"
        f"– {CFG['site_name']}\n"
    )
    if total == 1:
        only = next(iter(pending.values()))[0]
        subject = f"Neue Nachricht von {CFG['users'].get(only['sender'], {}).get('name', CFG['site_name'])}"
    else:
        subject = f"{total} neue Nachrichten – {CFG['site_name']}"
    return user["email"], subject, body


def run_digest(force=False):
    """Send each person one summary e-mail once their oldest unnoticed message is notify_digest_hours old.
    That guarantees at least that many hours between two e-mails. force=True ignores the waiting time.
    Messages are claimed in the database before sending, so several workers never send twice."""
    hours = CFG["notify_digest_hours"]
    if hours <= 0:
        return 0
    now = int(time.time())
    sent = 0
    conn = connect()
    conn.isolation_level = None  # explicit transactions
    try:
        conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('digest_start', ?)", (str(now),))
        since = int(conn.execute("SELECT value FROM meta WHERE key='digest_start'").fetchone()["value"])
        for uid, user in CFG["users"].items():
            if not (user["email"] and user["notify"]):
                continue
            conn.execute("BEGIN IMMEDIATE")
            try:
                pending = digest_pending(conn, uid, since)
                oldest = min((m["created_at"] for msgs in pending.values() for m in msgs), default=None)
                if oldest is None or (not force and now - oldest < hours * 3600):
                    conn.execute("ROLLBACK")
                    continue
                for cid, msgs in pending.items():
                    conn.execute(
                        "INSERT INTO notified(user, channel, sent_at, last_id) VALUES (?,?,?,?) "
                        "ON CONFLICT(user, channel) DO UPDATE SET sent_at=excluded.sent_at, "
                        "last_id=MAX(notified.last_id, excluded.last_id)",
                        (uid, cid, now, msgs[-1]["id"]),
                    )
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
            send_mail(*digest_mail(uid, pending))
            sent += 1
    finally:
        conn.close()
    return sent


def digest_loop():
    time.sleep(20)
    while True:
        try:
            run_digest()
        except Exception:
            log.exception("E-Mail-Zusammenfassung fehlgeschlagen")
        time.sleep(60)


def _digest_start(on):
    """Remember when the digest was switched on (older messages are never summarised); forget it when off."""
    conn = connect()
    try:
        if on:
            conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('digest_start', ?)", (str(int(time.time())),))
        else:
            conn.execute("DELETE FROM meta WHERE key='digest_start'")
        conn.commit()
    finally:
        conn.close()


try:
    _digest_start(CFG["notify_digest_hours"] > 0)
except Exception:
    log.exception("Digest-Startzeitpunkt konnte nicht gespeichert werden")
if CFG["notify_digest_hours"] > 0:
    threading.Thread(target=digest_loop, daemon=True, name="digest").start()


# --------------------------------------------------------------------------- automatic clean-up
def trim_chat(conn, cid):
    """Keep only the newest max_messages_per_chat messages of a chat (0 = keep all). Commits."""
    keep = CFG["cleanup"]["max_messages_per_chat"]
    if not CFG["cleanup"]["enabled"] or keep <= 0:
        return 0
    old = "SELECT id FROM messages WHERE channel=? ORDER BY id DESC LIMIT -1 OFFSET ?"
    files = conn.execute(f"SELECT stored_name FROM attachments WHERE message_id IN ({old})", (cid, keep)).fetchall()
    conn.execute(f"DELETE FROM attachments WHERE message_id IN ({old})", (cid, keep))
    count = conn.execute(f"DELETE FROM messages WHERE id IN ({old})", (cid, keep)).rowcount
    conn.commit()
    for r in files:  # only after the commit; a file left behind is removed as orphaned later
        (UPLOAD_DIR / r["stored_name"]).unlink(missing_ok=True)
    return count


def run_cleanup(force=False):
    """Delete old files. Messages stay; their files are replaced by a note in the chat."""
    cc = CFG["cleanup"]
    conn = connect()
    try:
        now = int(time.time())
        if not force:
            row = conn.execute("SELECT value FROM meta WHERE key='last_cleanup'").fetchone()
            if row and now - int(row["value"]) < cc["interval_hours"] * 3600 - 120:
                return None
        stats = {"alte_dateien": 0, "freigegeben_mb": 0.0, "nie_gesendete_uploads": 0, "verwaiste_dateien": 0, "alte_entwuerfe": 0}
        freed = 0

        stats["alte_nachrichten"] = sum(
            trim_chat(conn, r["channel"]) for r in conn.execute("SELECT DISTINCT channel FROM messages").fetchall())

        if cc["delete_files_after_days"] > 0:
            cutoff = now - cc["delete_files_after_days"] * 86400
            for r in conn.execute(
                "SELECT id, stored_name, size FROM attachments WHERE message_id IS NOT NULL AND deleted_at IS NULL AND created_at < ?",
                (cutoff,),
            ).fetchall():
                (UPLOAD_DIR / r["stored_name"]).unlink(missing_ok=True)
                conn.execute("UPDATE attachments SET deleted_at=? WHERE id=?", (now, r["id"]))
                stats["alte_dateien"] += 1
                freed += r["size"]

        if cc["pending_upload_days"] > 0:
            cutoff = now - cc["pending_upload_days"] * 86400
            for r in conn.execute(
                "SELECT id, stored_name, size FROM attachments WHERE message_id IS NULL AND created_at < ?", (cutoff,)
            ).fetchall():
                (UPLOAD_DIR / r["stored_name"]).unlink(missing_ok=True)
                conn.execute("DELETE FROM attachments WHERE id=?", (r["id"],))
                stats["nie_gesendete_uploads"] += 1
                freed += r["size"]

        if cc["draft_days"] > 0:
            cur = conn.execute("DELETE FROM drafts WHERE updated_at < ?", (now - cc["draft_days"] * 86400,))
            stats["alte_entwuerfe"] = cur.rowcount

        known = {r["stored_name"] for r in conn.execute("SELECT stored_name FROM attachments").fetchall()}
        for p in UPLOAD_DIR.iterdir():  # files without a database entry, e.g. from a crashed upload
            try:
                if p.is_file() and p.name not in known and p.stat().st_mtime < now - 86400:
                    freed += p.stat().st_size
                    p.unlink()
                    stats["verwaiste_dateien"] += 1
            except OSError:
                pass

        stats["freigegeben_mb"] = round(freed / 1024 / 1024, 1)
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('last_cleanup', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(now),)
        )
        conn.commit()
        log.info("Aufräumen abgeschlossen: %s", stats)
        return stats
    finally:
        conn.close()


def locked_cleanup(force=False):
    """Only one process (e.g. one gunicorn worker) cleans up at a time."""
    with open(DATA_DIR / "cleanup.lock", "w") as lock:
        if fcntl:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                return None
        return run_cleanup(force)


def cleanup_loop():
    time.sleep(30)
    while True:
        try:
            locked_cleanup()
        except Exception:
            log.exception("Aufräumen fehlgeschlagen")
        time.sleep(3600)  # checked hourly; run_cleanup() itself keeps to cleanup.interval_hours


if CFG["cleanup"]["enabled"]:
    threading.Thread(target=cleanup_loop, daemon=True, name="cleanup").start()


# --------------------------------------------------------------------------- pages
@app.get("/")
def index():
    return render_template(
        "message.html", site_name=CFG["site_name"], title="Willkommen",
        text="Bitte öffne den persönlichen Link, den du per E-Mail bekommen hast.",
    )


@app.get("/u/<token>")
def app_page(token):
    if not user_for_token(token):
        abort(404)
    return render_template("app.html", token=token, site_name=CFG["site_name"], max_upload_mb=CFG["max_upload_mb"])


@app.get("/u/<token>/manifest.webmanifest")
def manifest(token):
    if not user_for_token(token):
        abort(404)
    name = CFG["site_name"]
    icons = [
        {"src": "/static/icons/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
        {"src": "/static/icons/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
        {"src": "/static/icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
    ]
    data = {
        "id": f"/u/{token}", "name": name, "short_name": name[:12], "lang": "de",
        "description": "Nachrichten, Fotos und Sprachnachrichten für die Familie.",
        "start_url": f"/u/{token}", "scope": "/", "display": "standalone",
        "background_color": "#EDF2EC", "theme_color": "#FFFFFF", "icons": icons,
    }
    resp = app.response_class(json.dumps(data, ensure_ascii=False), mimetype="application/manifest+json")
    resp.headers["Cache-Control"] = "private, max-age=3600"
    return resp


@app.get("/sw.js")
def service_worker():
    resp = send_from_directory(app.static_folder, "sw.js", mimetype="text/javascript")
    resp.headers["Cache-Control"] = "no-cache"
    resp.headers["Service-Worker-Allowed"] = "/"
    return resp


@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith("/api/"):
        return error("Nicht gefunden.", 404)
    return render_template(
        "message.html", site_name=CFG["site_name"], title="Link ungültig",
        text="Dieser Link funktioniert nicht. Bitte benutze den Link aus deiner E-Mail oder frage in deiner Familie nach dem richtigen Link.",
    ), 404


@app.errorhandler(413)
def too_large(_e):
    return error(f"Die Datei ist zu groß. Erlaubt sind höchstens {CFG['max_upload_mb']} MB.", 413)


@app.errorhandler(405)
def not_allowed(_e):
    return error("Nicht erlaubt.", 405)


@app.errorhandler(500)
def server_error(_e):
    return error("Auf dem Server ist etwas schiefgelaufen. Bitte versuche es gleich noch einmal.", 500)


@app.after_request
def security_headers(resp):
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["X-Robots-Tag"] = "noindex, nofollow"
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; "
        "worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    )
    if resp.mimetype == "application/json":
        resp.headers["Cache-Control"] = "no-store"
    return resp


# --------------------------------------------------------------------------- API: chat
@app.get("/api/<token>/overview")
def api_overview(token):
    uid = auth()
    d = db()
    people, channels = {}, []
    for cid, ch in CFG["channels"].items():
        if uid not in ch["participants"]:
            continue
        for p in ch["participants"]:
            people[p] = {"name": CFG["users"][p]["name"], "color": CFG["users"][p]["color"], "emoji": CFG["users"][p]["emoji"]}
        read = d.execute("SELECT last_id FROM reads WHERE user=? AND channel=?", (uid, cid)).fetchone()
        last_read = read["last_id"] if read else 0
        unread = d.execute(
            "SELECT COUNT(*) AS c FROM messages WHERE channel=? AND id>? AND sender<>?", (cid, last_read, uid)
        ).fetchone()["c"]
        last = d.execute("SELECT * FROM messages WHERE channel=? ORDER BY id DESC LIMIT 1", (cid,)).fetchone()
        last_info = None
        if last:
            att = d.execute("SELECT mime FROM attachments WHERE message_id=? LIMIT 1", (last["id"],)).fetchone()
            kind = None
            if att:
                kind = "voice" if att["mime"] in AUDIO_MIMES else ("image" if att["mime"] in IMAGE_MIMES else "file")
            last_info = {"sender": last["sender"], "text": last["text"][:120], "ts": last["created_at"], "attachment": kind}
        channels.append({"id": cid, "name": channel_title(ch, uid), "participants": ch["participants"], "unread": unread, "last": last_info})
    me = CFG["users"][uid]
    feats = dict(CFG["features"], web_push=WEB_PUSH and me["push"])
    return jsonify(
        me={"id": uid, "name": me["name"], "color": me["color"], "emoji": me["emoji"]}, people=people, channels=channels,
        features=feats, max_upload_mb=CFG["max_upload_mb"],
    )


@app.get("/api/<token>/channels/<cid>/messages")
def api_messages(token, cid):
    uid = auth()
    channel = channel_for(uid, cid)
    d = db()
    after = request.args.get("after", type=int)
    before = request.args.get("before", type=int)
    has_more = False
    if after is not None:
        rows = d.execute("SELECT * FROM messages WHERE channel=? AND id>? ORDER BY id LIMIT 200", (cid, after)).fetchall()
        mark_delivered(d, uid, cid, rows)
    else:
        if before:
            rows = d.execute(
                "SELECT * FROM messages WHERE channel=? AND id<? ORDER BY id DESC LIMIT ?", (cid, before, PAGE_SIZE + 1)
            ).fetchall()
        else:
            rows = d.execute("SELECT * FROM messages WHERE channel=? ORDER BY id DESC LIMIT ?", (cid, PAGE_SIZE + 1)).fetchall()
            mark_delivered(d, uid, cid, rows)
        has_more = len(rows) > PAGE_SIZE
        rows = rows[:PAGE_SIZE][::-1]
    return jsonify(messages=serialize_messages(rows), has_more=has_more, receipts=receipts_for(d, uid, cid, channel))


@app.post("/api/<token>/channels/<cid>/messages")
def api_send(token, cid):
    uid = auth()
    channel = channel_for(uid, cid)
    d = db()
    data = request.get_json(silent=True) or {}
    text = data.get("text") or ""
    ids = data.get("attachments") or []
    client_id = str(data.get("client_id") or "")[:64] or None
    if not isinstance(text, str) or not isinstance(ids, list):
        return error("Ungültige Eingabe.")
    text = text.strip()
    if len(text) > MAX_TEXT:
        return error(f"Die Nachricht ist zu lang (höchstens {MAX_TEXT} Zeichen).")
    if not text and not ids:
        return error("Die Nachricht ist leer.")
    if len(ids) > MAX_ATTACHMENTS:
        return error(f"Es sind höchstens {MAX_ATTACHMENTS} Anhänge pro Nachricht möglich.")

    def existing():
        if not client_id:
            return None
        return d.execute("SELECT * FROM messages WHERE sender=? AND client_id=?", (uid, client_id)).fetchone()

    row = existing()
    if row:  # the same message was already received (connection broke before the answer arrived)
        return jsonify(message=serialize_messages([row])[0])

    atts = []
    for aid in ids:
        a = pending_attachment(uid, cid, aid)
        if not a:
            return error("Ein Anhang wurde nicht gefunden. Bitte füge ihn noch einmal hinzu.")
        atts.append(a)

    now = int(time.time())
    try:
        cur = d.execute(
            "INSERT INTO messages(channel, sender, text, client_id, created_at) VALUES (?,?,?,?,?)",
            (cid, uid, text, client_id, now),
        )
    except sqlite3.IntegrityError:
        d.rollback()
        return jsonify(message=serialize_messages([existing()])[0])
    mid = cur.lastrowid
    for a in atts:
        d.execute("UPDATE attachments SET message_id=? WHERE id=?", (mid, a["id"]))
    d.execute("DELETE FROM drafts WHERE user=? AND channel=?", (uid, cid))
    d.execute(
        "INSERT INTO reads(user, channel, last_id, updated_at, delivered_id) VALUES (?,?,?,?,?) "
        "ON CONFLICT(user, channel) DO UPDATE SET last_id=MAX(reads.last_id, excluded.last_id), "
        "updated_at=excluded.updated_at, delivered_id=MAX(reads.delivered_id, excluded.delivered_id)",
        (uid, cid, mid, now, mid),
    )
    d.commit()
    notify_participants(d, cid, channel, uid, text, atts, mid)
    row = d.execute("SELECT * FROM messages WHERE id=?", (mid,)).fetchone()
    return jsonify(message=serialize_messages([row])[0]), 201


@app.post("/api/<token>/channels/<cid>/read")
def api_read(token, cid):
    uid = auth()
    channel_for(uid, cid)
    d = db()
    data = request.get_json(silent=True) or {}
    try:
        last_id = int(data.get("last_id") or 0)
    except (TypeError, ValueError):
        return error("Ungültige Eingabe.")
    newest = d.execute("SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE channel=?", (cid,)).fetchone()["m"]
    last_id = max(0, min(last_id, newest))
    d.execute(
        "INSERT INTO reads(user, channel, last_id, updated_at, delivered_id) VALUES (?,?,?,?,?) "
        "ON CONFLICT(user, channel) DO UPDATE SET last_id=MAX(reads.last_id, excluded.last_id), "
        "updated_at=excluded.updated_at, delivered_id=MAX(reads.delivered_id, excluded.delivered_id)",
        (uid, cid, last_id, int(time.time()), last_id),
    )
    d.commit()
    return jsonify(ok=True)


# --------------------------------------------------------------------------- API: files
@app.post("/api/<token>/channels/<cid>/upload")
def api_upload(token, cid):
    uid = auth()
    channel_for(uid, cid)
    f = request.files.get("file")
    if not f or not f.filename:
        return error("Es wurde keine Datei empfangen.")
    voice = request.form.get("voice") == "1"
    if voice and not CFG["features"]["voice_messages"]:
        return error("Sprachnachrichten sind nicht eingeschaltet.", 403)
    aid = uuid.uuid4().hex
    path = UPLOAD_DIR / aid
    f.save(path)
    size = path.stat().st_size
    if size == 0:
        path.unlink(missing_ok=True)
        return error("Die Datei ist leer.")
    name = clean_filename(f.filename)
    if voice:  # a recording from the browser: the browser's own type is trusted, but only for audio
        mime = (f.mimetype or "").split(";")[0].strip().lower()
        if mime not in AUDIO_MIMES:
            path.unlink(missing_ok=True)
            return error("Dieses Audio-Format wird nicht unterstützt.")
    else:
        mime = mimetypes.guess_type(name)[0] or f.mimetype or "application/octet-stream"
    d = db()
    d.execute(
        "INSERT INTO attachments(id, owner, channel, filename, stored_name, mime, size, created_at) VALUES (?,?,?,?,?,?,?,?)",
        (aid, uid, cid, name, aid, mime, size, int(time.time())),
    )
    d.commit()
    row = d.execute("SELECT * FROM attachments WHERE id=?", (aid,)).fetchone()
    return jsonify(attachment=attachment_dict(row)), 201


@app.delete("/api/<token>/attachments/<aid>")
def api_delete_attachment(token, aid):
    uid = auth()
    d = db()
    row = d.execute("SELECT * FROM attachments WHERE id=? AND owner=? AND message_id IS NULL", (aid, uid)).fetchone()
    if row:
        (UPLOAD_DIR / row["stored_name"]).unlink(missing_ok=True)
        d.execute("DELETE FROM attachments WHERE id=?", (aid,))
        d.commit()
    return jsonify(ok=True)


@app.get("/api/<token>/files/<aid>")
def api_file(token, aid):
    uid = auth()
    if not re.fullmatch(r"[0-9a-f]{32}", aid):
        abort(404)
    row = db().execute("SELECT * FROM attachments WHERE id=?", (aid,)).fetchone()
    if not row:
        abort(404)
    if row["message_id"] is None:
        if row["owner"] != uid:
            abort(404)
    else:
        channel_for(uid, row["channel"])
    if row["deleted_at"] is not None:
        return error("Diese Datei wurde automatisch gelöscht, weil sie schon sehr alt war.", 410)
    path = UPLOAD_DIR / row["stored_name"]
    if not path.exists():
        abort(404)
    inline = row["mime"] in IMAGE_MIMES or row["mime"] in AUDIO_MIMES  # everything else is downloaded, never rendered
    resp = send_file(path, mimetype=row["mime"], as_attachment=not inline, download_name=row["filename"], conditional=True)
    resp.headers["Cache-Control"] = "private, max-age=86400"
    return resp


# --------------------------------------------------------------------------- API: drafts
@app.get("/api/<token>/channels/<cid>/draft")
def api_get_draft(token, cid):
    uid = auth()
    channel_for(uid, cid)
    row = db().execute("SELECT * FROM drafts WHERE user=? AND channel=?", (uid, cid)).fetchone()
    if not row:
        return jsonify(draft=None)
    atts = []
    for aid in json.loads(row["attachments"] or "[]"):
        a = pending_attachment(uid, cid, aid)
        if a:
            atts.append(attachment_dict(a))
    return jsonify(draft={"text": row["text"], "attachments": atts})


@app.put("/api/<token>/channels/<cid>/draft")
def api_put_draft(token, cid):
    uid = auth()
    channel_for(uid, cid)
    d = db()
    data = request.get_json(silent=True) or {}
    text = data.get("text") or ""
    ids = data.get("attachments") or []
    if not isinstance(text, str) or not isinstance(ids, list):
        return error("Ungültige Eingabe.")
    text = text[:MAX_TEXT]
    ids = [a for a in ids[:MAX_ATTACHMENTS] if pending_attachment(uid, cid, a)]
    if not text.strip() and not ids:
        d.execute("DELETE FROM drafts WHERE user=? AND channel=?", (uid, cid))
    else:
        d.execute(
            "INSERT INTO drafts(user, channel, text, attachments, updated_at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(user, channel) DO UPDATE SET text=excluded.text, attachments=excluded.attachments, updated_at=excluded.updated_at",
            (uid, cid, text, json.dumps(ids), int(time.time())),
        )
    d.commit()
    return jsonify(ok=True)


# --------------------------------------------------------------------------- API: web push
@app.get("/api/<token>/push/key")
def api_push_key(token):
    uid = auth()
    if not WEB_PUSH or not CFG["users"][uid]["push"]:
        abort(404)
    return jsonify(key=VAPID_PUBLIC)


@app.post("/api/<token>/push/subscribe")
def api_push_subscribe(token):
    uid = auth()
    if not WEB_PUSH or not CFG["users"][uid]["push"]:
        abort(404)
    sub = (request.get_json(silent=True) or {}).get("subscription") or {}
    keys = sub.get("keys") or {}
    endpoint, p256dh, auth_key = sub.get("endpoint"), keys.get("p256dh"), keys.get("auth")
    if not (isinstance(endpoint, str) and endpoint.startswith("https://") and len(endpoint) < 1000
            and isinstance(p256dh, str) and isinstance(auth_key, str) and len(p256dh) < 200 and len(auth_key) < 100):
        return error("Ungültige Eingabe.")
    d = db()
    d.execute(
        "INSERT INTO push_subs(endpoint, user, p256dh, auth, created_at) VALUES (?,?,?,?,?) "
        "ON CONFLICT(endpoint) DO UPDATE SET user=excluded.user, p256dh=excluded.p256dh, auth=excluded.auth",
        (endpoint, uid, p256dh, auth_key, int(time.time())),
    )
    d.execute(  # keep only the newest devices per person
        "DELETE FROM push_subs WHERE user=? AND endpoint NOT IN "
        "(SELECT endpoint FROM push_subs WHERE user=? ORDER BY created_at DESC, rowid DESC LIMIT ?)",
        (uid, uid, MAX_PUSH_DEVICES),
    )
    d.commit()
    return jsonify(ok=True)


# --------------------------------------------------------------------------- chess
if CFG["features"]["chess"]:
    try:
        import chess_game
    except ImportError as exc:
        log.warning("features.chess ist an, aber Schach konnte nicht geladen werden (%s). Schach ist aus.", exc)
    else:
        chess_game.register(app, connect, auth, channel_for, db, CFG, deliver, WEB_PUSH)


# --------------------------------------------------------------------------- command line
def print_links():
    for u in CFG["users"].values():
        print(f"{u['name']:<24} {CFG['base_url']}/u/{u['token']}")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "links":
        print_links()
    elif cmd == "token":
        print(secrets.token_urlsafe(24))
    elif cmd == "cleanup":
        print(locked_cleanup(force=True))
    elif cmd == "digest":
        if CFG["notify_digest_hours"] <= 0:
            raise SystemExit("notify_digest_hours is 0 in config.yaml (digest is off).")
        print(f"{run_digest(force=True)} e-mail(s) sent")
    else:
        app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 5000)), threaded=True)
