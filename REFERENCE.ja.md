# EFZ ランクマッチ サーバー リファレンス

`src` のコード（2026-12-27 時点）から起こした、窓口の一覧です。
English: [REFERENCE.md](REFERENCE.md)

- 実行環境: Node.js（TypeScript をそのまま実行）、PostgreSQL。依存は `pg` と `ws` だけ。
- 起動: `npm start`（`node src/main.ts`）。テスト: `npm test`。
- 窓口は3つ: **HTTP**（登録・参照・結果の報告）、**WebSocket**（待機・成立・進行の通知）、**UDP**（アドレスの確認と中継）。

## 目次

1. [共通の決まり](#1-共通の決まり)
2. [HTTP: だれでも使える窓口](#2-http-だれでも使える窓口)
3. [HTTP: プレイヤー用（トークンが必要）](#3-http-プレイヤー用トークンが必要)
4. [HTTP: 運営用](#4-http-運営用)
5. [HTTP: 録画役用](#5-http-録画役用)
6. [WebSocket](#6-websocket)
7. [UDP（アドレスの確認と中継）](#7-udpアドレスの確認と中継)
8. [エラーコード](#8-エラーコード)
9. [設定（環境変数）](#9-設定環境変数)
10. [運用ログの行](#10-運用ログの行)

---

## 1. 共通の決まり

| 項目 | 内容 |
|---|---|
| 形式 | 要求・応答とも JSON（UTF-8）。リプレイの本体だけ、バイト列そのまま |
| 認証 | `Authorization: Bearer <トークン>`。トークンは登録のときに1度だけ返る（サーバーはハッシュだけを持つ） |
| 時刻 | すべて、UNIX 時刻のミリ秒 |
| ID | プレイヤー・試合・リプレイとも UUID |
| 役割 | `host` / `guest`。試合ごとにサーバーが決める |
| モード | `ranked` / `free`。待機のときだけ `both`（両方で探す）も指定できる |
| 要求の大きさ | JSON は 64,000 文字まで。リプレイは 1 ファイル 2 MB まで |
| エラー | `{ "error": "<コード>", "message": "<説明>" }`。HTTP の状態は [8 章](#8-エラーコード) |

---

## 2. HTTP: だれでも使える窓口

認証は要りません。個人を特定する情報（ID・トークン・アドレス）は返しません。

### `GET /healthz`
生存確認。`{ "ok": true }`。

### `GET /stats`
いまの人数と、これまでの合計。CORS を許可（外部の WEB ページから読める）。キャッシュ 5 秒。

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

| 項目 | 意味 |
|---|---|
| `online` | WebSocket でつながっている人数 |
| `queue.ranked` / `queue.free` | 探している人数。`both` の人は、両方に数える |
| `matches` | 進行中の試合（成立・接続中・対戦中） |
| `lobby` | Concerto のロビーにいる人数（`global` は、公開ロビー） |
| `maintenance` | メンテナンス中なら `{ message, since, etaAt }`、通常は `null` |
| `notice` | メンテナンスの予告 `{ message, startAt, etaMinutes }`、無ければ `null` |
| `totals.played` | 1 本以上遊ばれた試合の数。`done24h` は、直近 24 時間に最後まで進んだ試合 |

### `GET /stats/history?hours=48`
数分ごとの人数の記録。CORS 許可、キャッシュ 60 秒。
`{ intervalMs, fields: ["t","online","ranked","free","playing"], points: [...] }`

### `GET /stats/matches?hours=48`
1 時間ごとの、最後まで進んだ試合の数（辞退・中断・判定の食い違いは含めない）。`hours` は 1〜168。CORS 許可、キャッシュ 60 秒。
`{ bucketMs: 3600000, start, ranked: [..], free: [..] }`

### `GET /stats/ranking?limit=100`
現在のランキング。`limit` は 1〜200。CORS 許可、キャッシュ 30 秒。ID は含めない。
`{ total, placement, players: [{ position, name, tier, tierName, points, games }] }`
`placement` は、まだ認定戦の途中の人数。

### `GET /titles`
称号の一覧。アプリが取って保存する。
`{ version, titles: [{ id, sort, kind, param, name: { ja, en }, image? }], characters: [{ id, name: { ja, en } }], maxYears }`
`image`・`images` は、画像のあるところにだけ付く。画像は透過 PNG のプレートで、本体は Google ドライブにあり、サーバーはファイル ID だけを持つ。
- `image`: `{ ja?: "<fileId>", en?: "<fileId>" }`。名前の決まっている称号の画像。〇〇のある称号では、選ぶ前の「〇〇」のままの版。自分の言語が無ければ `ja` を使う。
- `images`: `{ ja?: { "<キャラの id、または年数>": "<fileId>" }, en?: { ... } }`。〇〇のある称号（キャラ・年数）の画像。
- アドレスは、いちばん外側の `imageUrl` の `{fileId}` を置き換えて作る（`imageUrl` は、画像のある称号が 1 つでもあるときだけ付く）。`fileId` の名前で保存し、`fileId` が変わったら取り直す。
- `ranks`: `[{ tier, image: { ja?: "<fileId>", en?: "<fileId>" } }]`。画像で出す段位（称号ではなく、段位そのもの）。画像のある段位が 1 つでもあるときだけ付く。`tier` は段位の番号で、`rank.tier`・`tier`・`rankTier`・`tierBefore`・`tierAfter` と同じもの。
- 載っていない称号・段位・言語・組み合わせは、文字で出す。

### `GET /chat/phrases`
定型文チャットの一覧。
`{ version, categories: [{ id, name: { ja, en } }], phrases: [{ id, category, text: { ja, en } }] }`

### `POST /auth/register`
新しいプレイヤーを作る。同じ IP からは、1 時間に 60 回まで（設定で変えられる）。

- 要求: `{ "name": "表示名", "region": "jp" }`（`region` は省略可）
- 応答: `{ "id": "<UUID>", "token": "<トークン>" }`
- 表示名は 1〜20 文字。制御文字は使えない（`invalid_name`）。

### `POST /auth/claim`
引き継ぎコードを、新しいトークンと交換する。古いトークンは使えなくなり、古い接続は切れる（終了コード 4003）。

- 要求: `{ "code": "<引き継ぎコード>" }`
- 応答: `{ "id", "name", "token" }`
- 間違いは、同じ IP から 10 分に 10 回まで（`rate_limited`）。間違いは `invalid_code`。

---

## 3. HTTP: プレイヤー用（トークンが必要）

### プロフィール

| 窓口 | 内容 |
|---|---|
| `GET /me` | 自分の基本情報（下の「プロフィールの形」） |
| `PATCH /me` | 表示名の変更。要求 `{ "name" }`。対戦中（`in_match`）と、探している間（`in_queue`）は変えられない |
| `GET /me/profile` | 詳しいプロフィール（戦績・使用キャラクター・直近の対戦） |
| `GET /players/<ID>/profile` | ほかの人の詳しいプロフィール。無効化された人は 404 |
| `PUT /me/title` | 表示する称号を選ぶ。要求 `{ "title", "char", "years" }`。`title: null` で、おまかせ。持っていない称号は `bad_title` |
| `POST /me/claim-code` | 引き継ぎコードを出す（PC を替えるとき）。応答 `{ code, expiresAt }`。有効は 24 時間 |

**プロフィールの形**（`GET /me` など）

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

このほかに、いま表示している称号（`title`, `titleChar`, `titleYears`）が付きます。`placement` が `true` の間は `rank` が `null` です。

**詳しいプロフィール**は、上に加えて次が付きます。

| 項目 | 内容 |
|---|---|
| `rating` | レート（整数）。認定戦の間は `null` |
| `presence` | `in_match` / `searching` / `online` / `offline` |
| `record` | `ranked` / `free` / `custom` ごとの `{ wins, losses, draws }` |
| `characters` | 使用キャラクター `{ name, games, wins }`（多い順、12 件まで） |
| `recent` | 直近の対戦 20 件 `{ matchId, at, mode, opponent, opponentId, result, score: { me, opp }, ratingDelta }` |

### 一覧

| 窓口 | 内容 |
|---|---|
| `GET /players?page=0` | 登録済みの全員（1 ページ 50 人）。オンラインの人が先。プロフィールの形に `position` と `presence` が付く |
| `GET /leaderboard?page=0` | ランキング（1 ページ 50 人）。プロフィールの形に `position` が付く |
| `GET /players/<ID>/matches` | その人の試合 `{ id, mode, state, hostId, guestId, winnerId, games }`。この窓口は、トークンを確かめない |

### 結果の報告

#### `POST /matches/<試合ID>/games`
1 本が終わるたびに、両方のプレイヤーが送る。

```json
{ "game_no": 1, "winner": "host", "host_char": "…", "guest_char": "…", "replay_hash": "…" }
```

- 応答: `{ "ok": true }`
- `winner` は `host` か `guest`。`game_no` は 1〜3（再戦・招待の試合は 999 まで）。
- 受け付けるのは、試合が「接続中」か「対戦中」のときだけ（それ以外は `bad_state`）。
- 2 人の報告が合えば確定。食い違うと、その本は無効（WebSocket で `match.disputed`）。片方だけなら、60 秒後に確定。
- すでに確定した本を送り直しても、何も起きない。

### リプレイと動画

| 窓口 | 内容 |
|---|---|
| `POST /matches/<試合ID>/replays?game_no=1` | リプレイを預ける。本体はバイト列そのまま。その試合の参加者だけ |
| `GET /matches/<試合ID>/replays` | その試合のリプレイの一覧 `{ id, playerId, gameNo, sha256, size, createdAt, video }` |
| `GET /replays/<リプレイID>` | リプレイの本体をダウンロード |
| `GET /replays/<リプレイID>/video` | 動画のダウンロード先 `{ url, size, name }`。本体はサーバーを通らない |
| `GET /me/replays` | 自分の試合のうち、リプレイがあるもの（新しい順、30 件） |
| `GET /replays?…` | サーバーにあるリプレイの検索（試合ごと、新しい順） |

預けるときの決まり:

- 応答は `{ id, sha256, size, duplicate }`。同じ中身を送ると `duplicate: true`。
- **両方のプレイヤーが許可した試合だけ**預かる。そうでない試合は、保存せずに `{ "skipped": "both_consent_required" }` を返す。
- 再戦・招待の試合のリプレイは、受け付けない（`forbidden`）。
- 上限は、1 ファイル 2 MB、1 人が 1 試合に 8 個、1 試合の合計 8 MB。

検索の条件（すべて省略可）:

| 条件 | 内容 |
|---|---|
| `player` | 対戦者の名前（部分一致、大文字と小文字は区別しない） |
| `char` | キャラクター（部分一致） |
| `mode` | `ranked` / `free` |
| `from` / `to` | 日時（ミリ秒） |
| `mine=1` | 自分の試合だけ |
| `video=1` | 動画になった本がある試合だけ |
| `limit` / `offset` | 件数（1〜100、既定 30）と、開始位置 |

---

## 4. HTTP: 運営用

`x-admin-token` ヘッダーに、運営用の合言葉（16 文字以上）が要ります。合言葉が未設定のサーバーでは、これらの窓口は無いものとして 404 を返します。
ID は、全体か、先頭 8 文字以上で指定できます。1 人に決まらないときは 409（`ambiguous`）です。

| 窓口 | 内容 |
|---|---|
| `GET /admin/maintenance` | いまのメンテナンスの状態と人数 |
| `POST /admin/maintenance` | メンテナンスの切り替え・予告（下） |
| `GET /admin/player/<ID>` | 問い合わせの調査（読み取りだけ）。本人の情報、終了理由の集計、直近 30 試合 |
| `POST /admin/player/<ID>/disable` | アカウントを止める（消さない。元に戻せる）。つながっていれば切る（終了コード 4004） |
| `POST /admin/player/<ID>/enable` | 止めたアカウントを戻す |
| `POST /admin/player/<ID>/claim-code` | 引き継ぎコードを出す（トークンをなくした人へ） |
| `GET /admin/empty-players?minAgeDays=14` | 空のアカウントの候補（読み取りだけ） |
| `POST /admin/empty-players/disable` | 指定したものを止める。要求 `{ "ids": [..] }`（50 件まで） |
| `POST /admin/empty-players/delete` | 指定したものを消す。要求 `{ "ids": [..] }`（50 件まで）。**元に戻せない** |
| `POST /admin/titles/reload` | 称号の一覧を、DB から読み直す |
| `POST /admin/chat/reload` | 定型文の一覧を、DB から読み直す |

**メンテナンスの切り替え**（`POST /admin/maintenance`）

- 入る: `{ "on": true, "message": "…", "etaMinutes": 15 }`
- 出る: `{ "on": false }`
- 予告だけ: `{ "notice": { "startAt": <ミリ秒>, "message": "…", "etaMinutes": 15 } }`。取り消しは `{ "notice": null }`

メンテナンス中は、新しい対戦を組みません。待機はそのまま残り、進行中の試合は続きます。状態はメモリだけなので、サーバーを作り直すと解除されます。

---

## 5. HTTP: 録画役用

リプレイを動画にする PC のための窓口です。`x-recorder-token` ヘッダーに合言葉（16 文字以上）が要ります。未設定なら 404 です。

| 窓口 | 内容 |
|---|---|
| `GET /recorder/pending` | 録画待ちの一覧（古い順）と、動画になった本数 |
| `GET /recorder/next` | 次に録画するリプレイを 1 つ。無ければ `{ "none": true }` |
| `GET /recorder/replays/<リプレイID>` | リプレイの本体 |
| `PUT /recorder/videos/<キー>` | 動画を台帳に載せる。要求 `{ "fileId", "size" }`（本体ではなく、ドライブのファイル ID） |
| `POST /recorder/videos/<キー>/failed` | 録画の失敗を記録する |
| `POST /recorder/deletes` | ドライブから消してほしいファイルの一覧 `{ fileIds }`。渡すと、台帳から外れる |

---

## 6. WebSocket

### 接続

```
wss://<ホスト>/ws?token=<トークン>&ver=<版>&src=<launcher か mod>
```

- トークンが正しくないと、401 で断ります。
- `ver` と `src` は任意。英数と `. - _` だけ、24 文字まで。運用ログと試合の記録に残ります。
- 15 秒ごとに ping を送ります。応答が無いと切ります。
- 1 通の大きさは 64,000 バイトまで。

**終了コード**

| コード | 意味 |
|---|---|
| 4001 `replaced` | 同じアカウントで、別の接続が来た（後から来たほうが残る） |
| 4002 `in_match` | 対戦中に、別の経路（ランチャー ⇄ MOD）から入ろうとした。新しいほうを断る |
| 4003 `token_changed` | 引き継ぎで、トークンが変わった |
| 4004 `account_disabled` | アカウントが止められた |

### クライアント → サーバー

どれも `{ "type": "…", … }` の形です。失敗すると、`{ "type": "error", "code", "message" }` が返ります。

| type | 項目 | 内容 |
|---|---|---|
| `queue.join` | `mode`, `endpoint`, `natScore`, `replayConsent` | 探し始める。`mode` は `ranked`（既定）/ `free` / `both` |
| `queue.leave` | | 探すのをやめる |
| `match.accept` | `matchId` | 成立した試合を承諾する |
| `match.decline` | `matchId` | 辞退する |
| `match.connected` | `matchId`, `perGame` | 相手とつながった。`perGame: true` は、1 本ごとにつなぎ直すクライアント |
| `game.continue` | `matchId`, `endpoint` | 次の本へ進む |
| `match.leave` | `matchId` | 1 本以上遊んだあとで、対戦をやめる（罰なし） |
| `match.abort` | `matchId`, `reason`, `detail` | 中断の申告。`reason` は `self`（ゲームが終了）/ `quit`（自分で中断）/ `remote`（相手が先に終了。記録だけ）。`detail` は英小文字・数字・`_` の 40 文字まで |
| `rematch.request` | `matchId`, `endpoint` | 終わった試合の相手に、再戦を申し込む |
| `rematch.leave` | `matchId` | 再戦を閉じる |
| `custom.invite` | `targetId`, `endpoint` | 特定の相手に、対戦を申し込む（同時に 1 人まで） |
| `custom.respond` | `fromId`, `accept`, `endpoint` | 申し込みに答える |
| `custom.cancel` | | 自分の申し込みを取り消す |
| `presence.lobby` | `on`, `kind` | Concerto のロビーに入った・出た（人数だけを数える）。`kind` は `global` / `room` |
| `chat.say` | `phrase`, `charId` | 定型文を送る（番号で指定）。速すぎる送信は、黙って捨てる |
| `chat.history` | | 直近 30 件の定型文を取る |
| `ping` | | `{ "type": "pong" }` が返る |

`endpoint` は `{ "host": "<IPv4>", "port": <1〜65535> }`。UDP の `WHO`（[7 章](#7-udpアドレスの確認と中継)）で調べた、自分の外向きのアドレスを入れます。両方が送っていれば、相手のアドレスを受け取れます。

### サーバー → クライアント

**成立まで**

| type | 項目 | 内容 |
|---|---|---|
| `match.found` | `matchId`, `role`, `mode`, `replayBoth`, `opponent: { name, rank, rankTier, title, titleChar, titleYears }`, `acceptWithinMs` | 相手が見つかった。`acceptWithinMs`（20 秒）以内に答える |
| `match.cancelled` | `matchId`, `reason` | 成立しなかった。`reason` は下の表 |
| `match.start` | `matchId`, `role`, `mode`, `replayBoth`, `custom`, `peer`, `relayKey` | 両方が承諾した。つなぎ始める |

`match.cancelled` の `reason`:

| reason | 意味 |
|---|---|
| `declined` | 自分が辞退した、または、時間内に答えなかった |
| `opponent_declined` | 相手が辞退した |
| `opponent_timeout` | 相手が時間内に答えなかった |
| `opponent_disconnected` | 相手の接続が切れた |
| `expired` | 遅れて承諾した（すでに終わっていた） |

`match.start` の `peer` は、相手のアドレス `{ host, port }` です。どちらかがアドレスを送っていないと `null` で、そのときは中継を使います。`relayKey` は、UDP の中継に登録するための、自分用の鍵です。

**対戦中と結果**

| type | 項目 | 内容 |
|---|---|---|
| `game.result` | `matchId`, `mode`, `gameNo`, `won`, `score`, `myWins`, `oppWins`, `profile`, `newTitles`, `change`, `opponent: { name, change }`, `canLeave`, `between` | 1 本が確定した。段位・ポイントの増減も入る |
| `game.next` | `matchId`, `role`, `mode`, `custom`, `gameNo`, `peer`, `relayKey` | 次の本へ進む（1 本ごとにつなぎ直すクライアント向け。鍵は新しくなる） |
| `match.result` | `matchId`, `mode`, `won`, `games`, `gameResults`, `profile`, `newTitles`, `score`, `change`, `opponent`, `ended`, `leftBy` | 試合が終わった。`won` は、引き分けのとき `null`。途中でやめたときは `ended: "left"` と `leftBy: "me"` / `"opponent"` |
| `match.disputed` | `matchId`, `gameNo` | 2 人の報告が食い違った。その本は無効 |

**再戦と招待**

| type | 項目 | 内容 |
|---|---|---|
| `rematch.offered` | `matchId`, `from` | 相手が再戦を申し込んだ |
| `rematch.declined` | `matchId`, `reason` | 再戦は成立しない。`reason` は `left` / `busy` / `timeout`（30 秒） |
| `rematch.left` | `matchId` | 相手が抜けた |
| `custom.invited` | `fromId`, `from`, `withinMs` | 対戦を申し込まれた（30 秒以内に答える） |
| `custom.declined` | `reason`, `name` | 申し込みは成立しない。`reason` は `declined` / `busy` / `offline` / `timeout` / `maintenance` |
| `custom.cancelled` | `fromId` | 申し込みが取り消された |

再戦と招待の試合は、レートと段位に影響しません。本数の制限がなく、リプレイは預かりません。成立すると、`match.start`（`custom: true`）が届きます。

**そのほか**

| type | 項目 | 内容 |
|---|---|---|
| `maintenance` | `on`, `message`, `etaAt` | メンテナンスの開始・終了。開始中につないだ人にも送る |
| `chat.msg` | `id`, `at`, `phrase`, `charId`, `from: { name, title, titleChar, titleYears }`, `mine` | 定型文が送られた（つないでいる全員へ） |
| `chat.history` | `items` | `chat.history` への答え |
| `pong` | | `ping` への答え |
| `error` | `code`, `message` | 送った内容に問題があった |

### 1 試合の流れ

```
A, B → queue.join
          ← match.found            （20 秒以内に答える）
A, B → match.accept
          ← match.start            （peer / relayKey）
       （UDP: 直接つなぐ。だめなら中継）
A, B → match.connected
       （1 本を遊ぶ）
A, B → POST /matches/<ID>/games
          ← game.result
       （2 本先取まで、くり返す）
          ← match.result
```

---

## 7. UDP（アドレスの確認と中継）

既定のポートは 8081（設置用のファイルでは 18081）。役目は 2 つです。

- **アドレスの確認**: 自分が外からどう見えているか（IP とポート）を返す。
- **中継**: 直接つながらない 2 人のデータを、サーバーが取り次ぐ。

**制御パケット** = `EF 5A 50 01`（4 バイト）+ 種類（1 バイト）+ 中身

| 種類 | 向き | 中身 | 内容 |
|---|---|---|---|
| `W` (0x57) WHO | → サーバー | なし | 自分のアドレスをたずねる |
| `I` (0x49) INFO | ← サーバー | `{"host","port"}`（JSON） | WHO への答え |
| `R` (0x52) REG | → サーバー | 中継の鍵（文字列） | 中継に登録する。鍵は `match.start` / `game.next` の `relayKey` |
| `K` (0x4B) OK | ← サーバー | なし | 登録できた |
| `Y` (0x59) READY | → サーバー → 相手 | そのまま | ホスト側の準備ができた合図。登録済みの相手へ、そのまま送る |

**データ**: 上の 4 バイトで始まらないパケットは、ゲームのデータです。登録済みのアドレスから来たものだけを、相手へそのまま送ります。

- 鍵は、試合の成立のときに 2 人分を作ります。有効は 2 時間です。
- 正しくない鍵での登録は、黙って捨てます。
- 相手がまだ登録していない間に届いたデータと合図は、送り先がないので捨てます。

---

## 8. エラーコード

| コード | HTTP | 意味 |
|---|---|---|
| `unauthorized` | 401 | トークンがない、または正しくない |
| `account_disabled` | 401 | アカウントが止められている |
| `forbidden` | 403 | その操作はできない（参加していない試合、など） |
| `not_found` | 404 | 見つからない |
| `ambiguous` | 409 | ID の指定が短く、1 人に決まらない（運営用） |
| `too_large` | 413 | 大きすぎる |
| `rate_limited` | 429 | 回数が多すぎる（登録、引き継ぎコードの間違い） |
| `bad_request` | 400 | 形が正しくない |
| `invalid` | 400 | 値が正しくない（`mode`、`winner`、`game_no` など） |
| `invalid_name` | 400 | 表示名が使えない（1〜20 文字、制御文字なし） |
| `invalid_code` | 400 | 引き継ぎコードが正しくない、または期限切れ |
| `bad_state` | 400 | いまの状態では受け付けられない |
| `in_match` | 400 | 対戦中 |
| `in_queue` | 400 | 探している間 |
| `busy` / `offline` | 400 | 招待の相手が、対戦中／オフライン |
| `banned` | 400 | ペナルティ中（ランクだけ。フリーには入れる） |
| `maintenance` | 400 | メンテナンス中 |
| `bad_title` / `bad_title_char` / `bad_title_years` | 400 | 称号の選び方が正しくない |
| `empty` | 400 | 中身が空（リプレイ） |

WebSocket では、同じコードが `{ "type": "error", "code", "message" }` で届きます。

---

## 9. 設定（環境変数）

| 名前 | 既定 | 内容 |
|---|---|---|
| `PORT` | 8080 | HTTP / WebSocket のポート |
| `UDP_PORT` | 8081 | UDP のポート |
| `DATABASE_URL` | なし | PostgreSQL の接続先。無ければメモリだけで動き、再起動で消える |
| `TRUST_PROXY` | なし | `1` で、手前のプロキシの `X-Forwarded-For` を信頼する |
| `REGISTER_LIMIT_PER_HOUR` | 60 | 同じ IP からの登録の上限。0 で無制限 |
| `ADMIN_TOKEN` | なし | 運営用の合言葉（16 文字以上）。無ければ、運営用の窓口は 404 |
| `RECORDER_TOKEN` | なし | 録画役の合言葉（16 文字以上）。無ければ、録画役の窓口は 404 |
| `WINS_NEEDED` | 2 | 何本先取か |
| `ANY_RATING_AFTER_MS` | 60000 | この時間を待つと、レート差の制限がなくなる |
| `RECENT_RELAX_MS` | 30000 | 直前の相手と、また当たるまでの待ち時間（設置用のファイルでは 10000） |
| `PAIR_COOLDOWN_MS` | 60000 | 辞退・応答なしで終わった同じ 2 人を、続けて組まない時間 |
| `CONTINUE_TIMEOUT_MS` | 120000 | 次の本へ進むかの返事を待つ時間 |
| `LOW_PRIORITY_NAMES` | なし | 人どうしを優先し、後回しにする名前（カンマ区切り） |
| `BOT_MATCH_DELAY_MS` | 45000 | 後回しの相手と組むまでに、人が待つ時間 |
| `SAMPLE_MS` | 300000 | 人数を記録する間隔 |
| `REPLAY_MAX_TOTAL_MB` | 5120 | リプレイ全体の上限。超えると、古いものから消す。0 で無制限 |
| `REPLAY_RETENTION_DAYS` | 0 | リプレイを残す日数。0 で期限なし |
| `VIDEO_DIR` | なし | 動画の台帳の置き場所。無ければメモリだけ |
| `VIDEO_RETENTION_DAYS` | 60 | 動画を台帳に残す日数 |
| `VIDEO_MAX_COUNT` | 600 | 台帳に残す動画の数（設置用のファイルでは 1000） |

合言葉と DB のパスワードは、`deploy/.env` に置きます（リポジトリには入れません）。設置の手順は `deploy/README.md` にあります。

---

## 10. 運用ログの行

サーバーのログには、IP とトークンを出しません。試合 ID は、先頭 8 文字だけです。

| 行の先頭 | 内容 |
|---|---|
| `ws connect` | 接続。`name` `id` `online` `ver` `src` |
| `ws close` | 切断。`reason`（`normal` / `abnormal` / `heartbeat_timeout` / `replaced` / `code_<番号>`）と、つないでいた秒数。`(old_socket)` は、置き換えられた古い接続 |
| `ws replace` / `ws reject` | 後から来た接続で置き換えた／対戦中なので断った |
| `udp reg` | 中継への登録。`role` と、相手が登録済みか |
| `udp ready` | 準備完了の合図。`relayed=yes` / `no (peer_not_registered)` |
| `udp data` | 中継したデータの数（1, 10, 100, 1000… 個目だけ） |
| `udp reg_rejected` | 正しくない鍵での登録（10 秒に 1 回、まとめて） |
| `maintenance` | メンテナンスの切り替え・予告 |
| `claim code issued` / `claim code used` | 引き継ぎコードの発行と使用 |
| `account disabled` / `account enabled` | アカウントの停止と復帰 |
| `empty accounts disabled` / `deleted` | 空のアカウントの掃除 |
| `titles reloaded` / `chat phrases reloaded` | 一覧の読み直し |
| `video registered` / `video failed` | 動画の登録と失敗 |

---

## この資料について

- `src` の `server.ts`・`service.ts`・`udp.ts` などを読んで書きました。実際のサーバーに要求を送って確かめたものではありません。
- 応答の例の数字は、形を示すための仮のものです。
- 相手の選び方やレートの計算は、ここには書いていません。
- 試合の終了理由（`end_reason`）の全種類は、ここには書いていません。
