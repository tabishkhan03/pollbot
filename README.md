# WhatsApp Poll Automation Bot 🤖

Sends native WhatsApp polls to groups and channels on a schedule. Runs as a
long-lived process with an internal cron scheduler and a `/health` endpoint, so
it works the same locally and on a host like Render.

- **Web UI** — create and edit polls, watch backend status, and scan the WhatsApp
  QR code from the browser. Served by the same process and port as the scheduler,
  so there is one thing to run and one thing to deploy.
- **Multiple polls, each on its own schedule** — cron per poll, timezone-aware
- **Everything in MongoDB** — polls, send history and the WhatsApp session. Nothing persistent on disk, so an ephemeral host survives restarts
- **Send history** — every attempt recorded, so a restart never double-sends
- **Catch-up** — a poll missed while the process was down can still go out, once, inside a grace window
- **Health endpoint** — `/health` for keep-alive pings, `/ready` for real monitoring

---

## Getting started

```bash
npm install
cp .env.example .env                # set MONGODB_URI and TIMEZONE (both needed)
node index.js --check               # validate settings, no WhatsApp login
node index.js                       # start everything
```

Then open **http://localhost:3000**. The UI shows the QR code — scan it with
**WhatsApp → Linked devices → Link a device** — and from then on you manage polls
from the browser. The session is stored in MongoDB and reused after every restart.

Chat names are picked from a list in the UI, so trailing spaces, emoji and curly
apostrophes are handled for you. Matching is tolerant of those differences, but
it refuses to guess if a name matches two chats.

## Commands

| Command | What it does |
| --- | --- |
| `node index.js` | Start the scheduler + health server. **This is the deploy command.** |
| `node index.js --check` | Validate settings, print next run times. No WhatsApp login — fast. |
| `node index.js --list` | List every group and channel with its exact name and your permission level. |
| `node index.js --now --poll=ID` | Send one poll immediately. |
| `node index.js --dry-run --poll=ID` | Resolve the target and print what *would* be sent. |
| `node index.js --help` | Usage. |

`--poll=ID` can be omitted when exactly one poll is enabled.

## The web UI

Everything at `http://localhost:3000` (or your deployed URL):

| Panel | What it does |
| --- | --- |
| **WhatsApp connection** | Live state, session storage mode, uptime, last error. Buttons to reconnect or log out. Shows the QR code when unlinked. |
| **Polls** | Create, edit, enable/disable, delete, and **Send now**. |
| **Send to** | Searchable checkbox list of your real groups and channels — tick as many as you like and the same poll goes to all of them. Read-only channels are greyed out and cannot be ticked. |
| **Schedule picker** | Pick days as toggles (Mon–Sun, with Every day / Weekdays / Weekends shortcuts) and a time as hour : minute : AM/PM. Falls back to a raw cron field for anything the picker cannot express, such as monthly dates. Either way the next three run times preview live. |
| **Send history** | Every attempt with status, target chat, scheduled slot, and error detail. |

Polls are stored in MongoDB and created entirely from the UI. There is no config
file — everything else is set with environment variables, listed in
`.env.example`.

There is deliberately **no default chat**. If you select nothing, saving fails
with an error instead of quietly sending somewhere you did not pick.

### Protect it before deploying

Set `ADMIN_TOKEN` and the UI and API require it. **Leave it unset and anyone with
the URL can send WhatsApp messages from your account.** Fine for localhost, not
fine on a public host. `/health` stays open either way so keep-alive pings need
no secret.

## Schedules

Polls live in the `polls` collection in MongoDB. The UI is the intended way to
edit them; the stored shape is:

```json
{
  "id": "weekly-plan",
  "enabled": true,
  "schedule": "45 12 * * 5",
  "chats": ["Brother's", "Family"],
  "question": "Plan for the weekend?",
  "options": ["Yes", "No", "Maybe"],
  "allowMultipleAnswers": false,
  "timezone": "Asia/Kolkata"
}
```

A legacy single `"chat": "name"` is migrated to `"chats": ["name"]` automatically
on startup.

Cron is the standard 5 fields — `minute hour day-of-month month day-of-week`:

| Expression | Meaning |
| --- | --- |
| `45 12 * * 5` | Fridays at 12:45 |
| `0 9 * * 1-5` | Weekdays at 09:00 |
| `30 18 * * 6,0` | Saturdays and Sundays at 18:30 |
| `0 10 1 * *` | 1st of every month at 10:00 |

**Set `TIMEZONE` explicitly** in `.env`. Render and most hosts run in UTC; without
it every schedule silently shifts by your offset. Run `--check` to confirm the
next run time reads the way you expect.

## History and catch-up

Every send is recorded in the `history` collection against the *scheduled
occurrence* it belongs to, not just the wall clock:

