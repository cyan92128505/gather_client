# Gather Wave Notifier

A small Node.js service that connects to a Gather space and posts a Telegram
message whenever someone tries to get your attention there.

Talks to Gather through `gather.js`, a small client written for this project in
place of the official `@gathertown/gather-game-client` (whose last release,
43.0.1, dates from 2023 and pulls in dependencies with known vulnerabilities).
It speaks the same protocol: `proto/events.proto` is copied unchanged from
`@gathertown/gather-game-common` 35.0.1 under its ISC license (see
`proto/LICENSE`), and the connection steps are described
at the top of `gather.js`. It subscribes only to the events this service uses,
so it does not download map objects or collision data.

## How it works

The service connects to a Gather space as a headless API client and listens for
the events that mean "someone wants you". It resolves the person named by
`OWNER_NAME` to their player id and notifies only when that person is the
target:

- `playerWaves` - someone waves at you.
- `playerHighFives` - someone high-fives you.
- `playerRings` - someone rings you.
- `playerEntersWhisperV2` - someone starts a whisper with you.
- `playerSpotlights` - you are put in the spotlight (the event is a per-player
  on/off state, replayed on connect; only a switch to on is reported).
- `playerSetsFollowTarget` - someone starts following you.
- `playerRequestsToLead` - someone asks you to follow them.
- `playerChats` - a direct message to you, or a message whose text contains
  your name (a mention).

Everything else in the space is ignored. Repeats of the same event kind from the
same person collapse for `NOTIFY_COOLDOWN_MS` (default 20s) so a burst of rings
is one Telegram message, not ten.

Every event that is seen is written to `logs/app.log` whether or not it triggers
a notification. Set `DEBUG_EVENTS=1` to additionally log other attention-shaped
events (raised hands, emotes, object triggers, door access requests) without
notifying - useful for identifying anything still missing.

## Presence (verified 2026-08-26)

Notifications only exist while you are present in the space: a wave or ring is
aimed at a player, so if you are logged out nobody can even send one. That makes
"stay present" the real problem, not "listen harder".

`presence-test.js` verified that a headless SDK client can hold that presence.
Run it with `make presence-test` (or `make presence-dry` to connect and list
maps without entering). What it established:

- `game.enter()` puts your own account into the space - same uid, one avatar,
  visible to everyone else.
- A browser session and the bot socket **coexist**; neither kicks the other.
- Closing the browser does **not** remove the player. The bot socket keeps the
  presence alive on its own.
- Attention events (wave, ring, whisper, chat) reach the bot socket while it is
  the only connection holding the player.
- The account name is authoritative: a `name` passed to `enter()` is overwritten
  by the server within ~30s, so do not pass one.

Consequence: a headless presence toggle is enough - no headless Chromium, and no
iOS app needed just to stay online. That toggle is what the Telegram commands
below drive.

## Telegram control

The bot is also the control plane, over long polling - no public URL or inbound
port, so it works behind NAT. Commands are accepted only from `TG_CHAT_ID`, and
additionally only from `TG_USER_ID` when that is set (worth setting if the chat
is a group: anyone who finds the bot could otherwise drive your presence).

```
/on [2h]    turn presence on (no duration = until the schedule would flip)
/off [2h]   turn presence off
/auto       drop the manual override, follow the schedule again
/status     presence, schedule, next flip, who is in the space
/hours 09:30-18:30 [mon-fri]    set the work-hours window; /hours off disables it
/who        who is in the space right now
/help       the list above
```

Presence is decided as: a manual override if one is active, otherwise the
work-hours window (default 09:30-18:30 Mon-Fri, `TZ_NAME`). A manual `/on` or
`/off` without a duration expires at the next schedule boundary, so a one-off
never silently becomes permanent.

The desired state lives in `data/state.json` (mounted volume), so a restart
resumes what you set instead of quietly reverting to off - and the service posts
a startup message saying which state it came back in.

