import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { Persister, pgliteDb } from '../src/db.ts';
import { setCatalog } from '../src/titles.ts';

test('REST+WebSocket: 登録→キュー→成立→受諾→報告→結果', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`http://${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
  const [a, b] = [await reg('A'), await reg('B')];

  const connect = (tok: string) => new Promise<{ ws: WebSocket; next: (t: string) => Promise<any> }>((res) => {
    const ws = new WebSocket(`ws://${base}/ws?token=${tok}`);
    const buf: any[] = []; const waiters: Array<[string, (m: any) => void]> = [];
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      const i = waiters.findIndex(([t]) => t === m.type);
      if (i >= 0) waiters.splice(i, 1)[0][1](m); else buf.push(m);
    });
    const next = (t: string) => new Promise<any>((r) => { const i = buf.findIndex((m) => m.type === t); i >= 0 ? r(buf.splice(i, 1)[0]) : waiters.push([t, r]); });
    ws.on('open', () => res({ ws, next }));
  });
  const ca = await connect(a.token), cb = await connect(b.token);
  ca.ws.send(JSON.stringify({ type: 'queue.join' }));
  cb.ws.send(JSON.stringify({ type: 'queue.join' }));
  const fa = await ca.next('match.found'); const fb = await cb.next('match.found');
  assert.notEqual(fa.role, fb.role);
  for (const [c, f] of [[ca, fa], [cb, fb]] as const) c.ws.send(JSON.stringify({ type: 'match.accept', matchId: f.matchId }));
  await ca.next('match.start');
  const post = (tok: string, body: object) => fetch(`http://${base}/matches/${fa.matchId}/games`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
  for (const no of [1, 2]) for (const tok of [a.token, b.token]) assert.equal((await post(tok, { game_no: no, winner: 'host' })).status, 200);
  const ra = await ca.next('match.result');
  assert.equal(ra.won, fa.role === 'host');
  const me = await (await fetch(`http://${base}/me`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any;
  assert.equal(me.games, 2);
  assert.equal((await fetch(`http://${base}/me`)).status, 401);
  ca.ws.close(); cb.ws.close(); app.close();
});

test('REST+WebSocket: フリーマッチ(mode=free)は成立しても/meのランク欄を変えず、フリー戦績に出る。不正なmodeはエラー', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`http://${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
  const [a, b] = [await reg('A'), await reg('B')];
  const connect = (tok: string) => new Promise<{ ws: WebSocket; next: (t: string) => Promise<any> }>((res) => {
    const ws = new WebSocket(`ws://${base}/ws?token=${tok}`);
    const buf: any[] = []; const waiters: Array<[string, (m: any) => void]> = [];
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      const i = waiters.findIndex(([t]) => t === m.type);
      if (i >= 0) waiters.splice(i, 1)[0][1](m); else buf.push(m);
    });
    const next = (t: string) => new Promise<any>((r) => { const i = buf.findIndex((m) => m.type === t); i >= 0 ? r(buf.splice(i, 1)[0]) : waiters.push([t, r]); });
    ws.on('open', () => res({ ws, next }));
  });
  const ca = await connect(a.token), cb = await connect(b.token);
  ca.ws.send(JSON.stringify({ type: 'queue.join', mode: 'bogus' }));
  assert.equal((await ca.next('error')).code, 'invalid');
  ca.ws.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));
  cb.ws.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));
  const fa = await ca.next('match.found'); await cb.next('match.found');
  assert.equal(fa.mode, 'free');
  for (const c of [ca, cb]) c.ws.send(JSON.stringify({ type: 'match.accept', matchId: fa.matchId }));
  assert.equal((await ca.next('match.start')).mode, 'free');
  const post = (tok: string, body: object) => fetch(`http://${base}/matches/${fa.matchId}/games`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
  for (const no of [1, 2]) for (const tok of [a.token, b.token]) assert.equal((await post(tok, { game_no: no, winner: 'host' })).status, 200);
  const ra = await ca.next('match.result');
  assert.equal(ra.mode, 'free');
  const me = await (await fetch(`http://${base}/me`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any;
  assert.equal(me.games, 0);
  assert.equal(me.placementGamesLeft, 5);
  assert.equal(me.free.games, 2);
  const ms = await (await fetch(`http://${base}/players/${a.id}/matches`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any[];
  assert.equal(ms[0].mode, 'free');
  ca.ws.close(); cb.ws.close(); app.close();
});

test('同じIPからの登録は上限で429になり、healthzは常に200', async () => {
  const app = createApp({ registerLimit: 3 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as any).port}`;
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: `p${i}` }) });
      assert.equal(r.status, 200);
    }
    const over = await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: 'over' }) });
    assert.equal(over.status, 429);
    assert.equal((await over.json() as any).error, 'rate_limited');
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally { app.close(); }
});

test('trustProxy: X-Forwarded-For ごとに数える', async () => {
  const app = createApp({ registerLimit: 1, trustProxy: true });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as any).port}`;
  try {
    const reg = (ip: string, n: string) => fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: n }), headers: { 'x-forwarded-for': ip } });
    assert.equal((await reg('203.0.113.1', 'a')).status, 200);
    assert.equal((await reg('203.0.113.1', 'b')).status, 429);
    assert.equal((await reg('203.0.113.2', 'c')).status, 200);
  } finally { app.close(); }
});