```json
{
  "key": "weekly-plan@2026-08-21T07:15:00.000Z#Brother's",
  "status": "sent",
  "chat": "Brother's",
  "resolvedChat": "Brother's ",
  "messageId": "true_120363...@g.us_3EB0...",
  "sentAt": "2026-08-21T07:15:04.112Z"
}
```

The key is per **(poll, occurrence, chat)**. That granularity is what makes
multi-chat safe: if a poll goes to three groups and one fails, a retry or
catch-up re-sends only the group that failed — the two that succeeded are never
messaged twice. One history row is written per chat.

On startup the bot checks whether the most recent occurrence of each poll already
went out:

- **already sent** → nothing happens
- **missed, inside `CATCHUP_GRACE_HOURS`** → sent now, logged as late
- **missed, outside the window** → recorded as `missed`, never sent

So a redeploy cannot re-send a poll, and a laptop that was asleep at 12:45 still
gets the poll out when it wakes — once.

Statuses are `sent`, `failed`, and `missed`. Inspect them at `/history`, in the
UI, or in the `history` collection directly.


## Failure alerts

When a poll uses up every retry for a chat, you get an email with the poll
details and a link back to the dashboard to resend it.

Set both of these or alerts stay off (`--check` tells you which is missing):

```
RESEND_API_KEY=re_...
ALERT_EMAIL_TO=you@example.com
```