Only one process may poll a given bot token. Running `node main.js` locally while
the container is up makes Telegram return 409 conflicts; stop one of them.

## Prerequisites

- Docker and Docker Compose v2 (the `docker compose` command, with a space).
- A Gather API key, a Telegram bot, and a Telegram chat to post into.

That is all that is needed on the host; the application itself runs inside the
container.

## Configuration

Copy `.env.example` to `.env` and fill it in file in the project root:

```
API_KEY=your_gather_api_key
SPACE_ID=xxxxxxxxxxxxxxxx\your-space-name
OWNER_NAME=Display Name To Watch
TG_BOT_TOKEN=123456:ABC...
TG_CHAT_ID=-1001234567890

# optional
NOTIFY_COOLDOWN_MS=20000   # per person+event dedupe window
DEBUG_EVENTS=0             # 1 = log extra events for discovery
```

Never commit `.env`. It is already listed in `.gitignore` and `.dockerignore`,
so it stays on the host and is not baked into the image.

### Where each value comes from

**API_KEY** — create one at https://app.gather.town/apikeys.

**SPACE_ID** — open the space and look at the URL
`https://app.gather.town/app/<id>/<name>`. The space id is the two segments
joined with a backslash: `<id>\<name>` (for example `aBcDeFgHiJkLmNoP\my-space`).

**OWNER_NAME** — the Gather display name of the person you want to be notified
about, copied exactly (see Notes on matching).

**TG_BOT_TOKEN** — create a bot by messaging @BotFather in Telegram and copy the
token it returns.

**TG_CHAT_ID** — the chat the bot will post into:

1. Send any message to the bot. For a group, add the bot to the group and
   mention it (`@yourbot`).
2. Open `https://api.telegram.org/bot<TG_BOT_TOKEN>/getUpdates` in a browser.
3. Read `result[].message.chat.id`. Direct chats are positive numbers; groups
   are negative; supergroups start with `-100`.

If `getUpdates` returns nothing, send the message again — updates are
short-lived. If the bot previously had a webhook configured, call
`https://api.telegram.org/bot<TG_BOT_TOKEN>/deleteWebhook` once, then retry.

## Deploy

```
make up        # build the image and start the container (detached)
make logs      # follow logs; look for "connected? true" and the owner name
```

To make the service come back automatically after a host reboot, run once:

```
make enable    # enable the Docker daemon on boot (needs sudo)
```

With `restart: unless-stopped` set in `docker-compose.yml`, the container is
brought back after a reboot as long as the Docker daemon is enabled on boot.

### Verify

With the service running, have someone wave at `OWNER_NAME` in the space. A
Telegram message with sound should arrive. A wave between two other people
should arrive silently.

## Make targets

| Command        | Action                                                  |
| -------------- | ------------------------------------------------------- |
| `make up`      | Build the image and start the container (detached)      |
| `make down`    | Stop and remove the container                           |
| `make restart` | Restart the service                                     |
| `make logs`    | Follow the logs                                         |
| `make ps`      | Show container status                                   |
| `make build`   | Rebuild the image only                                  |
| `make enable`  | One-time: enable the Docker daemon on boot (needs sudo) |
| `make presence-dry`  | Connect only: list maps and who is online, never enter |
| `make presence-test` | Enter the space by hand to re-verify presence behaviour |

## Notes

- `OWNER_NAME` is matched exactly against the Gather display name. Leading and
  trailing whitespace is trimmed; the rest is case-sensitive. If it does not
  match, the owner's waves are treated like anyone else's (silent).
- Gather display names are not unique. If two people share a name, both will
  trigger the loud notification.
- If the watched person renames themselves in Gather, update `OWNER_NAME` and
  redeploy with `make up`.

## Local development

Requires Node.js 20.12 or newer (for `process.loadEnvFile` and global `fetch`).

```
npm install
# create .env as described above
npm start
```