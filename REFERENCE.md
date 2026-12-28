# EFZ Ranked Match server reference

A list of the server's interfaces, written from the code in `src` (as of 2026-12-27).
日本語版: [REFERENCE.ja.md](REFERENCE.ja.md)

- Runtime: Node.js (runs TypeScript directly) and PostgreSQL. The only dependencies are `pg` and `ws`.
- Start: `npm start` (`node src/main.ts`). Tests: `npm test`.
- There are three interfaces: **HTTP** (registration, lookups, result reports), **WebSocket** (queueing, match and game notifications) and **UDP** (address lookup and relay).

Terms: a **match** is one pairing of two players (first to two wins). A **game** is one fight inside a match.

## Contents

1. [Common rules](#1-common-rules)
2. [HTTP: open endpoints](#2-http-open-endpoints)
3. [HTTP: player endpoints (token required)](#3-http-player-endpoints-token-required)
4. [HTTP: admin endpoints](#4-http-admin-endpoints)
5. [HTTP: recorder endpoints](#5-http-recorder-endpoints)
6. [WebSocket](#6-websocket)
7. [UDP (address lookup and relay)](#7-udp-address-lookup-and-relay)
8. [Error codes](#8-error-codes)
9. [Settings (environment variables)](#9-settings-environment-variables)
10. [Log lines](#10-log-lines)

---

## 1. Common rules

| Item | Rule |
|---|---|
| Format | Requests and responses are JSON (UTF-8). Only replay bodies are raw bytes |
| Authentication | `Authorization: Bearer <token>`. The token is returned once, at registration (the server keeps only its hash) |
| Times | UNIX time in milliseconds, everywhere |
| IDs | Players, matches and replays all use UUIDs |
| Roles | `host` / `guest`. The server picks them for each match |
| Modes | `ranked` / `free`. When queueing, `both` (search in both) is also accepted |
| Request size | JSON up to 64,000 characters. Replays up to 2 MB per file |
| Errors | `{ "error": "<code>", "message": "<text>" }`. HTTP statuses are in [section 8](#8-error-codes). Messages are in Japanese |

---

## 2. HTTP: open endpoints

No authentication. These never return IDs, tokens or addresses.

### `GET /healthz`
Liveness check. `{ "ok": true }`.

### `GET /stats`
Current counts and running totals. CORS is allowed (readable from other web pages). Cached for 5 seconds.

```json
{
  "online": 3,
  "queue": { "ranked": 1, "free": 2 },
  "matches": 1,
  "lobby": { "users": 0, "global": 0 },
  "maintenance": null,
  "notice": null,
  "totals": { "players": 73, "matches": 900, "played": 544, "games": 1200, "done24h": 12 }
}
```

| Field | Meaning |
|---|---|
| `online` | Players connected over WebSocket |
| `queue.ranked` / `queue.free` | Players searching. A `both` player is counted in each |
| `matches` | Matches in progress (found, connecting or playing) |
| `lobby` | Players in a Concerto lobby (`global` = the public lobby) |
| `maintenance` | `{ message, since, etaAt }` during maintenance, otherwise `null` |
| `notice` | Advance notice of maintenance `{ message, startAt, etaMinutes }`, or `null` |
| `totals.played` | Matches with at least one game played. `done24h` = matches finished in the last 24 hours |

### `GET /stats/history?hours=48`
Player counts sampled every few minutes. CORS allowed, cached for 60 seconds.
`{ intervalMs, fields: ["t","online","ranked","free","playing"], points: [...] }`

### `GET /stats/matches?hours=48`
Finished matches per hour (declined, aborted and disputed matches are not counted). `hours` is 1 to 168. CORS allowed, cached for 60 seconds.
`{ bucketMs: 3600000, start, ranked: [..], free: [..] }`

### `GET /stats/ranking?limit=100`
The current ranking. `limit` is 1 to 200. CORS allowed, cached for 30 seconds. No IDs.
`{ total, placement, players: [{ position, name, tier, tierName, points, games }] }`
`placement` is the number of players still in placement games.

### `GET /titles`
The title catalog. Clients fetch and keep it.
`{ version, titles: [{ id, sort, kind, param, name: { ja, en }, image? }], characters: [{ id, name: { ja, en } }], maxYears }`
`image` and `images` are present only where images exist. The images are transparent PNG plates kept on Google Drive; the server holds only their file ids.
- `image`: `{ ja?: "<fileId>", en?: "<fileId>" }` for a title with a fixed name. On a title that takes a character or years, it is the version shown before one is chosen. Use your language, or `ja` if it is missing.
- `images`: `{ ja?: { "<character id or years>": "<fileId>" }, en?: { ... } }` for a title that takes a character or a number of years.
- Build the address by replacing `{fileId}` in the top-level `imageUrl` (present only when at least one title has an image). Keep the file under its `fileId` and fetch again when the id changes.
- `ranks`: `[{ tier, image: { ja?: "<fileId>", en?: "<fileId>" } }]` lists the ranks (not titles) that are shown as an image. Present only when at least one rank has an image. `tier` is the rank number, the same as in `rank.tier`, `tier`, `rankTier`, `tierBefore` and `tierAfter`.
- A title, rank, language or combination with no entry is shown as text.

### `GET /chat/phrases`
The preset chat phrases.
`{ version, categories: [{ id, name: { ja, en } }], phrases: [{ id, category, text: { ja, en } }] }`

### `POST /auth/register`
Creates a player. Up to 60 registrations per hour from one IP (configurable).

- Request: `{ "name": "display name", "region": "jp" }` (`region` is optional)
- Response: `{ "id": "<UUID>", "token": "<token>" }`
- The name is 1 to 20 characters with no control characters (`invalid_name`).

### `POST /auth/claim`
Exchanges a claim code for a new token. The old token stops working and the old connection is closed (close code 4003).

- Request: `{ "code": "<claim code>" }`
- Response: `{ "id", "name", "token" }`
- Up to 10 wrong codes per 10 minutes from one IP (`rate_limited`). A wrong code is `invalid_code`.

---

## 3. HTTP: player endpoints (token required)

### Profile

| Endpoint | What it does |
|---|---|
| `GET /me` | Your basic profile (see "Profile shape" below) |
| `PATCH /me` | Change your display name. Request `{ "name" }`. Refused during a match (`in_match`) and while searching (`in_queue`) |
| `GET /me/profile` | Detailed profile (record, characters used, recent matches) |
| `GET /players/<ID>/profile` | Another player's detailed profile. 404 for a disabled account |
| `PUT /me/title` | Choose the title to show. Request `{ "title", "char", "years" }`. `title: null` lets the server pick. A title you do not own is `bad_title` |
| `POST /me/claim-code` | Issue a claim code (for moving to another PC). Response `{ code, expiresAt }`. Valid for 24 hours |

**Profile shape** (`GET /me` and others)

```json
{
  "id": "…", "name": "…",
  "placement": false, "placementGamesLeft": 0,
  "rank": { "tier": 11, "name": "二段", "points": 45 },
  "games": 120,
  "free": { "games": 40, "wins": 22 },
  "titles": [ … ],
  "bannedUntil": null
}
```

The title currently shown (`title`, `titleChar`, `titleYears`) is also included. While `placement` is `true`, `rank` is `null`. Rank names are returned in Japanese.

The **detailed profile** adds:

| Field | Content |
|---|---|
| `rating` | Rating (integer). `null` during placement |
| `presence` | `in_match` / `searching` / `online` / `offline` |
| `record` | `{ wins, losses, draws }` for each of `ranked` / `free` / `custom` |
| `characters` | Characters used `{ name, games, wins }` (most used first, up to 12) |
| `recent` | The last 20 matches `{ matchId, at, mode, opponent, opponentId, result, score: { me, opp }, ratingDelta }` |

### Lists

| Endpoint | What it does |
|---|---|
| `GET /players?page=0` | All registered players (50 per page), online players first. Profile shape plus `position` and `presence` |
| `GET /leaderboard?page=0` | The ranking (50 per page). Profile shape plus `position` |
| `GET /players/<ID>/matches` | That player's matches `{ id, mode, state, hostId, guestId, winnerId, games }`. This endpoint does not check the token |

### Reporting results

#### `POST /matches/<match ID>/games`
Both players send this after every game.

```json
{ "game_no": 1, "winner": "host", "host_char": "…", "guest_char": "…", "replay_hash": "…" }
```

- Response: `{ "ok": true }`
- `winner` is `host` or `guest`. `game_no` is 1 to 3 (up to 999 in rematch and invite matches).
- Accepted only while the match is connecting or playing (otherwise `bad_state`).
- If the two reports agree, the game is confirmed. If they disagree, the game is void (`match.disputed` over WebSocket). With one report only, it is confirmed after 60 seconds.
- Re-sending a game that is already confirmed does nothing.

### Replays and videos

| Endpoint | What it does |
|---|---|
| `POST /matches/<match ID>/replays?game_no=1` | Upload a replay. The body is the raw file. Participants of that match only |
| `GET /matches/<match ID>/replays` | Replays of that match `{ id, playerId, gameNo, sha256, size, createdAt, video }` |
| `GET /replays/<replay ID>` | Download a replay |
| `GET /replays/<replay ID>/video` | Where to download the video `{ url, size, name }`. The video itself does not pass through the server |
| `GET /me/replays` | Your matches that have replays (newest first, 30) |
| `GET /replays?…` | Search replays on the server (grouped by match, newest first) |

Upload rules:

- The response is `{ id, sha256, size, duplicate }`. Sending the same content again gives `duplicate: true`.
- Replays are kept **only for matches where both players allowed it**. Otherwise nothing is stored and the response is `{ "skipped": "both_consent_required" }`.
- Replays of rematch and invite matches are refused (`forbidden`).
- Limits: 2 MB per file, 8 files per player per match, 8 MB per match in total.

Search filters (all optional):

| Filter | Meaning |
|---|---|
| `player` | A player's name (partial match, case-insensitive) |
| `char` | A character (partial match) |
| `mode` | `ranked` / `free` |
| `from` / `to` | Time range (milliseconds) |
| `mine=1` | Your own matches only |
| `video=1` | Only matches where at least one game has a video |
| `limit` / `offset` | Page size (1 to 100, default 30) and start position |

---

## 4. HTTP: admin endpoints

These need the admin secret (16 characters or more) in the `x-admin-token` header. On a server with no admin secret set, they answer 404 as if they did not exist.
An ID can be given in full or as its first 8 or more characters. If it does not identify one player, the answer is 409 (`ambiguous`).

| Endpoint | What it does |
|---|---|
| `GET /admin/maintenance` | Current maintenance state and counts |
| `POST /admin/maintenance` | Turn maintenance on or off, or set a notice (below) |
| `GET /admin/player/<ID>` | Support lookup (read-only): the player, a count of end reasons, the last 30 matches |
| `POST /admin/player/<ID>/disable` | Stop an account (not deleted, reversible). A live connection is closed (close code 4004) |
| `POST /admin/player/<ID>/enable` | Restore a stopped account |
| `POST /admin/player/<ID>/claim-code` | Issue a claim code (for a player who lost their token) |
| `GET /admin/empty-players?minAgeDays=14` | Candidates for empty-account cleanup (read-only) |
| `POST /admin/empty-players/disable` | Stop the listed accounts. Request `{ "ids": [..] }` (up to 50) |
| `POST /admin/empty-players/delete` | Delete the listed accounts. Request `{ "ids": [..] }` (up to 50). **Cannot be undone** |
| `POST /admin/titles/reload` | Reload the title catalog from the database |
| `POST /admin/chat/reload` | Reload the chat phrases from the database |

**Maintenance** (`POST /admin/maintenance`)

- On: `{ "on": true, "message": "…", "etaMinutes": 15 }`
- Off: `{ "on": false }`
- Notice only: `{ "notice": { "startAt": <ms>, "message": "…", "etaMinutes": 15 } }`. Cancel with `{ "notice": null }`

During maintenance the server makes no new matches. Players stay in the queue and matches in progress continue. The state is in memory only, so recreating the server clears it.

---

## 5. HTTP: recorder endpoints

For the PC that turns replays into videos. These need a secret (16 characters or more) in the `x-recorder-token` header. Without one set, they answer 404.

| Endpoint | What it does |
|---|---|
| `GET /recorder/pending` | Replays waiting to be recorded (oldest first) and the number of videos made |
| `GET /recorder/next` | The next replay to record, or `{ "none": true }` |
| `GET /recorder/replays/<replay ID>` | The replay file |
| `PUT /recorder/videos/<key>` | Register a video. Request `{ "fileId", "size" }` (the Drive file ID, not the video) |
| `POST /recorder/videos/<key>/failed` | Record a failed recording |
| `POST /recorder/deletes` | Files to delete from Drive `{ fileIds }`. Once handed over, they leave the ledger |

---

## 6. WebSocket

### Connecting

```
wss://<host>/ws?token=<token>&ver=<version>&src=<launcher or mod>
```

- A wrong token is refused with 401.
- `ver` and `src` are optional: letters, digits and `. - _`, up to 24 characters. They go to the operation log and the match record.
- The server pings every 15 seconds and drops a connection that does not answer.
- One message can be up to 64,000 bytes.

**Close codes**

| Code | Meaning |
|---|---|
| 4001 `replaced` | Another connection came in for the same account (the newer one stays) |
| 4002 `in_match` | During a match, a connection came from the other client kind (launcher ⇄ mod). The new one is refused |
| 4003 `token_changed` | The token was replaced through a claim code |
| 4004 `account_disabled` | The account was stopped |

### Client → server

Every message is `{ "type": "…", … }`. On failure the server answers `{ "type": "error", "code", "message" }`.

| type | Fields | What it does |
|---|---|---|
| `queue.join` | `mode`, `endpoint`, `natScore`, `replayConsent` | Start searching. `mode` is `ranked` (default) / `free` / `both` |
| `queue.leave` | | Stop searching |
| `match.accept` | `matchId` | Accept the match that was found |
| `match.decline` | `matchId` | Decline it |
| `match.connected` | `matchId`, `perGame` | Connected to the opponent. `perGame: true` is for clients that reconnect for every game |
| `game.continue` | `matchId`, `endpoint` | Go on to the next game |
| `match.leave` | `matchId` | Quit the match after at least one game (no penalty) |
| `match.abort` | `matchId`, `reason`, `detail` | Report an abort. `reason` is `self` (the game closed) / `quit` (aborted by choice) / `remote` (the opponent closed first; logged only). `detail` is up to 40 lowercase letters, digits and `_` |
| `rematch.request` | `matchId`, `endpoint` | Ask the opponent of a finished match for a rematch |
| `rematch.leave` | `matchId` | Close the rematch |
| `custom.invite` | `targetId`, `endpoint` | Invite a specific player (one invite at a time) |
| `custom.respond` | `fromId`, `accept`, `endpoint` | Answer an invite |
| `custom.cancel` | | Cancel your invite |
| `presence.lobby` | `on`, `kind` | Entered or left a Concerto lobby (counted only). `kind` is `global` / `room` |
| `chat.say` | `phrase`, `charId` | Send a preset phrase (by number). Messages sent too fast are dropped silently |
| `chat.history` | | Get the last 30 phrases |
| `ping` | | Answered with `{ "type": "pong" }` |

`endpoint` is `{ "host": "<IPv4>", "port": <1-65535> }`: your own outside address, as found with the UDP `WHO` packet ([section 7](#7-udp-address-lookup-and-relay)). If both players send one, each receives the other's address.

### Server → client

**Until the match starts**

| type | Fields | Meaning |
|---|---|---|
| `match.found` | `matchId`, `role`, `mode`, `replayBoth`, `opponent: { name, rank, rankTier, title, titleChar, titleYears }`, `acceptWithinMs` | An opponent was found. Answer within `acceptWithinMs` (20 seconds) |
| `match.cancelled` | `matchId`, `reason` | The match did not start. See the reasons below |
| `match.start` | `matchId`, `role`, `mode`, `replayBoth`, `custom`, `peer`, `relayKey` | Both accepted. Start connecting |

`reason` in `match.cancelled`:

| reason | Meaning |
|---|---|
| `declined` | You declined, or did not answer in time |
| `opponent_declined` | The opponent declined |
| `opponent_timeout` | The opponent did not answer in time |
| `opponent_disconnected` | The opponent's connection dropped |
| `expired` | You accepted too late (the match was already over) |

`peer` in `match.start` is the opponent's address `{ host, port }`. It is `null` if either player did not send an address; use the relay in that case. `relayKey` is your own key for registering with the UDP relay.

**During and after play**

| type | Fields | Meaning |
|---|---|---|
| `game.result` | `matchId`, `mode`, `gameNo`, `won`, `score`, `myWins`, `oppWins`, `profile`, `newTitles`, `change`, `opponent: { name, change }`, `canLeave`, `between` | A game was confirmed. Includes the change in rank and points |
| `game.next` | `matchId`, `role`, `mode`, `custom`, `gameNo`, `peer`, `relayKey` | Go on to the next game (for clients that reconnect per game; the key is new) |
| `match.result` | `matchId`, `mode`, `won`, `games`, `gameResults`, `profile`, `newTitles`, `score`, `change`, `opponent`, `ended`, `leftBy` | The match is over. `won` is `null` for a draw. If someone quit, `ended: "left"` and `leftBy: "me"` / `"opponent"` |
| `match.disputed` | `matchId`, `gameNo` | The two reports disagreed. That game is void |

**Rematch and invites**

| type | Fields | Meaning |
|---|---|---|
| `rematch.offered` | `matchId`, `from` | The opponent asked for a rematch |
| `rematch.declined` | `matchId`, `reason` | No rematch. `reason` is `left` / `busy` / `timeout` (30 seconds) |
| `rematch.left` | `matchId` | The opponent left |
| `custom.invited` | `fromId`, `from`, `withinMs` | You were invited (answer within 30 seconds) |
| `custom.declined` | `reason`, `name` | The invite failed. `reason` is `declined` / `busy` / `offline` / `timeout` / `maintenance` |
| `custom.cancelled` | `fromId` | The invite was cancelled |

Rematch and invite matches do not change ratings or ranks, have no game limit, and keep no replays. When one starts, `match.start` arrives with `custom: true`.

**Other**

| type | Fields | Meaning |
|---|---|---|
| `maintenance` | `on`, `message`, `etaAt` | Maintenance started or ended. Also sent to anyone who connects during it |
| `chat.msg` | `id`, `at`, `phrase`, `charId`, `from: { name, title, titleChar, titleYears }`, `mine` | A phrase was sent (to everyone connected) |
| `chat.history` | `items` | The answer to `chat.history` |
| `pong` | | The answer to `ping` |
| `error` | `code`, `message` | Something was wrong with what you sent |

### One match, start to end

```
A, B → queue.join
          ← match.found            (answer within 20 seconds)
A, B → match.accept
          ← match.start            (peer / relayKey)
       (UDP: connect directly; fall back to the relay)
A, B → match.connected
       (play one game)
A, B → POST /matches/<ID>/games
          ← game.result
       (repeat until someone has two wins)
          ← match.result
```

---

## 7. UDP (address lookup and relay)

The default port is 8081 (the deploy files use 18081). It does two things.

- **Address lookup**: tells a client how it looks from outside (IP and port).
- **Relay**: passes data between two players who cannot connect directly.

**Control packet** = `EF 5A 50 01` (4 bytes) + type (1 byte) + payload

| Type | Direction | Payload | Meaning |
|---|---|---|---|
| `W` (0x57) WHO | → server | none | Ask for your own address |
| `I` (0x49) INFO | ← server | `{"host","port"}` (JSON) | The answer to WHO |
| `R` (0x52) REG | → server | the relay key (text) | Register with the relay. The key is `relayKey` from `match.start` / `game.next` |
| `K` (0x4B) OK | ← server | none | Registered |
| `Y` (0x59) READY | → server → peer | passed as is | The host side is ready. Forwarded to the registered peer |

**Data**: a packet that does not start with those 4 bytes is game data. Only packets from a registered address are forwarded, unchanged, to the peer.

- Two keys are made when a match starts. They are valid for 2 hours.
- A registration with a wrong key is dropped silently.
- Data and READY packets that arrive before the peer has registered have nowhere to go and are dropped.

---

## 8. Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `unauthorized` | 401 | No token, or a wrong one |
| `account_disabled` | 401 | The account is stopped |
| `forbidden` | 403 | Not allowed (for example, a match you are not in) |
| `not_found` | 404 | Not found |
| `ambiguous` | 409 | The ID is too short to identify one player (admin) |
| `too_large` | 413 | Too large |
| `rate_limited` | 429 | Too many attempts (registration, wrong claim codes) |
| `bad_request` | 400 | Malformed |
| `invalid` | 400 | A bad value (`mode`, `winner`, `game_no` and so on) |
| `invalid_name` | 400 | The display name cannot be used (1 to 20 characters, no control characters) |
| `invalid_code` | 400 | The claim code is wrong or expired |
| `bad_state` | 400 | Not accepted in the current state |
| `in_match` | 400 | In a match |
| `in_queue` | 400 | Searching |
| `busy` / `offline` | 400 | The invited player is in a match / offline |
| `banned` | 400 | Under a penalty (ranked only; free play is still open) |
| `maintenance` | 400 | Under maintenance |
| `bad_title` / `bad_title_char` / `bad_title_years` | 400 | A bad title choice |
| `empty` | 400 | Empty body (replay) |

Over WebSocket the same codes arrive as `{ "type": "error", "code", "message" }`.

---

## 9. Settings (environment variables)

| Name | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | HTTP / WebSocket port |
| `UDP_PORT` | 8081 | UDP port |
| `DATABASE_URL` | none | PostgreSQL connection. Without it the server runs in memory and loses everything on restart |
| `TRUST_PROXY` | none | `1` trusts `X-Forwarded-For` from the proxy in front |
| `REGISTER_LIMIT_PER_HOUR` | 60 | Registrations per hour from one IP. 0 = no limit |
| `ADMIN_TOKEN` | none | Admin secret (16+ characters). Without it the admin endpoints answer 404 |
| `RECORDER_TOKEN` | none | Recorder secret (16+ characters). Without it the recorder endpoints answer 404 |
| `WINS_NEEDED` | 2 | Wins needed to take a match |
| `ANY_RATING_AFTER_MS` | 60000 | After waiting this long, the rating limit is lifted |
| `RECENT_RELAX_MS` | 30000 | How long before you can meet a recent opponent again (the deploy files use 10000) |
| `PAIR_COOLDOWN_MS` | 60000 | How long the same two players are kept apart after a decline or no answer |
| `CONTINUE_TIMEOUT_MS` | 120000 | How long to wait for the answer on the next game |
| `LOW_PRIORITY_NAMES` | none | Names to match last, so that people meet people first (comma-separated) |
| `BOT_MATCH_DELAY_MS` | 45000 | How long a person waits before being matched with a low-priority name |
| `SAMPLE_MS` | 300000 | Interval for recording player counts |
| `REPLAY_MAX_TOTAL_MB` | 5120 | Total replay storage. Over it, the oldest are deleted. 0 = no limit |
| `REPLAY_RETENTION_DAYS` | 0 | Days to keep replays. 0 = no expiry |
| `VIDEO_DIR` | none | Where the video ledger is kept. Without it, memory only |
| `VIDEO_RETENTION_DAYS` | 60 | Days to keep a video in the ledger |
| `VIDEO_MAX_COUNT` | 600 | Videos kept in the ledger (the deploy files use 1000) |

Secrets and the database password go in `deploy/.env` (not tracked). Setup steps are in `deploy/README.md`.

---

## 10. Log lines

The server log never contains IPs or tokens. Match IDs are cut to their first 8 characters.

| Line starts with | Meaning |
|---|---|
| `ws connect` | A connection. `name` `id` `online` `ver` `src` |
| `ws close` | A disconnection. `reason` (`normal` / `abnormal` / `heartbeat_timeout` / `replaced` / `code_<number>`) and seconds connected. `(old_socket)` marks an old connection that was replaced |
| `ws replace` / `ws reject` | Replaced by a newer connection / refused because a match was in progress |
| `udp reg` | Relay registration. `role`, and whether the peer is registered |
| `udp ready` | The READY signal. `relayed=yes` / `no (peer_not_registered)` |
| `udp data` | Count of relayed packets (only the 1st, 10th, 100th, 1000th…) |
| `udp reg_rejected` | Registrations with a wrong key (summed, at most once per 10 seconds) |
| `maintenance` | Maintenance switched or a notice set |
| `claim code issued` / `claim code used` | Claim codes issued and used |
| `account disabled` / `account enabled` | Accounts stopped and restored |
| `empty accounts disabled` / `deleted` | Empty-account cleanup |
| `titles reloaded` / `chat phrases reloaded` | Catalogs reloaded |
| `video registered` / `video failed` | Videos registered and failed |

---

## About this document

- Written by reading `src` (`server.ts`, `service.ts`, `udp.ts` and others). It was not checked by sending requests to a running server.
- The numbers in the examples are placeholders that show the shape only.
- How opponents are chosen and how ratings are calculated are not covered here.
- The full list of match end reasons (`end_reason`) is not included.
- Translated from the Japanese original.
