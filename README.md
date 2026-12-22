# Familien-Chat

A very simple messaging website for kids and elderly people (Flask + vanilla JavaScript, German UI).

- Private access link per person (`/u/<token>`), no password
- Channels with 2+ participants, defined in `config.yaml`
- Chess in chats of two (`features.chess`, needs `pip install chess`, GPL-3.0); every move is posted as a chat message and announced by push (no immediate e-mail, but included in the digest)
- Typing, dictation (speech-to-text), voice messages, drawings, photos and files
- "Vorlesen" button: messages are read aloud by the browser
- "Gesendet / Zugestellt / Gelesen" under your own messages
- Web app: can be put on the home screen like an app; push notifications on the phone
- Drafts survive interrupted connections (browser *and* server); failed sends are retried automatically and never duplicated
- E-mail notification for new messages (with a cool-down, or as one summary e-mail every N hours for all chats)
- Old files are deleted automatically
- Everything is stored on the server: SQLite database + uploaded files in `data/`

## Start

```bash
pip install -r requirements.txt
# edit config.yaml: base_url, users (name, email, token), channels, smtp, features
python app.py links        # prints every person's private link
python app.py              # http://127.0.0.1:5000
```

Add a person: `python app.py token` gives a new random token for `config.yaml`. Restart afterwards.
Without `smtp.host` e-mails are only printed in the terminal (test mode).

## Switching features on and off (`config.yaml`)

```yaml
features:
  voice_messages: true   # record and play voice messages
  drawing: true          # draw a picture and send it
  read_aloud: true       # "Vorlesen" button
  read_receipts: true    # Gesendet / Zugestellt / Gelesen
  web_push: true         # push notifications (needs HTTPS and pywebpush)
```

Per person: `notify: false` (no e-mails), `push: false` (no push), empty `email` (no e-mails), `emoji: "👵"` (shown in the avatar circle instead of the initial), `color` (colour of the circle).

### E-mail digest

By default a person gets one e-mail per chat (`notify_cooldown_minutes`). With `notify_digest_hours: N` (> 0) each person gets **at most one e-mail every N hours, for all chats together**:

- the first unread message starts a timer of N hours;
- when it runs out, one e-mail lists every chat that still has unread messages (count, who wrote, and the latest message if `notify_include_preview` is on);
- messages read in the meantime are left out; if everything was read, no e-mail is sent;
- with `push.skip_email_when_push: true`, messages that reached a device by push are left out as well;
- the next timer starts with the next unread message, so two e-mails are always at least N hours apart.

Messages sent before the digest was switched on are ignored. `python app.py digest` sends pending digests right away (for testing). The background check runs every minute and is safe with several gunicorn workers.

## Small screens

On phones the header is a single slim line (back button, chat name, text-size buttons). While you write, the chat history folds into
one line showing the last message ("Lena: …", with "2 neue" if something arrives); the text field fills the screen.
Tap the bar ("Verlauf") to see the history again. This applies to screens narrower than 640 px and to phones held sideways;
on desktop the history always stays visible.

## Drawing

The "Zeichnen" button opens a full-screen canvas (8 colours, 3 pen sizes, eraser, undo, clear). With "Fertig" the picture is
attached as `Zeichnung.png` to the message draft like any photo; it can be combined with text. Works with finger, pen and mouse.
Switch it off with `features.drawing: false`.

## Photos and camera

"Foto" asks *Neues Foto aufnehmen* or *Aus der Galerie wählen*. The camera is its own full-screen view with live picture, shutter button,
camera switch (front/back, only shown if the device has two cameras) and a preview with *Nochmal* / *Foto verwenden*; the photo is attached
to the draft like any other. The camera is released as soon as the photo is taken, the view is closed or the page is hidden.
If the browser cannot access the camera (page not on HTTPS, permission denied, no camera found, camera busy), the phone's own camera app is
used instead (`<input type="file" capture>`): directly if the browser has no camera API, otherwise after one tap on *Kamera-App öffnen*.

## Web app and push notifications

- The page ships a manifest and icons. On the home screen of the chat there is a panel "Dieses Gerät" that offers
  *Als App installieren* (Chrome/Edge/Android) or explains the "Zum Home-Bildschirm" steps (iPhone/iPad).
- Push needs **HTTPS** (except on `localhost`). On iPhone/iPad it only works after the app was added to the home screen (iOS 16.4+).
- Each person switches push on per device with one button. There is deliberately no switch-off button in the app (so nobody turns it off by accident);
  to stop it on a device, use the browser or phone settings (site permissions / notifications), or set `push: false` for that person in `config.yaml`. Keys (VAPID) are created automatically in `data/vapid_private.pem`; back this file up,
  otherwise all devices have to subscribe again.
- Push is sent for every message; nothing is shown while the chat is open and visible. With `push.skip_email_when_push: true`
  people whose device accepted the push do not get an additional e-mail; if push fails, the e-mail is sent as before.

## Delivered / read

"Gesendet" = stored on the server, "Zugestellt" = handed to the recipient's device (their browser loaded it),
"Gelesen" = the recipient had the chat open and visible. In group chats: "Gelesen von Oma und Opa", or "Von allen gelesen".

## Automatic clean-up

A background job (once a day, `cleanup.interval_hours`) deletes
- photos, files and voice messages older than `delete_files_after_days` (default 365; the text of the message stays and the chat shows a note),
- uploads that were never sent (`pending_upload_days`), old drafts (`draft_days`) and orphaned files.
- `groups: [..]` per user: everyone in a group gets a 1:1 chat with every other member (ids `dm_<a>_<b>`; an existing 2-person channel for the same pair is kept instead)
- messages beyond the newest `max_messages_per_chat` in each chat, with their files (default 0 = keep all; applied by the scheduled cleanup, so a chat can exceed the limit until the next run).

Set a value to `0` to switch that rule off, or `enabled: false` for everything. Run it manually with `python app.py cleanup`.

## Production

```bash
gunicorn -w 2 -b 127.0.0.1:8000 app:app
```

Put it behind a reverse proxy (nginx, Caddy) **with HTTPS** and set `base_url` to the public address:
the link is the only secret, so it must never travel unencrypted. Set `client_max_body_size` in nginx to at least `max_upload_mb`.
Back up the `data/` folder.

## Notes

- Dictation works in Chrome, Edge and Safari (in Chrome the audio is processed by Google's speech service). Voice messages and
  "Vorlesen" use the browser's own recorder and voices; the button is hidden if the browser cannot do it. Recording needs HTTPS (or `localhost`).
- Uploaded images and audio are played inline; all other file types are always downloaded (never rendered).
- If a link leaks, replace that person's token in `config.yaml` and restart.
- Messages are polled every 4 seconds (no websockets needed).

## Files

| File | Purpose |
|---|---|
| `chess_game.py`, `static/chess.*` | chess (tests: `python -m unittest discover tests`) |
| `app.py` | server, API, push, e-mail, clean-up, SQLite |
| `config.yaml` | people, channels, features, e-mail, push, clean-up |
| `templates/app.html` | page skeleton |
| `static/app.css`, `static/app.js` | design and client logic |
| `static/sw.js` | service worker (push notifications) |
| `static/icons/` | app icons |
