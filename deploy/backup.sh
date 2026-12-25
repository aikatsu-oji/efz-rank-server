#!/bin/bash
# 本番データベースの毎日のバックアップ: pg_dump → gzip。直近 KEEP_DAYS 日分だけ残す。
# 置き場所: ~/efz/backup/efz_daily_YYYYMMDD_HHMMSS.sql.gz（手作業で取った efz_prod_*.sql.gz は、消さない）
# 使い方: VPS の cron から。  17 4 * * * /bin/bash ~/efz/server/deploy/backup.sh >> ~/efz/backup/backup.log 2>&1
set -euo pipefail
KEEP_DAYS="${KEEP_DAYS:-7}"
cd "$(dirname "$0")"
DIR="${BACKUP_DIR:-$HOME/efz/backup}"
mkdir -p "$DIR"
F="$DIR/efz_daily_$(date +%Y%m%d_%H%M%S).sql.gz"
TMP="$F.tmp"
trap 'rm -f "$TMP"' EXIT

sudo -n docker compose exec -T db pg_dump -U efz -d efz | gzip > "$TMP"
gzip -t "$TMP"                                              # 壊れていないか
[ "$(stat -c%s "$TMP")" -gt 2000 ]                          # 空・極端に小さい（失敗）なら、ここで止める
[ "$(gunzip -c "$TMP" | grep -c '^COPY public.players ' || true)" -ge 1 ]   # 中身に、登録者の表がある（grep -q は、パイプ切れで失敗するので使わない）
mv "$TMP" "$F"
find "$DIR" -name 'efz_daily_*.sql.gz' -mtime +"$KEEP_DAYS" -delete
echo "$(date '+%F %T') ok $(basename "$F") $(stat -c%s "$F") bytes, kept $(ls "$DIR"/efz_daily_*.sql.gz | wc -l) files"
