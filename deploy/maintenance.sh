#!/bin/bash
# サーバー更新のときの、メンテナンスの切り替えと、更新の手順。VPS の ~/efz/server/deploy で、使う。
#   ./maintenance.sh on "メッセージ" 15   メンテナンスに入る（15分は、終わる目安。省略できる）
#   ./maintenance.sh off                  メンテナンスを終える
#   ./maintenance.sh wait [秒]            対戦中が 0 になるまで待つ（既定 600 秒。0 になれば 0 で終わる、ならなければ 1 で終わる）
#   ./maintenance.sh status               いまの状態を見る
#   ./maintenance.sh notice "メッセージ" "2026-12-17 13:00" [分]   公開ページに、メンテナンスの予告を出す（日本時間。分は、終わりの目安）
#   ./maintenance.sh notice off           予告を取り消す（メンテナンスに入ると、予告は、自然に消える）
#   ./maintenance.sh deploy ["メッセージ"] [分]
#        入る → 対戦が終わるのを待つ → バックアップ → 作り直し → 起動の確認。
#        新しいソースは、先に ~/efz/server に置いておく。作り直すと、メンテナンスは、自然に解除される（状態はメモリだけ）。
#        途中で失敗したら、メンテナンスを解除して、止める（古い版のまま、続けられる）。
# 必要なもの: .env の ADMIN_TOKEN（16文字以上のランダムな文字列）と DOMAIN。ADMIN_TOKEN は、リポジトリに入れない。
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
: "${ADMIN_TOKEN:?.env に ADMIN_TOKEN がありません}"; : "${DOMAIN:?.env に DOMAIN がありません}"
API="https://$DOMAIN"
curl_local() { curl -s -m 15 --resolve "$DOMAIN:443:127.0.0.1" "$@"; }      # 外に出ず、この機械の Caddy に直接つなぐ
admin() { curl_local -X POST -H "x-admin-token: $ADMIN_TOKEN" -H 'content-type: application/json' --data "$1" "$API/admin/maintenance"; }
playing() { curl_local "$API/stats" | python3 -c 'import sys,json; print(json.load(sys.stdin)["matches"])'; }

cmd="${1:-status}"
case "$cmd" in
  on)
    msg="${2:-サーバーの更新中です。しばらくお待ちください。}"; eta="${3:-0}"
    python3 - "$msg" "$eta" <<'PY' | { read -r body; admin "$body"; echo; }
import sys, json
print(json.dumps({"on": True, "message": sys.argv[1], "etaMinutes": float(sys.argv[2])}, ensure_ascii=False))
PY
    ;;
  off) admin '{"on": false}'; echo ;;
  notice)
    if [ "${2:-}" = "off" ]; then admin '{"notice": null}'; echo; exit 0; fi
    [ -n "${2:-}" ] && [ -n "${3:-}" ] || { echo '使い方: '"$0"' notice "メッセージ" "2026-12-17 13:00" [分]   /   '"$0"' notice off'; exit 2; }
    ts="$(TZ=Asia/Tokyo date -d "$3" +%s)" || { echo "日時が読めません: $3"; exit 2; }
    python3 - "$2" "$ts" "${4:-0}" <<'PY' | { read -r body; admin "$body"; echo; }
import sys, json
print(json.dumps({"notice": {"message": sys.argv[1], "startAt": int(sys.argv[2]) * 1000, "etaMinutes": float(sys.argv[3])}}, ensure_ascii=False))
PY
    ;;
  status) curl_local "$API/stats"; echo ;;
  wait)
    limit="${2:-600}"; t=0
    while true; do
      n="$(playing)"
      if [ "$n" = "0" ]; then echo "対戦中は 0 です"; exit 0; fi
      if [ "$t" -ge "$limit" ]; then echo "対戦中が $n のまま、$limit 秒たちました"; exit 1; fi
      echo "対戦中 $n …待ちます（${t}秒）"; sleep 10; t=$((t+10))
    done ;;
  deploy)
    "$0" on "${2:-サーバーの更新中です。数分で終わります。}" "${3:-5}"
    if ! "$0" wait "${WAIT_SECONDS:-600}"; then echo "対戦が終わらないので、更新をやめて、メンテナンスを解除します"; "$0" off; exit 1; fi
    trap 'echo "失敗したので、メンテナンスを解除します"; "$0" off || true' ERR
    /bin/bash ./backup.sh
    sudo docker compose up -d --build
    for i in $(seq 1 30); do
      if curl_local -f "$API/healthz" >/dev/null 2>&1; then echo "起動を確認しました（${i}回目）"; trap - ERR; "$0" status; exit 0; fi
      sleep 2
    done
    echo "起動を確認できませんでした"; exit 1 ;;
  *) echo "使い方: $0 on|off|wait|status|notice|deploy"; exit 2 ;;
esac