test('/stats: 認証なしで、接続中・待機中・対戦中の人数だけが分かる', async () => {
  const app = createApp({ tickMs: 20 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const port = (app.http.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const stats = async () => (await fetch(`${base}/stats`)).json() as Promise<any>;
  try {
    assert.deepEqual(await stats(), { online: 0, queue: { ranked: 0, free: 0 }, matches: 0, lobby: { users: 0, global: 0 }, maintenance: null, notice: null, totals: { players: 0, matches: 0, played: 0, games: 0, done24h: 0 } });
    const reg = async (n: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: n }) })).json() as Promise<{ token: string }>;
    const a = await reg('A'), b = await reg('B'), c = await reg('C');
    const open = (tok: string) => new Promise<WebSocket>((res) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}`); w.on('open', () => res(w)); });
    const wa = await open(a.token), wb = await open(b.token), wc = await open(c.token);
    assert.equal((await stats()).online, 3);
    wa.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));
    await new Promise((r) => setTimeout(r, 80));
    let s = await stats();
    assert.deepEqual([s.queue.free, s.queue.ranked], [1, 0]);
    wb.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));    // 2人そろうとマッチ成立 → 待機から対戦中へ
    await new Promise((r) => setTimeout(r, 200));
    s = await stats();
    assert.deepEqual([s.queue.free, s.matches], [0, 1]);
    assert.equal(JSON.stringify(s).includes('"A"'), false);            // 名前を含まない
    wc.close();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await stats()).online, 2);
    wa.close(); wb.close();
  } finally { app.close(); }
});

test('PATCH /me: 表示名を変えられる。不正な名前・対戦中・キュー中は拒否する', async () => {
  const app = createApp({ tickMs: 20 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const port = (app.http.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const reg = async (n: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: n }) })).json() as Promise<{ id: string; token: string }>;
    const a = await reg('Old'), b = await reg('Other');
    const patch = (tok: string | null, name: unknown) => fetch(`${base}/me`, { method: 'PATCH', headers: tok ? { authorization: `Bearer ${tok}` } : {}, body: JSON.stringify({ name }) });
    const me = async (tok: string) => (await fetch(`${base}/me`, { headers: { authorization: `Bearer ${tok}` } })).json() as Promise<any>;

    let r = await patch(a.token, '  新しい名前  ');
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).name, '新しい名前');                  // 前後の空白は除く
    assert.equal((await me(a.token)).name, '新しい名前');
    assert.equal((await patch(null, 'x')).status, 401);
    for (const bad of ['', '   ', 'x'.repeat(21), 'a\nb', 'a\u0000b', 123 as unknown as string]) {
      const s = (await patch(a.token, bad)).status;
      if (bad === 123 as unknown) assert.equal(s, 200);                          // 数値は文字列にして扱う（"123"）
      else assert.equal(s, 400, JSON.stringify(bad));
    }
    assert.equal((await me(a.token)).name, '123');
    assert.equal((await patch(a.token, 'x'.repeat(20))).status, 200);            // ちょうど20文字は通る
    assert.equal((await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: 'bad\nname' }) })).status, 400);   // 登録でも同じ検査

    // キューに入っている間は変えられない
    const open = (tok: string) => new Promise<WebSocket>((res) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}`); w.on('open', () => res(w)); });
    const wa = await open(a.token);
    wa.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));
    await new Promise((r) => setTimeout(r, 80));
    r = await patch(a.token, 'Later');
    assert.equal(r.status, 400); assert.equal(((await r.json()) as any).error, 'in_queue');
    wa.send(JSON.stringify({ type: 'queue.leave' }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await patch(a.token, 'Later')).status, 200);                   // 抜ければ変えられる
    wa.close();
  } finally { app.close(); }
});

