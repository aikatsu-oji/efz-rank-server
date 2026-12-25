import { ChatRoom, chatCatalog, setChatCatalog } from './chat.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { UdpRelay } from './udp.ts';
import type { Persister } from './db.ts';
import { ReplayStore, MAX_REPLAY_BYTES } from './replays.ts';
import { StatsHistory } from './history.ts';
import { VideoStore, videoKey, validKey, validFileId, driveDownloadUrl } from './videos.ts';
import { RankService, ServiceError, type Message, type Player } from './service.ts';
import { catalog, setCatalog } from './titles.ts';

function validEndpoint(e: any): { host: string; port: number } | undefined {
  return e && typeof e.host === 'string' && /^[\d.]{7,15}$/.test(e.host) && Number.isInteger(e.port) && e.port > 0 && e.port < 65536
    ? { host: e.host, port: e.port } : undefined;
}

export function createApp(opts: {
  now?: () => number; tickMs?: number; persist?: Persister; log?: (line: string) => void; sampleMs?: number;
  registerLimit?: number;   // 同じIPからの登録数の上限（1時間あたり）。既定60。0で無制限
  trustProxy?: boolean;     // true: リバースプロキシ(Caddy等)の X-Forwarded-For を信頼してクライアントIPを決める
  adminToken?: string;      // 運営用の合言葉（メンテナンスの切り替え）。未設定なら、運営用の道は、ないものとして扱う（404）
  recorderToken?: string;   // 録画役（動画を作るPC）の合言葉。未設定なら、録画役の道は、ないものとして扱う（404）
  videoDir?: string;        // 動画の台帳（index.json）の置き場所。未設定ならメモリ（開発・テスト用）。動画の本体は、運営者の Google ドライブにある
  videoLimits?: { retentionMs?: number; maxCount?: number };
} = {}) {
  const registerLimit = opts.registerLimit ?? Number(process.env.REGISTER_LIMIT_PER_HOUR ?? 60);
  const trustProxy = opts.trustProxy ?? process.env.TRUST_PROXY === '1';
  const registered = new Map<string, number[]>();
  const nowMs = () => (opts.now ?? Date.now)();
  function clientIp(req: IncomingMessage): string {
    if (trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? '?';
  }
  function checkRegisterLimit(ip: string) {
    if (!registerLimit) return;
    const t = nowMs(), recent = (registered.get(ip) ?? []).filter((x) => t - x < 3_600_000);
    if (recent.length >= registerLimit) throw new ServiceError('rate_limited', '登録が多すぎます。しばらくしてからやり直してください');
    recent.push(t); registered.set(ip, recent);
    if (registered.size > 10_000) for (const [k, v] of registered) if (!v.some((x) => t - x < 3_600_000)) registered.delete(k);
  }

  const claimFails = new Map<string, number[]>();     // 引き継ぎコードの間違い（IPごとの時刻）
  const udp = new UdpRelay(opts.now, (line) => (opts.log ?? (() => {}))(line));
  const sockets = new Map<string, WebSocket>();
  const chat = new ChatRoom();
  // 定型文チャットの1件を、つないでいる全員へ。名前・称号は、いまの値を付ける（履歴には、番号だけを持つ）
  const chatView = (e: { id: number; at: number; fromId: string; phrase: number; charId: number | null }) => {
    const from = svc.players.get(e.fromId);
    return { type: 'chat.msg', id: e.id, at: e.at, phrase: e.phrase, charId: e.charId, from: from ? { name: from.name, ...svc.titleView(from) } : { name: '?' }, mine: false };
  };
  const replays = new ReplayStore(opts.persist, opts.now);
  const videos = new VideoStore(opts.videoDir ?? process.env.VIDEO_DIR, opts.now, opts.videoLimits);
  const svc = new RankService((pid, msg) => send(pid, msg), opts.now, { onMatchStart: (id, keys) => udp.allow(keys[0], keys[1], id), persist: opts.persist, isOnline: (id) => sockets.has(id), log: opts.log });

  function send(pid: string, msg: Message) {
    const ws = sockets.get(pid);
    if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
  }

  async function body(req: IncomingMessage): Promise<any> {
    let s = '';
    for await (const c of req) { s += c; if (s.length > 64_000) throw new ServiceError('too_large', '大きすぎます'); }
    return s ? JSON.parse(s) : {};
  }

  async function rawBody(req: IncomingMessage, max: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > max) throw new ServiceError('too_large', '大きすぎます');
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  const adminToken = opts.adminToken ?? process.env.ADMIN_TOKEN ?? '';
  function isAdmin(req: IncomingMessage): boolean {
    const got = Buffer.from(String(req.headers['x-admin-token'] ?? ''));
    const want = Buffer.from(adminToken);
    return adminToken.length >= 16 && got.length === want.length && timingSafeEqual(got, want);
  }
  const recorderToken = opts.recorderToken ?? process.env.RECORDER_TOKEN ?? '';
  function isRecorder(req: IncomingMessage): boolean {
    const got = Buffer.from(String(req.headers['x-recorder-token'] ?? ''));
    const want = Buffer.from(recorderToken);
    return recorderToken.length >= 16 && got.length === want.length && timingSafeEqual(got, want);
  }
  /** 一覧に出す、動画があるかどうかの印を付ける */
  const withVideo = (id: string) => replays.list(id).map((r) => ({ ...r, video: videos.has(r) }));
  function maintenanceMessage() {
    const m = svc.maintenance;
    return m ? { type: 'maintenance', on: true, message: m.message, etaAt: m.etaAt } : { type: 'maintenance', on: false };
  }

  function auth(req: IncomingMessage): Player {
    const h = req.headers.authorization ?? '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : undefined;
    const p = svc.authenticate(token);
    if (!p) throw new ServiceError(svc.isDisabledToken(token) ? 'account_disabled' : 'unauthorized', svc.isDisabledToken(token) ? 'このアカウントは無効化されています' : '認証が必要です');
    return p;
  }

  const STATS_CORS = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=5' };

  const reply = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };

  const http = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const m = req.method ?? 'GET';
      const path = url.pathname;
      let g: RegExpMatchArray | null;

      if (m === 'GET' && path === '/healthz') return reply(res, 200, { ok: true });
      // 認証なし。人数だけで、名前は含めない。外部のWEBサイトのブラウザから読めるように、CORSを許可する（この道だけ。GETのみ）
      if (path === '/stats' && m === 'OPTIONS') { res.writeHead(204, { ...STATS_CORS, 'access-control-allow-methods': 'GET, OPTIONS' }); return void res.end(); }
      if (path === '/stats/ranking' && m === 'OPTIONS') { res.writeHead(204, { ...STATS_CORS, 'access-control-allow-methods': 'GET, OPTIONS' }); return void res.end(); }
      if (path === '/stats/matches' && m === 'OPTIONS') { res.writeHead(204, { ...STATS_CORS, 'access-control-allow-methods': 'GET, OPTIONS' }); return void res.end(); }
      if (path === '/stats/history' && m === 'OPTIONS') { res.writeHead(204, { ...STATS_CORS, 'access-control-allow-methods': 'GET, OPTIONS' }); return void res.end(); }
      if (m === 'GET' && path === '/stats') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...STATS_CORS });
        return void res.end(JSON.stringify({ ...svc.stats(sockets.size), totals: svc.totals() }));
      }
      if (m === 'GET' && path === '/titles') {      // 称号の一覧（名前・種類・〇〇に入れられるもの）。個人の情報は、無い。アプリが取って、保存する
        return reply(res, 200, catalog().toPublic());
      }
      if (m === 'GET' && path === '/chat/phrases') {      // 定型文の一覧（分類・文面）。個人の情報は、無い。アプリが取って、保存する
        return reply(res, 200, chatCatalog().toPublic());
      }
      // 運営用: 定型文の一覧（DB の chat_categories / chat_phrases）を、読み直す。SQL で直したあとに呼ぶ
      if (m === 'POST' && path === '/admin/chat/reload') {
        if (!adminToken || !opts.persist) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        setChatCatalog(await opts.persist.loadChatCatalog());
        const pub = chatCatalog().toPublic();
        log(`chat phrases reloaded: ${pub.phrases.length} phrases, version=${pub.version}`);
        return reply(res, 200, { ok: true, phrases: pub.phrases.length, version: pub.version });
      }
      // 運営用: 称号の一覧（DB の titles / characters）を、読み直す。SQL で直したあとに呼ぶ。消された称号を選んでいた人は、初心者に戻る
      if (m === 'POST' && path === '/admin/titles/reload') {
        if (!adminToken || !opts.persist) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        setCatalog(await opts.persist.loadCatalog());
        svc.onCatalogChanged();
        const pub = catalog().toPublic();
        log(`titles reloaded: ${pub.titles.length} titles, version=${pub.version}`);
        return reply(res, 200, { ok: true, titles: pub.titles.length, version: pub.version });
      }
      // 運営用: 空のアカウントの掃除。一覧（読み取りだけ）と、指定したものだけを消す（自動では消さない）
      if (path === '/admin/empty-players' || path === '/admin/empty-players/delete' || path === '/admin/empty-players/disable') {
        if (!adminToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        if (m === 'GET' && path === '/admin/empty-players') {
          const days = Math.max(0, Number(url.searchParams.get('minAgeDays') ?? 14) || 0);
          const list = svc.emptyAccounts(days * 86_400_000);
          return reply(res, 200, { minAgeDays: days, count: list.length, candidates: list.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastSeenAt: p.lastSeenAt ?? null, disabled: !!p.disabledAt })) });
        }
        if (m === 'POST' && path === '/admin/empty-players/disable') {      // 指定したものを、消さずに止める（元に戻せる）
          const b = await body(req);
          const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 50) : [];
          if (!ids.length) return reply(res, 400, { error: 'bad_request', message: 'ids が必要です（50件まで）' });
          const r = svc.disableEmptyAccounts(ids);
          log(`empty accounts disabled n=${r.disabled.length} ids=${r.disabled.map((x) => x.slice(0, 8)).join(',')} skipped=${r.skipped.length}`);
          return reply(res, 200, r);
        }
        if (m === 'POST' && path === '/admin/empty-players/delete') {
          const b = await body(req);
          const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 50) : [];
          if (!ids.length) return reply(res, 400, { error: 'bad_request', message: 'ids が必要です（50件まで）' });
          const r = svc.removeEmptyAccounts(ids);
          log(`empty accounts deleted n=${r.deleted.length} ids=${r.deleted.map((x) => x.slice(0, 8)).join(',')} skipped=${r.skipped.length}`);
          return reply(res, 200, r);
        }
      }
      // 運営用: アカウントの無効化・有効化（消さずに止める。元に戻せる）。POST /admin/player/<ID>/disable|enable
      const ad = path.match(/^\/admin\/player\/([^/]+)\/(disable|enable)$/);
      if (m === 'POST' && ad) {
        if (!adminToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        const f = svc.findPlayer(decodeURIComponent(ad[1]));
        if (f.status !== 'ok') return reply(res, f.status === 'ambiguous' ? 409 : 404, { error: f.status, message: f.status === 'ambiguous' ? 'IDが一意に決まりません。もっと長く指定してください' : '見つかりません（IDは先頭8文字以上）' });
        const on = ad[2] === 'disable';
        svc.setDisabled(f.player, on);
        if (on) sockets.get(f.player.id)?.close(4004, 'account_disabled');     // つながっていれば切る（理由 4004）
        log(`account ${on ? 'disabled' : 'enabled'} id=${f.player.id.slice(0, 8)}`);
        return reply(res, 200, { id: f.player.id, name: f.player.name, disabled: on });
      }
      // 運営用: 引き継ぎコードを出す（トークンをなくした人へ。本人確認のうえで）。POST /admin/player/<ID>/claim-code
      const ac = path.match(/^\/admin\/player\/([^/]+)\/claim-code$/);
      if (m === 'POST' && ac) {
        if (!adminToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        const f = svc.findPlayer(decodeURIComponent(ac[1]));
        if (f.status !== 'ok') return reply(res, f.status === 'ambiguous' ? 409 : 404, { error: f.status, message: f.status === 'ambiguous' ? 'IDが一意に決まりません。もっと長く指定してください' : '見つかりません（IDは先頭8文字以上）' });
        const r = svc.issueClaimCode(f.player, 'admin');
        log(`claim code issued by=admin id=${f.player.id.slice(0, 8)}`);
        return reply(res, 200, { ...r, id: f.player.id, name: f.player.name });
      }
      // 運営用: 問い合わせの調査（読み取りだけ）。/admin/player/<ユーザーID（全体、または先頭8文字以上）>。合言葉（x-admin-token）が要る
      if (m === 'GET' && path.startsWith('/admin/player/')) {
        if (!adminToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        const r = svc.adminLookup(decodeURIComponent(path.slice('/admin/player/'.length)));
        if (r.status === 'ok') return reply(res, 200, r.data);
        return reply(res, r.status === 'ambiguous' ? 409 : 404, { error: r.status === 'ambiguous' ? 'ambiguous' : 'not_found', message: r.status === 'ambiguous' ? 'IDが一意に決まりません。もっと長く指定してください' : '見つかりません（IDは先頭8文字以上）' });
      }
      // 運営用: メンテナンスの切り替え。合言葉（x-admin-token）が要る。未設定なら、この道は、ないものとして扱う
      if (path === '/admin/maintenance') {
        if (!adminToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isAdmin(req)) throw new ServiceError('unauthorized', '認証が必要です');
        if (m === 'POST') {
          const b = await body(req);
          if ('notice' in b) {                    // 予告だけの設定（メンテナンスの切り替えは、しない）。{notice: null} で、取り消す
            const n = b.notice as { message?: unknown; startAt?: unknown; etaMinutes?: unknown } | null;
            if (n && typeof n === 'object') svc.setNotice(Number(n.startAt), typeof n.message === 'string' ? n.message : '', typeof n.etaMinutes === 'number' ? n.etaMinutes : undefined);
            else svc.setNotice(null);
            log(`maintenance notice ${svc.notice ? `startAt=${new Date(svc.notice.startAt).toISOString()} message="${svc.notice.message}"` : 'cleared'}`);
          }
          if ('on' in b) {
            svc.setMaintenance(b.on === true, typeof b.message === 'string' ? b.message : '', typeof b.etaMinutes === 'number' ? b.etaMinutes : undefined);
            log(`maintenance ${svc.maintenance ? 'on' : 'off'}${svc.maintenance ? ` message="${svc.maintenance.message}"` : ''}`);
            const note = JSON.stringify(maintenanceMessage());
            for (const ws of sockets.values()) { try { ws.send(note); } catch { /* 切れかけの接続は、無視 */ } }
          }
        }
        return reply(res, 200, { maintenance: svc.maintenance, ...svc.stats(sockets.size) });
      }
      if (m === 'GET' && path === '/stats/matches') {       // 1時間ごとの対戦数（ランク・フリー別）。認証なし・名前なし
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...STATS_CORS, 'cache-control': 'public, max-age=60' });
        return void res.end(JSON.stringify(svc.matchCounts(Number(url.searchParams.get('hours') ?? 48))));
      }
      if (m === 'GET' && path === '/stats/ranking') {       // 現在のランキング。認証なし・ID なし（表示名は、アプリ内のランキングと同じ）
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...STATS_CORS, 'cache-control': 'public, max-age=30' });
        return void res.end(JSON.stringify(svc.publicRanking(Number(url.searchParams.get('limit') ?? 100))));
      }
      if (m === 'GET' && path === '/stats/history') {       // 数分ごとの人数の記録。認証なし・名前なし
        const hours = Number(url.searchParams.get('hours') ?? 48);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...STATS_CORS, 'cache-control': 'public, max-age=60' });
        return void res.end(JSON.stringify({ intervalMs: sampleMs, fields: ['t', 'online', 'ranked', 'free', 'playing'], points: history.query(hours) }));
      }
      if (m === 'POST' && path === '/auth/claim') {         // 引き継ぎコードを、新しいトークンと交換する（認証なし。間違いは、IPごとに回数を制限）
        const ip = clientIp(req), t = nowMs();
        const fails = (claimFails.get(ip) ?? []).filter((x) => t - x < 600_000);
        if (fails.length >= 10) throw new ServiceError('rate_limited', '試行が多すぎます。しばらくしてからやり直してください');
        const b = await body(req);
        try {
          const r = svc.redeemClaimCode(String(b.code ?? ''));
          sockets.get(r.id)?.close(4003, 'token_changed');   // 古いトークンの接続は、切る（理由 4003）
          log(`claim code used id=${r.id.slice(0, 8)} name=${JSON.stringify(r.name)}`);
          return reply(res, 200, r);
        } catch (e) {
          if (e instanceof ServiceError && e.code === 'invalid_code') { fails.push(t); claimFails.set(ip, fails); }
          throw e;
        }
      }
      if (m === 'POST' && path === '/me/claim-code') {      // 本人が、引き継ぎコードを出す（PCを替えるとき）
        const p = auth(req);
        const r = svc.issueClaimCode(p, 'self');
        log(`claim code issued by=self id=${p.id.slice(0, 8)}`);
        return reply(res, 200, r);
      }
      if (m === 'POST' && path === '/auth/register') {
        checkRegisterLimit(clientIp(req));
        const b = await body(req);
        return reply(res, 200, svc.register(String(b.name ?? ''), b.region));
      }
      if (m === 'GET' && path === '/me') return reply(res, 200, svc.profile(auth(req)));
      if (m === 'GET' && path === '/me/profile') return reply(res, 200, svc.profileDetail(auth(req)));
      const pp = path.match(/^\/players\/([0-9a-f-]{36})\/profile$/);
      if (m === 'GET' && pp) {          // 他のプレイヤーのプロフィール。認証した人なら、誰でも見られる
        auth(req);
        const target = svc.playerById(pp[1]);
        if (!target || target.disabledAt) return reply(res, 404, { error: 'not_found' });
        return reply(res, 200, svc.profileDetail(target));
      }
      if (m === 'PUT' && path === '/me/title') {      // 表示する称号を選ぶ（持っているものだけ。null でおまかせ）
        const p = auth(req); const b = await body(req);
        svc.setTitle(p, b.title == null ? null : String(b.title), b.char == null ? null : String(b.char), b.years == null ? null : Number(b.years));
        return reply(res, 200, svc.profile(p));
      }
      if (m === 'PATCH' && path === '/me') {
        const p = auth(req); const b = await body(req);
        svc.rename(p, String(b.name ?? ''));
        return reply(res, 200, svc.profile(p));
      }
      if (m === 'GET' && path === '/replays') {   // 検索。認証した人なら、サーバーにある全リプレイを見られる
        const q = url.searchParams, num = (k: string) => (q.has(k) && q.get(k) !== '' && Number.isFinite(Number(q.get(k))) ? Number(q.get(k)) : undefined);
        const mode = q.get('mode') ?? undefined;
        return reply(res, 200, svc.searchReplays(auth(req), {
          player: q.get('player') ?? undefined, char: q.get('char') ?? undefined,
          mode: mode === 'ranked' || mode === 'free' ? mode : undefined,
          from: num('from'), to: num('to'), mine: q.get('mine') === '1', video: q.get('video') === '1', limit: num('limit'), offset: num('offset'),
        }, withVideo));
      }
      if (m === 'GET' && path === '/me/replays') return reply(res, 200, svc.myReplays(auth(req), withVideo));
      if (m === 'GET' && path === '/players') return reply(res, 200, svc.playerList(Math.max(0, Math.min(1000, Math.trunc(Number(url.searchParams.get('page') ?? 0)) || 0))));
      if (m === 'GET' && path === '/leaderboard') return reply(res, 200, svc.leaderboard(Number(url.searchParams.get('page') ?? 0)));
      if (m === 'GET' && (g = path.match(/^\/players\/([^/]+)\/matches$/))) return reply(res, 200, svc.matchesOf(g[1]));
      if (m === 'POST' && (g = path.match(/^\/matches\/([^/]+)\/games$/))) {
        const b = await body(req);
        svc.reportGame(auth(req), g[1], { gameNo: b.game_no, winner: b.winner, hostChar: b.host_char, guestChar: b.guest_char, replayHash: b.replay_hash });
        return reply(res, 200, { ok: true });
      }
      if (m === 'POST' && (g = path.match(/^\/matches\/([^/]+)\/replays$/))) {
        // 本体はそのままのバイト列。どの本のリプレイかは ?game_no= で添える（省略可）
        const p = auth(req);
        svc.participantMatch(p, g[1]);   // 参加者だけ
        if (svc.isCustom(g[1])) throw new ServiceError('forbidden', '再戦（カスタムルーム）のリプレイは送れません');
        if (!svc.replayBoth(g[1])) { await rawBody(req, MAX_REPLAY_BYTES).catch(() => undefined); return reply(res, 200, { skipped: 'both_consent_required' }); }   // 両者が許可した試合だけ、預かる（それ以外は、保存せずに捨てる）
        const gn = url.searchParams.get('game_no');
        const gameNo = gn !== null && /^\d{1,2}$/.test(gn) ? Number(gn) : null;
        const { meta, duplicate } = replays.add(g[1], p.id, gameNo, await rawBody(req, MAX_REPLAY_BYTES));
        return reply(res, 200, { id: meta.id, sha256: meta.sha256, size: meta.size, duplicate });
      }
      if (m === 'GET' && (g = path.match(/^\/matches\/([^/]+)\/replays$/))) {
        auth(req); svc.getMatch(g[1]);
        return reply(res, 200, withVideo(g[1]).map((r) => ({ id: r.id, playerId: r.playerId, gameNo: r.gameNo, sha256: r.sha256, size: r.size, createdAt: r.createdAt, video: r.video })));
      }
      if (m === 'GET' && (g = path.match(/^\/replays\/([^/]+)$/))) {
        auth(req);
        const meta = replays.meta.get(g[1]); const data = meta && await replays.data(g[1]);
        if (!meta || !data) throw new ServiceError('not_found', 'リプレイがありません');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length,
          'content-disposition': `attachment; filename="${meta.matchId}_${meta.gameNo ?? 'all'}_${meta.id.slice(0, 8)}.rep"` });
        return void res.end(data);
      }
      if (m === 'GET' && (g = path.match(/^\/replays\/([^/]+)\/video$/))) {   // 動画のダウンロード（リプレイと同じく、認証した人なら誰でも）
        auth(req);
        const meta = replays.meta.get(g[1]);
        if (!meta || !videos.has(meta)) throw new ServiceError('not_found', '動画がありません');
        const key = videoKey(meta);   // 動画の本体は、運営者の Google ドライブにある。ダウンロード用のアドレスを渡す（本体は、サーバーを通らない）
        return reply(res, 200, { url: driveDownloadUrl(videos.fileId(key)!), size: videos.size(key) ?? 0, name: `${meta.matchId}_${meta.gameNo ?? 'all'}_${meta.id.slice(0, 8)}.mp4` });
      }
      // --- 録画役（動画を作るPC）だけの道。x-recorder-token が要る ---
      if (path.startsWith('/recorder/')) {
        if (!recorderToken) return reply(res, 404, { error: 'not_found', message: 'not found' });
        if (!isRecorder(req)) throw new ServiceError('unauthorized', '認証が必要です');
        if (m === 'GET' && path === '/recorder/pending') {      // 録画待ちの一覧（古い順）。貸し出しはしない。本数と、動画になった本数も返す
          const items = videos.pending(replays.meta.values());
          return reply(res, 200, { count: items.length, done: videos.count(), items: items.map((p) => ({ key: p.key, replayId: p.meta.id, matchId: p.meta.matchId, gameNo: p.meta.gameNo, size: p.meta.size, leased: p.leased, info: svc.recordingInfo(p.meta.matchId, p.meta.gameNo) ?? null })) });
        }
        if (m === 'GET' && path === '/recorder/next') {      // 録画する順番が来たリプレイを1つ渡す（無ければ {none:true}）
          const n = videos.next(replays.meta.values());
          if (!n) return reply(res, 200, { none: true });
          return reply(res, 200, { key: n.key, replayId: n.meta.id, matchId: n.meta.matchId, gameNo: n.meta.gameNo, size: n.meta.size, sha256: n.meta.sha256, info: svc.recordingInfo(n.meta.matchId, n.meta.gameNo) ?? null });
        }
        if (m === 'GET' && (g = path.match(/^\/recorder\/replays\/([^/]+)$/))) {
          const meta = replays.meta.get(g[1]); const data = meta && await replays.data(g[1]);
          if (!meta || !data) throw new ServiceError('not_found', 'リプレイがありません');
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length });
          return void res.end(data);
        }
        if (m === 'PUT' && (g = path.match(/^\/recorder\/videos\/([^/]+)$/))) {   // 録画役が、ドライブに上げた動画を、台帳に載せる（本体ではなく、ファイルIDと大きさだけ）
          if (!validKey(g[1]) || ![...replays.meta.values()].some((r) => videoKey(r) === g![1])) throw new ServiceError('not_found', 'リプレイがありません');
          const b = await body(req);
          if (typeof b.fileId !== 'string' || !validFileId(b.fileId)) throw new ServiceError('bad_request', 'ファイルIDが正しくありません');
          videos.register(g[1], b.fileId, Number(b.size) || 0);
          opts.log?.(`video registered key=${g[1].slice(0, 8)} size=${Number(b.size) || 0}`);
          return reply(res, 200, { ok: true });
        }
        if (m === 'POST' && path === '/recorder/deletes') {      // ドライブから消してほしいファイルを渡す（期限切れなど）。渡したら、台帳から外す
          return reply(res, 200, { fileIds: videos.takeDeletes() });
        }
        if (m === 'POST' && (g = path.match(/^\/recorder\/videos\/([^/]+)\/failed$/))) {
          if (!validKey(g[1])) throw new ServiceError('bad_request', '名前が正しくありません');
          const nFail = videos.fail(g[1]);   // 記録（log）の引数の中に置かない: log が無いと、評価されない
          opts.log?.(`video failed key=${g[1].slice(0, 8)} n=${nFail}`);
          return reply(res, 200, { ok: true });
        }
      }
      reply(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof ServiceError) return reply(res, e.code === 'unauthorized' || e.code === 'account_disabled' ? 401 : e.code === 'forbidden' ? 403 : e.code === 'not_found' ? 404 : e.code === 'rate_limited' ? 429 : e.code === 'too_large' ? 413 : 400, { error: e.code, message: e.message });
      reply(res, 400, { error: 'bad_request' });
    }
  });

  const log = opts.log ?? (() => {});
  const sampleMs = opts.sampleMs ?? Number(process.env.SAMPLE_MS || 300_000);
  const history = new StatsHistory(opts.now);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64_000 });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname === '/ws' ? svc.authenticate(url.searchParams.get('token') ?? undefined) : undefined;
    if (!p) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // 運用ログ: 接続と切断（名前は、運用者だけが見るログにだけ出す。JSON文字列にして、改行などの混入を防ぐ）
      const who = `name=${JSON.stringify(p.name)} id=${p.id.slice(0, 8)}`;
      const since = Date.now();
      // 接続時に送られた版（?ver=）と、経路（?src=launcher か mod）。運用ログだけに出す。英数と . - _ だけ、24字まで（改行などの混入を防ぐ）。
      const clean = (v: string | null) => (v ?? '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, 24) || '-';
      const ver = clean(url.searchParams.get('ver')), src = clean(url.searchParams.get('src'));
      const old = sockets.get(p.id);
      // 対戦の成立から終了までは、別の経路（ランチャー ⇄ mod）からの割り込み接続を、受けない（対戦中の接続を、後勝ちで切らない）。
      // 同じ経路の接続し直し（切れたあとの復帰）は、これまでどおり、後勝ち。経路が分からない（古いアプリ）ときは、これまでどおり。
      const curSrc = old ? svc.clientSrc(p.id) : null;
      if (old && src !== '-' && curSrc && curSrc !== src && svc.hasActiveMatch(p.id)) {
        log(`ws reject ${who} reason=in_match src=${src} current_src=${curSrc}`);
        ws.close(4002, 'in_match');
        return;
      }
      if (old) { log(`ws replace ${who}`); old.close(4001, 'replaced'); } // 多重接続は後勝ち。古い方には、理由（4001）を伝える
      sockets.set(p.id, ws);
      svc.markSeen(p.id);
      svc.setClient(p.id, { src: src === '-' ? null : src, ver: ver === '-' ? null : ver });   // 試合の成立時に、試合の記録（DB）へ写す
      log(`ws connect ${who} online=${sockets.size} ver=${ver} src=${src}`);
      if (svc.maintenance) { try { ws.send(JSON.stringify(maintenanceMessage())); } catch { /* 無視 */ } }     // メンテナンス中に、つないだ人にも知らせる
      let alive = true;
      let timedOut = false;
      ws.on('pong', () => { alive = true; });
      const hb = setInterval(() => { if (!alive) { timedOut = true; return ws.terminate(); } alive = false; ws.ping(); }, 15_000);
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          switch (msg.type) {
            case 'queue.join': svc.joinQueue(p, typeof msg.natScore === 'number' ? msg.natScore : undefined,
              validEndpoint(msg.endpoint), msg.mode === 'free' ? 'free' : msg.mode === 'both' ? 'both' : msg.mode === undefined || msg.mode === 'ranked' ? 'ranked' : (() => { throw new ServiceError('invalid', 'modeはranked/free/both'); })(), msg.replayConsent === true);
            break;
            case 'queue.leave': svc.leaveQueue(p.id); break;
            case 'match.accept': svc.accept(p, msg.matchId); break;
            case 'match.decline': svc.decline(p, msg.matchId); break;
            case 'match.leave': svc.leaveMatch(p, msg.matchId); break;
            case 'rematch.request': svc.requestRematch(p, msg.matchId, msg.endpoint && typeof msg.endpoint.host === 'string' && Number.isInteger(msg.endpoint.port) ? { host: msg.endpoint.host, port: msg.endpoint.port } : undefined); break;
            case 'rematch.leave': svc.leaveRematch(p, msg.matchId); break;
            case 'custom.invite': svc.invite(p, String(msg.targetId ?? ''), validEndpoint(msg.endpoint)); break;
            case 'custom.respond': svc.respondInvite(p, String(msg.fromId ?? ''), msg.accept === true, validEndpoint(msg.endpoint)); break;
            case 'custom.cancel': svc.cancelInvite(p); break;
            case 'match.connected': svc.connected(p, msg.matchId, msg.perGame === true); break;
            case 'game.continue': svc.continueGame(p, msg.matchId, msg.endpoint && typeof msg.endpoint.host === 'string' && Number.isInteger(msg.endpoint.port) ? { host: msg.endpoint.host, port: msg.endpoint.port } : undefined); break;
            case 'match.abort': { const detail = typeof msg.detail === 'string' && /^[a-z0-9_]{1,40}$/.test(msg.detail) ? msg.detail : undefined; if (msg.reason === 'self') svc.abandon(p.id, msg.matchId, false, detail); else if (msg.reason === 'quit') svc.abandon(p.id, msg.matchId, true, detail); break; } // 'self'=EFZ が終了（切断として罰）、'quit'=Concerto の「中断」（負けるが罰なし）、'remote'(相手が先に終了)は記録のみ
            case 'presence.lobby': svc.setLobby(p.id, msg.on === true, msg.kind === 'global' ? 'global' : 'room'); break;   // Concerto のロビーに入った・出た（人数だけを数える。名前は出さない）
            case 'chat.say': {
              const r = chat.say(p.id, msg.phrase, msg.charId, Date.now());
              if ('error' in r) { if (r.error === 'bad_phrase') throw new ServiceError('bad_request', 'chat: bad phrase'); break; }     // 速すぎる送信は、静かに捨てる
              opts.persist?.saveChat(r);
              const view = chatView(r);
              for (const [pid, sock] of sockets) { try { sock.send(JSON.stringify({ ...view, mine: pid === p.id })); } catch { /* 無視 */ } }
              break;
            }
            case 'chat.history': ws.send(JSON.stringify({ type: 'chat.history', items: chat.recent().map((e) => ({ ...chatView(e), mine: e.fromId === p.id })) })); break;
            case 'ping': ws.send('{"type":"pong"}'); break;
          }
        } catch (e) {
          ws.send(JSON.stringify({ type: 'error', code: e instanceof ServiceError ? e.code : 'bad_request', message: (e as Error).message }));
        }
      });
      ws.on('close', (code, reasonBuf) => {
        clearInterval(hb);
        const current = sockets.get(p.id) === ws;
        const brief = current ? svc.matchBrief(p.id) : '';        // 切れる前の、試合の状態（原因の切り分け用）
        const rtext = String(reasonBuf || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 40);
        if (current) { sockets.delete(p.id); svc.disconnected(p.id); chat.forget(p.id); svc.markSeen(p.id, true); }
        const why = timedOut ? 'heartbeat_timeout' : code === 4001 ? 'replaced' : code === 1000 || code === 1001 || code === 1005 ? 'normal' : code === 1006 ? 'abnormal' : `code_${code}`;
        log(`ws close ${who} reason=${why} duration_s=${Math.round((Date.now() - since) / 1000)} online=${sockets.size}${current ? '' : ' (old_socket)'} code=${code}${rtext ? ` text="${rtext}"` : ''}${brief}`);
      });
    });
  });

  const timer = setInterval(() => { svc.tick(); udp.sweep(); }, opts.tickMs ?? 1000);
  const sampleNow = () => {      // いまの人数を記録する（メモリと、DBへ）
    const st = svc.stats(sockets.size);
    const s = { t: (opts.now ?? Date.now)(), online: st.online, ranked: st.queue.ranked, free: st.queue.free, playing: st.matches };
    history.add(s);
    opts.persist?.save({ sample: s });
  };
  const sampleTimer = setInterval(sampleNow, sampleMs);
  const firstSample = setTimeout(sampleNow, Math.min(20_000, sampleMs));   // 起動の直後は、みんなが、つなぎ直している最中なので、少し待つ
  const pruneTimer = setInterval(() => { replays.prune(); videos.prune(new Set([...replays.meta.values()].map(videoKey))); }, 3_600_000);   // 保管期限の確認（1時間ごと）。元のリプレイが無い動画も消す
  pruneTimer.unref();
  timer.unref();
  sampleTimer.unref();
  firstSample.unref();

  return {
    svc, http, udp, replays, videos, history, chat,
    close: () => { udp.close(); clearInterval(timer); clearInterval(sampleTimer); clearTimeout(firstSample); for (const ws of sockets.values()) ws.terminate(); wss.close(); http.close(); },
  };
}
