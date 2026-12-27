# efz-rank-server

Matchmaking and ranking server for the unofficial EFZ ranked project
(**Eternal Fighter Zero -Memorial-**). It handles matchmaking, results, ranks,
titles, replays and a small UDP relay. It does not run the game or its netcode.

- Client mod source: https://github.com/aikatsu-oji/efz-rank-mod-src
- Downloads for players: https://github.com/aikatsu-oji/efz-rank-alpha/releases

This repository starts from the version running in December 2026. Earlier
history is not included. Most comments are in Japanese.

## 日本語

EFZ の非公式ランクマッチ用サーバーです。マッチング、結果の記録、段位・称号、
リプレイの保管、つながらないときの UDP 中継を受け持ちます。
自分の VPS に置く手順は、[deploy/README.md](deploy/README.md) にあります。

## Reference

HTTP, WebSocket and UDP interfaces, error codes and settings:
[REFERENCE.md](REFERENCE.md) (English) / [REFERENCE.ja.md](REFERENCE.ja.md) (日本語).

## Run locally

Node.js 24 or later (runs TypeScript directly).

```sh
npm ci
npm test
npm start      # http :8080, udp :8081; without DATABASE_URL, data stays in memory
```

## Deploy

Docker Compose with Caddy (HTTPS) and PostgreSQL. See
[deploy/README.md](deploy/README.md). Secrets go in `deploy/.env`, which is not
tracked; `deploy/.env.example` lists the names.

## Reporting a security problem

Please do not open a public issue. Use **Security > Report a vulnerability** on
this repository.

## License

MIT; see [LICENSE](LICENSE).