test('WS: 同じプレイヤーが別に接続すると、古い方は、理由コード 4001 で閉じられる（後勝ち）', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const port = (app.http.address() as AddressInfo).port;
  try {
    const reg = (await (await fetch(`http://127.0.0.1:${port}/auth/register`, { method: 'POST', body: JSON.stringify({ name: 'Dup' }) })).json()) as { token: string };
    const open = () => new Promise<WebSocket>((res) => { const w = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${reg.token}`); w.on('open', () => res(w)); });
    const first = await open();
    const closed = new Promise<{ code: number; reason: string }>((res) => first.on('close', (code, reason) => res({ code, reason: reason.toString() })));
    const second = await open();
    const c = await closed;
    assert.equal(c.code, 4001);
    assert.equal(c.reason, 'replaced');
    assert.equal(second.readyState, WebSocket.OPEN);      // 新しい方は生きている
    second.close();
  } finally { app.close(); }
});

test('WS: 対戦の成立から終了までは、別の経路（launcher ⇄ mod）からの割り込み接続を受けない。同じ経路の接続し直しは、後勝ち', async () => {
  const app = createApp({ tickMs: 30 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const port = (app.http.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const reg = async (name: string) => (await (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json()) as { token: string };
    const a = await reg('Aka'), b = await reg('Bee');
    const open = (tok: string, src: string) => new Promise<{ ws: WebSocket; got: any[]; closed: Promise<{ code: number; reason: string }> }>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${tok}&src=${src}&ver=9.9.9`);
      const got: any[] = [];
      const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
      ws.on('message', (d) => got.push(JSON.parse(String(d))));
      ws.on('open', () => res({ ws, got, closed }));
    });
    const A = await open(a.token, 'launcher');
    const B = await open(b.token, 'launcher');
    // 対戦の前は、別の経路でも、後勝ち（古い方が 4001 で閉じる）
    const A0 = await open(a.token, 'mod');
    assert.equal((await A.closed).code, 4001);
    A0.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const A1 = await open(a.token, 'launcher');
    A1.ws.send(JSON.stringify({ type: 'queue.join', mode: 'free' })); B.ws.send(JSON.stringify({ type: 'queue.join', mode: 'free' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(A1.got.some((m) => m.type === 'match.found'), '成立した');
    // 成立後に、別の経路（mod）から接続すると、断られる。いまの接続（launcher）は、切られない
    const X = await open(a.token, 'mod');
    const xc = await X.closed;
    assert.equal(xc.code, 4002); assert.equal(xc.reason, 'in_match');
    assert.equal(A1.ws.readyState, WebSocket.OPEN);
    // 同じ経路（launcher）の接続し直しは、後勝ち
    const A2 = await open(a.token, 'launcher');
    assert.equal((await A1.closed).code, 4001);
    assert.equal(A2.ws.readyState, WebSocket.OPEN);
    A2.ws.close(); B.ws.close();
  } finally { app.close(); }
});

test('GET /me/profile と /players/:id/profile: 戦績の詳細。認証が必要。存在しないプレイヤーは404', async () => {
  const app = createApp({ tickMs: 20 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const port = (app.http.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const reg = async (n: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name: n }) })).json() as Promise<{ id: string; token: string }>;
    const a = await reg('ProfA'), b = await reg('ProfB');
    const get = (path: string, tok: string | null) => fetch(`${base}${path}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
    let r = await get('/me/profile', a.token);
    assert.equal(r.status, 200);
    const d = await r.json() as any;
    assert.equal(d.name, 'ProfA');
    for (const k of ['record', 'characters', 'recent', 'placement', 'free']) assert.ok(k in d, k);
    assert.deepEqual(d.record.ranked, { wins: 0, losses: 0, draws: 0 });
    assert.deepEqual(d.recent, []);
    r = await get(`/players/${b.id}/profile`, a.token);                          // 他人のプロフィール
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).name, 'ProfB');
    assert.equal((await get('/me/profile', null)).status, 401);
    assert.equal((await get(`/players/${b.id}/profile`, null)).status, 401);
    assert.equal((await get('/players/00000000-0000-0000-0000-000000000000/profile', a.token)).status, 404);
  } finally { app.close(); }
});

test('/stats: 外部のWEBサイトのブラウザから読める（CORS）。他の道は許可しない。名前は含まない', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const r = await fetch(`${base}/stats`, { headers: { origin: 'https://example.org' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(Object.keys(await r.json() as object).sort(), ['lobby', 'maintenance', 'matches', 'notice', 'online', 'queue', 'totals']);
  const pre = await fetch(`${base}/stats`, { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'GET' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  const other = await fetch(`${base}/healthz`, { headers: { origin: 'https://example.org' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const leaderboard = await fetch(`${base}/leaderboard`, { headers: { origin: 'https://example.org' } });
  assert.equal(leaderboard.headers.get('access-control-allow-origin'), null);
  app.http.close();
});

test('運用ログ: WebSocket の接続・多重接続（置き換え）・切断が、名前つきで出る。IP やトークンは出ない', async () => {
  const lines: string[] = [];
  const app = createApp({ tickMs: 50, log: (l) => lines.push(l) });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`http://${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
  const a = await reg('あかね"x');                 // 引用符を含む名前でも、1行に収まる（JSON文字列で出す）
  const open = () => new Promise<WebSocket>((res) => { const ws = new WebSocket(`ws://${base}/ws?token=${a.token}`); ws.on('open', () => res(ws)); });
  const ws1 = await open();
  const closed1 = new Promise<number>((r) => ws1.on('close', (c) => r(c)));
  const ws2 = await open();                       // 同じ人が、もう一度つなぐ → 古い方が、置き換えられる
  assert.equal(await closed1, 4001);
  const closed2 = new Promise<void>((r) => ws2.on('close', () => r()));
  ws2.close(); await closed2;
  await new Promise((r) => setTimeout(r, 100));
  const text = lines.join('\n');
  assert.ok(lines.some((l) => l.startsWith('ws connect ') && l.includes('online=1')), text);
  assert.ok(lines.some((l) => l.startsWith('ws replace ')), text);
  assert.ok(lines.some((l) => l.startsWith('ws close ') && l.includes('reason=replaced') && l.includes('(old_socket)')), text);
  assert.ok(lines.some((l) => l.startsWith('ws close ') && l.includes('reason=normal') && l.includes('online=0')), text);
  assert.ok(lines.every((l) => !l.includes('\n')), '1行に収まる');
  assert.ok(lines.some((l) => l.includes('name="あかね\\"x"')), '名前は JSON 文字列で出る: ' + text);
  assert.ok(!text.includes(a.token) && !text.includes('127.0.0.1'), 'トークンも IP も出ない');
  app.close();
});

test('/stats の totals と /stats/history: これまでの合計と、人数の履歴。認証なし・名前なし・CORS つき。期間は上限で切る', async () => {
  const app = createApp({ tickMs: 50, sampleMs: 40 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
  const a = await reg('あかね'), b = await reg('みすず');
  const ws = [new WebSocket(`ws://${base.slice(7)}/ws?token=${a.token}`), new WebSocket(`ws://${base.slice(7)}/ws?token=${b.token}`)];
  await Promise.all(ws.map((w) => new Promise((r) => w.on('open', r))));
  await new Promise((r) => setTimeout(r, 250));                         // 数回、記録される
  const st = await (await fetch(`${base}/stats`)).json() as any;
  assert.equal(st.online, 2);
  assert.deepEqual(Object.keys(st.totals).sort(), ['done24h', 'games', 'matches', 'played', 'players']);
  assert.equal(st.totals.players, 2);
  assert.equal(st.totals.matches, 0);
  const r = await fetch(`${base}/stats/history?hours=999`, { headers: { origin: 'https://example.org' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const h = await r.json() as any;
  assert.deepEqual(h.fields, ['t', 'online', 'ranked', 'free', 'playing']);
  assert.equal(h.intervalMs, 40);
  assert.ok(h.points.length >= 2, `記録がたまる: ${h.points.length}`);
  assert.ok(h.points.some((p: number[]) => p[1] === 2), '2人つないだ記録がある');
  assert.ok(!JSON.stringify(h).includes('あかね'), '名前は出ない');
  const pre = await fetch(`${base}/stats/history`, { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'GET' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  ws.forEach((w) => w.close()); app.close();
});

test('/stats/ranking: 外部の WEB ページ向けのランキング。認証なし・CORS つき。ID や処分の情報は出さない', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  for (const name of ['あかね', 'みすず']) await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) });
  const p1 = [...app.svc.players.values()][0], p2 = [...app.svc.players.values()][1];
  p1.rank = { tier: 11, points: 28 } as any; p1.games = 6;
  p2.rank = { tier: 11, points: 40 } as any; p2.games = 9;
  const r = await fetch(`${base}/stats/ranking?limit=1`, { headers: { origin: 'https://example.org' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const j = await r.json() as any;
  assert.equal(j.total, 2); assert.equal(j.placement, 0);
  assert.equal(j.players.length, 1, 'limit で切る');
  assert.deepEqual(Object.keys(j.players[0]).sort(), ['games', 'name', 'points', 'position', 'tier', 'tierName']);
  assert.equal(j.players[0].name, 'みすず'); assert.equal(j.players[0].position, 1); assert.equal(j.players[0].tierName, '二段');
  assert.ok(!JSON.stringify(j).includes(p1.id), 'ID は出ない');
  const pre = await fetch(`${base}/stats/ranking`, { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'GET' } });
  assert.equal(pre.status, 204);
  app.http.close();
});

test('/stats/matches: 1時間ごとの対戦数（ランク・フリー別）。成立して最後まで進んだ試合だけ。認証なし・名前なし・CORS つき', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const now = Date.now();
  const mk = (id: string, mode: string, state: string, at: number) => app.svc.matches.set(id, { id, mode, state, foundAt: at, games: [] } as any);
  mk('a', 'ranked', 'done', now - 60_000); mk('b', 'free', 'done', now - 60_000); mk('c', 'free', 'done', now - 5 * 3_600_000);
  mk('d', 'ranked', 'aborted', now - 60_000); mk('e', 'ranked', 'done', now - 400 * 3_600_000);      // 中断と、範囲の外は、数えない
  const r = await fetch(`${base}/stats/matches?hours=24`, { headers: { origin: 'https://example.org' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const j = await r.json() as any;
  assert.equal(j.bucketMs, 3_600_000); assert.equal(j.ranked.length, 24); assert.equal(j.free.length, 24);
  assert.equal(j.ranked.reduce((a: number, b: number) => a + b, 0), 1);
  assert.equal(j.free.reduce((a: number, b: number) => a + b, 0), 2);
  assert.ok(!JSON.stringify(j).includes('"id"'), 'ID は出ない');
  const big = await (await fetch(`${base}/stats/matches?hours=99999`)).json() as any;
  assert.equal(big.ranked.length, 168, '期間は上限で切る');
  const pre = await fetch(`${base}/stats/matches`, { method: 'OPTIONS', headers: { origin: 'https://example.org', 'access-control-request-method': 'GET' } });
  assert.equal(pre.status, 204);
  app.http.close();
});

test('メンテナンス: 運営用の合言葉で切り替え。中は新しい対戦を組まず（待機は残る）、招待・再戦は断り、接続中の人と、あとからつないだ人に知らせる。/stats に出る', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 30, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string; id: string }>;
  const post = (body: object, token?: string) => fetch(`${base}/admin/maintenance`, { method: 'POST', headers: token ? { 'x-admin-token': token } : {}, body: JSON.stringify(body) });
  assert.equal((await post({ on: true })).status, 401, '合言葉なしは断る');
  assert.equal((await post({ on: true }, 'wrong-token-0000000000')).status, 401, '違う合言葉は断る');
  const a = await reg('あかね'), b = await reg('みすず');
  const open = async (t: string) => { const ws = new WebSocket(`ws://${base.slice(7)}/ws?token=${t}`); const got: any[] = []; ws.on('message', (d) => got.push(JSON.parse(String(d)))); await new Promise((r) => ws.on('open', r)); return { ws, got }; };
  const A = await open(a.token);
  const on = await post({ on: true, message: '15分ほどで終わります', etaMinutes: 15 }, TOKEN);
  assert.equal(on.status, 200);
  assert.equal(((await on.json()) as any).maintenance.message, '15分ほどで終わります');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(A.got.some((m) => m.type === 'maintenance' && m.on === true && m.message.includes('15分')), '接続中の人に知らせる');
  const B = await open(b.token);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(B.got.some((m) => m.type === 'maintenance' && m.on === true), 'あとからつないだ人にも知らせる');
  const st = await (await fetch(`${base}/stats`)).json() as any;
  assert.equal(st.maintenance.message, '15分ほどで終わります');
  // 待機しても、メンテナンス中は組まれない（待機は残る）
  A.ws.send(JSON.stringify({ type: 'queue.join' })); B.ws.send(JSON.stringify({ type: 'queue.join' }));
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(![...A.got, ...B.got].some((m) => m.type === 'match.found'), '組まれない');
  assert.equal(((await (await fetch(`${base}/stats`)).json()) as any).queue.ranked, 2, '待機は残る');
  // 招待は断る
  A.ws.send(JSON.stringify({ type: 'custom.invite', targetId: b.id }));
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(A.got.some((m) => m.type === 'error' && m.code === 'maintenance'), '招待は断る');
  // 解除すると、組まれる
  await post({ on: false }, TOKEN);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(A.got.some((m) => m.type === 'maintenance' && m.on === false), '解除も知らせる');
  assert.ok(A.got.some((m) => m.type === 'match.found'), '解除したら、組まれる');
  assert.equal(((await (await fetch(`${base}/stats`)).json()) as any).maintenance, null);
  A.ws.close(); B.ws.close(); app.close();
});

test('メンテナンス: 合言葉を設定していなければ、運営用の道は、ないものとして扱う（404）', async () => {
  const app = createApp({ tickMs: 50, adminToken: '' });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const r = await fetch(`${base}/admin/maintenance`, { method: 'POST', headers: { 'x-admin-token': 'anything-0123456789' }, body: '{"on":true}' });
  assert.equal(r.status, 404);
  app.http.close();
});

test('メンテナンスの予告: 運営用の合言葉で設定・取り消し。メンテナンスの切り替えは、しない。入ると、予告は消える', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 50, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const post = (body: object, token?: string) => fetch(`${base}/admin/maintenance`, { method: 'POST', headers: token ? { 'x-admin-token': token } : {}, body: JSON.stringify(body) });
  const stats = async () => await (await fetch(`${base}/stats`)).json() as any;
  assert.equal((await post({ notice: { startAt: Date.now() + 3600_000 } })).status, 401, '合言葉なしは断る');
  const at = Date.now() + 3600_000;
  const r = await post({ notice: { startAt: at, message: '対戦は、そのあとで再開します', etaMinutes: 10 } }, TOKEN);
  assert.equal(r.status, 200);
  let st = await stats();
  assert.deepEqual(st.notice, { message: '対戦は、そのあとで再開します', startAt: at, etaMinutes: 10 });
  assert.equal(st.maintenance, null, '予告だけでは、メンテナンスに入らない');
  assert.equal((await post({ notice: null }, TOKEN)).status, 200);
  assert.equal((await stats()).notice, null, '取り消せる');
  await post({ notice: { startAt: at, message: 'もうすぐ' } }, TOKEN);
  await post({ on: true, message: '更新中', etaMinutes: 5 }, TOKEN);
  st = await stats();
  assert.equal(st.notice, null, 'メンテナンスに入ったら、予告は消える');
  assert.equal(st.maintenance.message, '更新中');
  await post({ on: false }, TOKEN);
  assert.equal((await stats()).notice, null);
  app.http.close();
});

test('称号: GET /titles は、認証なしで一覧を返す。運営の合言葉で、DB の変更を読み直せる', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const db = await pgliteDb();
  const persist = new Persister(db);
  await persist.migrate();
  setCatalog(await persist.loadCatalog());
  const app = createApp({ tickMs: 50, adminToken: TOKEN, persist });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const get = async () => (await fetch(`${base}/titles`)).json() as Promise<any>;
  const before = await get();
  assert.ok(before.titles.some((t: any) => t.id === 'dan1' && t.name.ja === '黒帯' && t.name.en === 'Black Belt'));
  assert.ok(before.titles.find((t: any) => t.id === 'years_warrior').param === 'years' && before.maxYears === 30);
  assert.equal(before.characters.length, 22);
  assert.equal(JSON.stringify(before).includes('rule'), false, '条件は、外には出さない');
  // 運営が、SQL で、称号を足して、名前を直し、一つを無効にする → 合言葉つきの POST で、反映
  await db.query(`INSERT INTO titles (id,sort,kind,param,rule,name_ja,name_en) VALUES ('cup1',300,'achievement',NULL,'{"metric":"total_games","op":">=","value":1}','大会参加','Cup Entrant')`);
  await db.query(`UPDATE titles SET name_ja='ふつうの黒帯' WHERE id='dan1'`);
  await db.query(`UPDATE titles SET enabled=false WHERE id='fawn'`);
  assert.ok(before.titles.every((t: any) => !('image' in t)), '画像を決めていない称号には、image が無い');
  await db.query(`UPDATE titles SET image='1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-45', image_en='1English_file_id_0123456789' WHERE id='dan10'`);
  await db.query(`UPDATE titles SET image='../etc/passwd' WHERE id='dan9'`);
  await db.query(`UPDATE titles SET image='1OnlyJa_file_id_0123456789' WHERE id='dan8'`);
  await db.query(`UPDATE titles SET image='1Generic_file_id_0123456789', image_en='1GenericEn_file_id_0123456789' WHERE id='char_love'`);
  await db.query(`INSERT INTO title_images (title_id,lang,param,file_id) VALUES
    ('char_love','ja','Akane','1Akane_file_id_0123456789'), ('char_love','en','Akane','1AkaneEn_file_id_0123456789'), ('char_love','ja','Nayuki (Awake)','1Nayuki_file_id_0123456789'), ('char_love','ja','Nobody','1Nobody_file_id_0123456789'),
    ('char_love','fr','Akane','1French_file_id_0123456789'),
    ('years_warrior','ja','5','1Five_file_id_0123456789'), ('years_warrior','ja','30','1Thirty_file_id_0123456789'), ('years_warrior','ja','31','1Over_file_id_0123456789'), ('years_warrior','ja','05','1Zero_file_id_0123456789'),
    ('years_warrior','ja','7','bad id'), ('dan1','ja','x','1NoParam_file_id_0123456789')`);
  assert.ok(!('ranks' in before), '段位の画像が 1 つも無ければ、ranks は付かない');
  await db.query(`INSERT INTO rank_images (tier,lang,file_id) VALUES (22,'ja','1Rank22_file_id_0123456789'), (20,'ja','1Rank20_file_id_0123456789'), (20,'en','1Rank20En_file_id_0123456789'),
    (20,'fr','1French_file_id_0123456789'), (21,'ja','bad id'), (99,'ja','1Nowhere_file_id_0123456789')`);
  const reload = (token?: string) => fetch(`${base}/admin/titles/reload`, { method: 'POST', headers: token ? { 'x-admin-token': token } : {} });
  assert.equal((await reload()).status, 401);
  assert.equal((await reload(TOKEN)).status, 200);
  const after = await get();
  assert.deepEqual(after.titles.find((t: any) => t.id === 'dan10').image, { ja: '1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-45', en: '1English_file_id_0123456789' });
  assert.deepEqual(after.titles.find((t: any) => t.id === 'dan8').image, { ja: '1OnlyJa_file_id_0123456789' }, '英語版が無ければ、ja だけ');
  assert.ok(!('image' in after.titles.find((t: any) => t.id === 'dan9')), 'ファイルID の形でないものは、出さない');
  assert.notEqual(after.version, before.version);
  assert.deepEqual(after.titles.find((t: any) => t.id === 'char_love').image, { ja: '1Generic_file_id_0123456789', en: '1GenericEn_file_id_0123456789' }, '〇〇のある称号も、選ぶ前の版の image を持てる（images と両方付く）');
  assert.deepEqual(after.titles.find((t: any) => t.id === 'char_love').images,
    { ja: { Akane: '1Akane_file_id_0123456789', 'Nayuki (Awake)': '1Nayuki_file_id_0123456789' }, en: { Akane: '1AkaneEn_file_id_0123456789' } }, 'カタログにいないキャラ・知らない言語は、出さない');
  assert.deepEqual(after.titles.find((t: any) => t.id === 'years_warrior').images, { ja: { '30': '1Thirty_file_id_0123456789', '5': '1Five_file_id_0123456789' } }, '1〜30 の数字だけ。形の悪い ID は、出さない');
  assert.ok(!('images' in after.titles.find((t: any) => t.id === 'dan1')), '〇〇の無い称号には、images を付けない');
  assert.ok(!('images' in after.titles.find((t: any) => t.id === 'veteran_char')));
  assert.equal(after.imageUrl, 'https://drive.usercontent.google.com/download?id={fileId}&export=download&confirm=t');
  assert.deepEqual(after.ranks, [{ tier: 20, image: { ja: '1Rank20_file_id_0123456789', en: '1Rank20En_file_id_0123456789' } }, { tier: 22, image: { ja: '1Rank22_file_id_0123456789' } }],
    '段位の画像は、tier の小さい順。無い段位・知らない言語・形の悪い ID は、出さない');
  assert.ok(!('imageUrl' in before), '画像が 1 つも無いあいだは、いままでと同じ形');
  assert.ok(after.titles.some((t: any) => t.id === 'cup1'));
  assert.equal(after.titles.find((t: any) => t.id === 'dan1').name.ja, 'ふつうの黒帯');
  assert.ok(!after.titles.some((t: any) => t.id === 'fawn'));
  app.close();
  setCatalog((await import('../src/titles.ts')).catalog());   // 以降の試験に、影響させない（下で戻す）
  const { Catalog, DEFAULT_CHARS, DEFAULT_ROWS } = await import('../src/titles.ts');
  setCatalog(new Catalog(DEFAULT_ROWS, DEFAULT_CHARS));
});

test('運営用: 問い合わせの調査（GET /admin/player/<ID>）。合言葉が要る・先頭8文字以上で引ける・トークンと接続先は含めない', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 50, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string; id: string }>;
  const a = await reg('あかね');
  const get = (id: string, token?: string) => fetch(`${base}/admin/player/${id}`, { headers: token ? { 'x-admin-token': token } : {} });
  assert.equal((await get(a.id)).status, 401, '合言葉なしは断る');
  assert.equal((await get(a.id, 'wrong-token-0000000000')).status, 401, '違う合言葉は断る');
  const full = await get(a.id, TOKEN);
  assert.equal(full.status, 200);
  const j = (await full.json()) as any;
  assert.equal(j.player.id, a.id);
  assert.equal(j.player.name, 'あかね');
  assert.equal(j.matchCount, 0);
  assert.deepEqual(j.recent, []);
  const text = JSON.stringify(j);
  assert.ok(!text.includes(a.token), 'トークンは含めない');
  assert.ok(!/endpoint|tokenHash|token_hash/.test(text), '接続先・ハッシュは含めない');
  assert.equal(((await (await get(a.id.slice(0, 8), TOKEN)).json()) as any).player.id, a.id, '先頭8文字で引ける');
  assert.equal((await get(a.id.slice(0, 7), TOKEN)).status, 404, '8文字未満は引けない');
  assert.equal((await get('00000000-0000', TOKEN)).status, 404, '無いIDは404');
  app.close();
  const off = createApp({ tickMs: 50, adminToken: '' });
  await new Promise<void>((r) => off.http.listen(0, r));
  const b2 = `http://127.0.0.1:${(off.http.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${b2}/admin/player/aaaaaaaa`, { headers: { 'x-admin-token': 'anything-0123456789' } })).status, 404, '合言葉未設定なら、道がない');
  off.close();
});