Get a key at [resend.com](https://resend.com) — the free tier covers this easily.
The default sender `onboarding@resend.dev` is Resend's shared test address: it
needs no domain setup but **only delivers to the address you signed up with**.
To reach anyone else, verify a domain and set `ALERT_EMAIL_FROM`.

The email contains the poll id, question, options, schedule, the scheduled slot
it belonged to, and one row per failed chat with its specific error.

Two things keep it quiet:

- **Alerts fire only after retries are exhausted**, so a blip that the retry
  recovers never reaches your inbox.
- **Repeats are throttled per poll + chat** for `ALERT_THROTTLE_MINUTES`
  (default 15). A poll on a one-minute schedule with a broken target would
  otherwise email you every minute.

Set `PUBLIC_URL` so the email's resend button points at your real dashboard.
Use **Test alert email** in the UI to confirm delivery before you rely on it.

---

## Deploying to Render

**Read the constraints below before you start** — this workload is heavier than a
typical Node service.

### 1. Set the MongoDB URI

Render's filesystem is ephemeral — anything written to disk is wiped on every
restart. `MONGODB_URI` is therefore required: polls, send history and the
WhatsApp session all live there, so a redeploy loses nothing and never asks for
a fresh QR scan.

- Create a free MongoDB Atlas cluster (M0, 512 MB — the session zip is ~50 MB)
- Under **Network Access**, allow `0.0.0.0/0` (Render egress IPs are not fixed)
- Render dashboard → **Environment** → add `MONGODB_URI`

```
mongodb+srv://<user>:<password>@<cluster>.mongodb.net/whatsapp-bot?retryWrites=true&w=majority
```

URL-encode special characters in the password (`@` → `%40`).

Locally you leave `MONGODB_URI` unset and the session stays in `./sessions` —
no database involved. See `.env.example`.

### 2. Create the service

The repo ships a `render.yaml` blueprint using the **native Node runtime**.
Because there is no Docker image pinning Chromium, `render-build.sh` handles
Puppeteer's browser download: `PUPPETEER_CACHE_DIR` points inside the project
directory, since Render does not deploy `$HOME/.cache` where Puppeteer would
otherwise install it.

### 3. Keep it awake

Point an external cron (cron-job.org, UptimeRobot) at:

```
https://<your-service>.onrender.com/health
```

every 10 minutes. `/health` always returns 200 once the port is bound — it is a
liveness ping, and it must not start failing just because WhatsApp is mid
reconnect. Use `/ready` (503 until the client is usable) for alerting.

### Constraints you need to know

**Memory.** Chromium plus WhatsApp Web needs roughly 1GB. Render's 512MB free and
starter instances OOM-kill the browser partway through login. `render.yaml` sets
`plan: standard` for this reason. On a smaller plan expect the process to die
before it ever reaches ready.

**First login.** Solved by the web UI — open your deployed URL and the QR code
renders as a real image, no log-scraping needed.

**Free-tier spin-down.** The 10-minute ping addresses idle spin-down, but free
instances also have a monthly hour cap. A bot that must stay up 24/7 will exhaust it.

**Terms of service.** `whatsapp-web.js` drives WhatsApp Web through a real
browser; it is not an official API. Automated posting can get an account
restricted. Use an account you can afford to lose, and keep the volume low.

---

## Local testing

```bash
node index.js --check                 # schedules and next run times
node index.js --dry-run --poll=test-poll   # resolve target, send nothing
node index.js                         # full scheduler
curl localhost:3000/health
curl localhost:3000/history
```

To test a real fire without waiting, set a poll's schedule a couple of minutes
ahead (e.g. `'32 14 * * *'`), run `node index.js`, and watch it go.

## Project layout

```
index.js            CLI + process wiring
public/index.html   the web UI (self-contained, no build step)
lib/server.js       HTTP server: static UI, /health, /ready
lib/api.js          JSON API behind the UI
lib/config.js       settings from environment variables
lib/pollSchema.js   one definition of a valid poll, shared by config and API
lib/db.js           shared MongoDB connection
lib/pollStore.js    poll storage (MongoDB `polls` collection)
lib/whatsapp.js     WhatsApp client, auth strategy, chat lookup, poll sending
lib/scheduler.js    cron registration, catch-up, retries, live reload
lib/history.js      send history (MongoDB `history` collection)
lib/notifier.js     failure-alert emails via Resend
lib/lock.js         single-instance guard
lib/mongoStore.js   GridFS session store for RemoteAuth
render.yaml         Render blueprint (native Node runtime)
render-build.sh     Render build command; handles the Puppeteer cache
.env.example        environment variables, including MONGODB_URI and ADMIN_TOKEN
diagnose.js         headful debug run for when injection breaks
```

## API

Everything the UI does is a plain JSON endpoint, so you can script it too. All
`/api/*` routes require `Authorization: Bearer $ADMIN_TOKEN` when that is set.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/status` | Backend + WhatsApp state, all polls with next run |
| GET | `/api/qr` | Current QR as a data URL, or `linked: true` |
| POST | `/api/auth/restart` | Reconnect the client |
| POST | `/api/auth/logout` | Unlink; a new QR follows |
| GET/POST | `/api/polls` | List / create |
| GET/PUT/DELETE | `/api/polls/:id` | Read / update / delete |
| POST | `/api/polls/:id/send` | Send that poll immediately |
| GET | `/api/chats` | Groups and channels, with postability |
| GET | `/api/history?limit=N` | Send history |
| GET | `/api/cron/next?expr=&tz=` | Next 3 run times for a cron expression |
| POST | `/api/alerts/test` | Send a test alert email |

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ADMIN_TOKEN` | Protects the web UI and `/api/*`. Unset = open. **Set this before deploying.** |
| `RESEND_API_KEY`, `ALERT_EMAIL_TO` | Both required to enable failure-alert emails. |
| `ALERT_EMAIL_FROM`, `ALERT_THROTTLE_MINUTES` | Sender address; repeat-suppression window (default 15m). |
| `PUBLIC_URL` | Dashboard URL used for the resend link in alert emails. |
| `MONGODB_URI` | **Required.** Holds polls, history and the WhatsApp session. Include an explicit database name. |

| `WA_CLIENT_ID` | Distinguishes sessions if several bots share a database. Default `poll-bot`. |
| `SESSION_BACKUP_INTERVAL_MS` | How often the session is re-zipped and uploaded. Minimum 60000, default 300000. |
| `TIMEZONE` | IANA zone every schedule is read in. Defaults to `Asia/Kolkata`; `TZ` is honoured too. |
| `CATCHUP_ENABLED`, `CATCHUP_GRACE_HOURS` | Late-send behaviour after downtime. Defaults `true` / `12`. |
| `RETRY_ATTEMPTS`, `RETRY_DELAY_MINUTES` | Per-chat retry on a failed send. Defaults `2` / `5`. |
| `SESSION_PATH` | Scratch dir the browser profile unpacks into. Not durable storage. |
| `PORT` | Health server port. Render sets this automatically. |
| `PUPPETEER_EXECUTABLE_PATH` | Use a system Chromium instead of Puppeteer's download. |

`/health` reports which mode is active as `whatsapp.authMode` (`local` or
`remote`), plus `lastSessionBackupAt` when using MongoDB.

## Troubleshooting

**Stuck after `AUTHENTICATED SUCCESSFULLY`.** The library could not inject into
the current WhatsApp Web build — `authenticated` and `ready` come from the same
internal callback, so silence between them means injection failed. Update first:

```bash
npm i whatsapp-web.js@latest
node diagnose.js          # headful, prints page errors and injection state
```

**Chat not found.** Run `node index.js --list` and copy the name exactly.

**Poll sends but nothing is returned.** Fixed — the bot passes
`waitUntilMsgSent: true`. Without it the library returns before the message is
retrievable and hands back `undefined`.

**Reset authentication.**

```bash
rm -rf sessions/ .wwebjs_cache/
```

**Browser lock error.** Cleared automatically on startup.

## Security

- `.env`, `sessions/`, and `data/` are gitignored. `sessions/` contains your
  login tokens — never share or commit it.
- `.env.example` is safe to share; it holds no secrets.
- Set `ADMIN_TOKEN` before exposing the UI on a public URL.
