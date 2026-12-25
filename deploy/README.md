# VPS への設置手順

前提: Linux の VPS（Ubuntu 24.04 など）、独自ドメインを1つ（A レコードを VPS の IP に向ける）、Docker と Compose。

1. ポートを開ける: **80/tcp, 443/tcp, 18081/udp**（VPS 事業者のファイアウォールと、OS 側の両方）。
   `8080` と `5432` は開けない（サーバー本体とDBは、コンテナ内だけで使う）。
2. このリポジトリを VPS に置く（`git clone` など）。
3. `cd deploy && cp .env.example .env` を実行し、`DOMAIN` と `POSTGRES_PASSWORD` を書く。
4. `docker compose up -d --build`
5. 確認:
   - `https://<DOMAIN>/healthz` が `{"ok":true}` を返す。
   - プレイヤーは、ランチャー/Concerto の設定で
     サーバー = `https://<DOMAIN>`、UDP = `<DOMAIN>:18081` を指定する（IP は入力しない）。

## 運用メモ
- 登録は、同じ IP から1時間に60回まで（`REGISTER_LIMIT_PER_HOUR`）。
- データは `pgdata` ボリュームに残る。
- **自動バックアップ**: `backup.sh` を、cron で毎日 04:17（JST）に動かす（`17 4 * * * /bin/bash ~/efz/server/deploy/backup.sh >> ~/efz/backup/backup.log 2>&1`）。`~/efz/backup/efz_daily_*.sql.gz` に、直近7日分を残す（壊れていないか、空でないかを確かめてから、置く）。手作業で取った `efz_prod_*.sql.gz` は、消えない。
- **復元**: `gunzip -c ~/efz/backup/efz_daily_XXXX.sql.gz | docker compose exec -T db psql -U efz -d efz_restore`（まず、別名のDBで、中身を確かめる。本番に戻すときは、サーバーを止めて、空のDBへ）。
- **ログ**: 各コンテナのログは、1ファイル10MB × 3世代で、自動で回る（それ以上は、たまらない）。
- 更新: `git pull && docker compose up -d --build`
- UDP の中継は、サーバーの帯域を使う（1試合あたり数十KB/s）。直結できた試合は通らない。
- 認証は「登録時に発行するトークン」だけ。なりすまし対策や BAN の運用は、今後の課題。

## 開発環境（同じ VPS に、本番とは別に置く）
本番と別のサーバー・別のデータベース（`efz_dev`）。本番には影響しない。

- 起動・更新: `cd deploy && docker compose -p efz-dev -f docker-compose.dev.yml up -d --build`
- 止める: `docker compose -p efz-dev -f docker-compose.dev.yml down`（データも消すなら `-v`）
- 入口:
  - HTTP/WebSocket は `127.0.0.1:28080` だけ（外には出さない）。手元から `ssh -N -L 28080:127.0.0.1:28080 <VPS>` で SSH トンネルを張って入る。VPS の SSH 鍵を持つ人だけが入れる。
  - UDP は `28081/udp` を外に開ける必要がある（SSH では UDP を運べないため）。VPS の ufw に加えて、事業者のパケットフィルタにも、追加する。