test('引き継ぎコード: 本人の発行・運営の発行（合言葉が要る）・交換（認証なし）・古い接続は4003で切れる・間違いはIPごとに回数制限', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 50, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string; id: string }>;
  const a = await reg('あかね');
  const auth = (t: string) => ({ authorization: `Bearer ${t}` });
  assert.equal((await fetch(`${base}/me/claim-code`, { method: 'POST' })).status, 401, '認証なしは断る');
  const ws = new WebSocket(`ws://${base.slice(7)}/ws?token=${a.token}`);
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  await new Promise<void>((r) => ws.on('open', () => r()));
  // 本人の発行 → 交換
  const mine = (await (await fetch(`${base}/me/claim-code`, { method: 'POST', headers: auth(a.token) })).json()) as any;
  assert.match(mine.code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  const ex = await fetch(`${base}/auth/claim`, { method: 'POST', body: JSON.stringify({ code: mine.code }) });
  assert.equal(ex.status, 200);
  const got = (await ex.json()) as any;
  assert.equal(got.id, a.id);
  assert.equal(await closed, 4003, '古いトークンの接続は、4003で切れる');
  assert.equal((await fetch(`${base}/me`, { headers: auth(a.token) })).status, 401, '古いトークンは使えない');
  assert.equal((await fetch(`${base}/me`, { headers: auth(got.token) })).status, 200, '新しいトークンで入れる');
  assert.equal((await fetch(`${base}/auth/claim`, { method: 'POST', body: JSON.stringify({ code: mine.code }) })).status, 400, '1回きり');
  // 運営の発行
  const adm = (token?: string) => fetch(`${base}/admin/player/${a.id.slice(0, 8)}/claim-code`, { method: 'POST', headers: token ? { 'x-admin-token': token } : {} });
  assert.equal((await adm()).status, 401, '合言葉なしは断る');
  assert.equal((await fetch(`${base}/admin/player/00000000/claim-code`, { method: 'POST', headers: { 'x-admin-token': TOKEN } })).status, 404);
  const issued = (await (await adm(TOKEN)).json()) as any;
  assert.equal(issued.id, a.id); assert.equal(issued.name, 'あかね');
  const ex2 = await fetch(`${base}/auth/claim`, { method: 'POST', body: JSON.stringify({ code: issued.code }) });
  assert.equal(ex2.status, 200);
  // 間違いが10回たまると、その後は429（正しいコードでも）
  for (let i = 0; i < 9; i++) assert.equal((await fetch(`${base}/auth/claim`, { method: 'POST', body: JSON.stringify({ code: 'AAAAA-AAAAA' }) })).status, 400);   // 先の「1回きり」の失敗と合わせて10回
  assert.equal((await fetch(`${base}/auth/claim`, { method: 'POST', body: JSON.stringify({ code: 'AAAAA-AAAAA' }) })).status, 429);
  app.close();
});

test('運営用: 空のアカウントの掃除（GET /admin/empty-players・POST /admin/empty-players/delete）。合言葉が要る・指定したものだけ消す', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 50, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string; id: string }>;
  const a = await reg('空っぽ'), b = await reg('もう一人');
  const adm = { 'x-admin-token': TOKEN };
  assert.equal((await fetch(`${base}/admin/empty-players`)).status, 401, '合言葉なしは断る');
  assert.equal((await fetch(`${base}/admin/empty-players/delete`, { method: 'POST', body: '{"ids":["x"]}' })).status, 401);
  const list = (await (await fetch(`${base}/admin/empty-players?minAgeDays=0`, { headers: adm })).json()) as any;
  assert.equal(list.count, 2);
  assert.deepEqual(list.candidates.map((c: any) => c.name).sort(), ['もう一人', '空っぽ']);
  assert.equal(list.candidates[0].lastSeenAt, null, 'つないだ記録が無ければ、null');
  const ws = new WebSocket(`ws://${base.slice(7)}/ws?token=${b.token}`);
  await new Promise<void>((r) => ws.on('open', () => r()));
  const seen = (await (await fetch(`${base}/admin/player/${b.id.slice(0, 8)}`, { headers: adm })).json()) as any;
  assert.ok(typeof seen.player.lastSeenAt === 'number', 'つないだら、記録される');
  assert.deepEqual(((await (await fetch(`${base}/admin/empty-players?minAgeDays=0`, { headers: adm })).json()) as any).candidates.map((c: any) => c.name), ['空っぽ'], 'つながっている人は、候補にならない');
  ws.close();
  assert.equal(((await (await fetch(`${base}/admin/empty-players?minAgeDays=1`, { headers: adm })).json()) as any).count, 0, '登録したばかりは、日数で除かれる');
  assert.equal((await fetch(`${base}/admin/empty-players/delete`, { method: 'POST', headers: adm, body: '{}' })).status, 400, 'ids が無いと断る');
  const del = (await (await fetch(`${base}/admin/empty-players/delete`, { method: 'POST', headers: adm, body: JSON.stringify({ ids: [a.id] }) })).json()) as any;
  assert.deepEqual(del.deleted, [a.id]);
  assert.equal((await fetch(`${base}/me`, { headers: { authorization: `Bearer ${a.token}` } })).status, 401, '消したアカウントは、入れない');
  assert.equal((await fetch(`${base}/me`, { headers: { authorization: `Bearer ${b.token}` } })).status, 200, '指定しなかったものは、残る');
  app.close();
});

test('運営用: アカウントの無効化・有効化（POST /admin/player/<ID>/disable|enable）。無効なトークンは401（account_disabled）・接続は4004で切れる・一括無効化', async () => {
  const TOKEN = 'test-admin-token-0123456789';
  const app = createApp({ tickMs: 50, adminToken: TOKEN });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string; id: string }>;
  const a = await reg('止める人'), b = await reg('空っぽ');
  const adm = { 'x-admin-token': TOKEN };
  const me = (t: string) => fetch(`${base}/me`, { headers: { authorization: `Bearer ${t}` } });
  assert.equal((await fetch(`${base}/admin/player/${a.id.slice(0, 8)}/disable`, { method: 'POST' })).status, 401, '合言葉なしは断る');
  const ws = new WebSocket(`ws://${base.slice(7)}/ws?token=${a.token}`);
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  await new Promise<void>((r) => ws.on('open', () => r()));
  const off = await fetch(`${base}/admin/player/${a.id.slice(0, 8)}/disable`, { method: 'POST', headers: adm });
  assert.equal(off.status, 200); assert.equal(((await off.json()) as any).disabled, true);
  assert.equal(await closed, 4004, '接続は4004で切れる');
  const r401 = await me(a.token);
  assert.equal(r401.status, 401); assert.equal(((await r401.json()) as any).error, 'account_disabled', '理由が分かる');
  assert.equal((await fetch(`${base}/players/${a.id}/profile`, { headers: { authorization: `Bearer ${b.token}` } })).status, 404, '他の人からは、見えない');
  assert.ok(!((await (await fetch(`${base}/players`, { headers: { authorization: `Bearer ${b.token}` } })).json()) as any[]).some((x) => x.id === a.id), '一覧から外れる');
  const look = (await (await fetch(`${base}/admin/player/${a.id.slice(0, 8)}`, { headers: adm })).json()) as any;
  assert.ok(typeof look.player.disabledAt === 'number', '調べる窓口に、無効化の時刻が出る');
  const on = await fetch(`${base}/admin/player/${a.id.slice(0, 8)}/enable`, { method: 'POST', headers: adm });
  assert.equal(((await on.json()) as any).disabled, false);
  assert.equal((await me(a.token)).status, 200, '戻せる');
  // 一括無効化（空のものだけ）
  const bulk = (await (await fetch(`${base}/admin/empty-players/disable`, { method: 'POST', headers: adm, body: JSON.stringify({ ids: [b.id] }) })).json()) as any;
  assert.deepEqual(bulk.disabled, [b.id]);
  assert.equal((await me(b.token)).status, 401);
  const list = (await (await fetch(`${base}/admin/empty-players?minAgeDays=0`, { headers: adm })).json()) as any;
  assert.equal(list.candidates.find((c: any) => c.id === b.id).disabled, true, '一覧には、無効化済みの印つきで残る');
  assert.equal((await fetch(`${base}/admin/empty-players/disable`, { method: 'POST', headers: adm, body: '{}' })).status, 400);
  app.close();
});
