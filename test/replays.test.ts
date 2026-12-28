import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { ReplayStore, MAX_REPLAY_BYTES } from '../src/replays.ts';
import { Persister, pgliteDb } from '../src/db.ts';
import { RankService, type Message } from '../src/service.ts';

const bytes = (n: number, v = 7) => Buffer.alloc(n, v);

test('ReplayStore: 同じ中身は1つだけ。空・大きすぎ・数の上限は拒否', () => {
  const s = new ReplayStore();
  const a = s.add('m1', 'p1', 1, bytes(100));
  assert.equal(a.duplicate, false);
  assert.equal(s.add('m1', 'p1', 1, bytes(100)).meta.id, a.meta.id);   // 同じ中身 → 同じ id
  assert.equal(s.add('m1', 'p1', 1, bytes(100)).duplicate, true);
  assert.notEqual(s.add('m1', 'p2', 1, bytes(100)).meta.id, a.meta.id); // 別の人が上げた同じ中身は別扱い
  assert.throws(() => s.add('m1', 'p1', 1, Buffer.alloc(0)), { code: 'empty' });
  assert.throws(() => s.add('m1', 'p1', 1, bytes(MAX_REPLAY_BYTES + 1)), { code: 'too_large' });
  for (let i = 0; i < 7; i++) s.add('m2', 'p1', i, bytes(10, i));       // 上限は8つ
  s.add('m2', 'p1', 7, bytes(10, 99));
  assert.throws(() => s.add('m2', 'p1', 8, bytes(10, 100)), { code: 'rate_limited' });
});

test('REST: 参加者だけがリプレイを上げられ、認証すれば一覧・取得できる', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
    const [a, b, c] = [await reg('A'), await reg('B'), await reg('C')];
    const pa = app.svc.authenticate(a.token)!, pb = app.svc.authenticate(b.token)!;
    app.svc.joinQueue(pa, undefined, undefined, 'ranked', true); app.svc.joinQueue(pb, undefined, undefined, 'ranked', true); app.svc.tick();
    const [matchId] = [...app.svc.matches.keys()];
    const up = (tok: string | null, q: string, body: Buffer) => fetch(`${base}/matches/${matchId}/replays${q}`, {
      method: 'POST', headers: tok ? { authorization: `Bearer ${tok}` } : {}, body });
    const rep = Buffer.from('EFZ-REPLAY-TEST-' + 'x'.repeat(2000));

    assert.equal((await up(null, '', rep)).status, 401);                    // 認証なし
    assert.equal((await up(c.token, '', rep)).status, 403);                 // 参加者ではない
    const r1 = await up(a.token, '?game_no=1', rep);
    assert.equal(r1.status, 200);
    const j1 = await r1.json() as any;
    assert.equal(j1.size, rep.length); assert.equal(j1.duplicate, false);
    assert.equal(((await (await up(a.token, '?game_no=1', rep)).json()) as any).duplicate, true);
    assert.equal((await up(b.token, '?game_no=1', rep)).status, 200);       // 相手側が上げた同じ中身は別に保管
    assert.equal((await up(a.token, '', Buffer.alloc(0))).status, 400);
    assert.equal((await up(a.token, '', bytes(MAX_REPLAY_BYTES + 1))).status, 413);

    const list = await (await fetch(`${base}/matches/${matchId}/replays`, { headers: { authorization: `Bearer ${c.token}` } })).json() as any[];
    assert.equal(list.length, 2);                                           // 一覧は認証した人なら見られる
    assert.equal(list.find((x) => x.id === j1.id).gameNo, 1);
    assert.equal((await fetch(`${base}/matches/${matchId}/replays`)).status, 401);

    const dl = await fetch(`${base}/replays/${j1.id}`, { headers: { authorization: `Bearer ${c.token}` } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition') ?? '', /\.rep"$/);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), rep);             // 一字一句そのまま返る
    assert.equal((await fetch(`${base}/replays/nope`, { headers: { authorization: `Bearer ${c.token}` } })).status, 404);
  } finally { app.close(); }
});

test('DB: 再起動してもリプレイの一覧と本体が残る', async () => {
  const db = await pgliteDb();
  const persist = new Persister(db); await persist.migrate();
  const inbox = new Map<string, Message[]>();
  const svc = new RankService((id, m) => { (inbox.get(id) ?? inbox.set(id, []).get(id)!).push(m); }, () => 1_000_000, { persist });
  const a = svc.authenticate(svc.register('あかね').token)!, b = svc.authenticate(svc.register('みすず').token)!;
  svc.joinQueue(a); svc.joinQueue(b); svc.tick();
  const matchId = [...svc.matches.keys()][0];
  const store = new ReplayStore(persist, () => 1_000_000);
  const data = Buffer.from([0, 1, 2, 3, 255, 254, 0, 9]);   // バイナリ（0 や 255 を含む）
  const { meta } = store.add(matchId, a.id, 2, data);
  await persist.flush();

  const store2 = new ReplayStore(new Persister(db));        // 再起動
  store2.restore(await new Persister(db).loadReplayMetas());
  assert.equal(store2.list(matchId).length, 1);
  assert.equal(store2.list(matchId)[0].gameNo, 2);
  assert.deepEqual(await store2.data(meta.id), data);
});

test('REST: /me/replays は、自分の試合だけを、相手の名前・勝敗・本ごとのリプレイ付きで返す', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
    const [a, b, c] = [await reg('あかね'), await reg('みすず'), await reg('第三者')];
    const pa = app.svc.authenticate(a.token)!, pb = app.svc.authenticate(b.token)!;
    app.svc.joinQueue(pa, undefined, undefined, 'free', true); app.svc.joinQueue(pb, undefined, undefined, 'free', true); app.svc.tick();
    const matchId = [...app.svc.matches.keys()][0];
    const m = app.svc.getMatch(matchId);
    const host = m.hostId === pa.id ? pa : pb, guest = host === pa ? pb : pa;
    app.svc.accept(pa, matchId); app.svc.accept(pb, matchId); app.svc.connected(pa, matchId);
    for (const no of [1, 2]) { app.svc.reportGame(host, matchId, { gameNo: no, winner: 'host', hostChar: 'Akane', guestChar: 'Mio' }); app.svc.reportGame(guest, matchId, { gameNo: no, winner: 'host', hostChar: 'Akane', guestChar: 'Mio' }); }
    const get = async (tok: string) => (await fetch(`${base}/me/replays`, { headers: { authorization: `Bearer ${tok}` } }));
    assert.equal(((await (await get(a.token)).json()) as any[]).length, 0);        // リプレイが無い試合は出ない
    const up = (tok: string, no: number, body: string) => fetch(`${base}/matches/${matchId}/replays?game_no=${no}`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body });
    await up(a.token, 1, 'game-one'); await up(b.token, 1, 'game-one'); await up(b.token, 2, 'game-two');   // 2本目は、みすずしか上げていない
    const la = await (await get(a.token)).json() as any[];
    assert.equal(la.length, 1);
    assert.equal(la[0].opponent, 'みすず'); assert.equal(la[0].mode, 'free');
    assert.equal(la[0].games.length, 2);
    assert.ok(la[0].games.every((g: any) => g.replayId));                              // 自分が上げていない本も、相手の分で見られる
    assert.equal(la[0].games[0].hostChar, 'Akane');
    const lb = await (await get(b.token)).json() as any[];
    assert.equal(lb[0].opponent, 'あかね');
    assert.equal(((await (await get(c.token)).json()) as any[]).length, 0);           // 他人の試合は出ない
    assert.equal((await fetch(`${base}/me/replays`)).status, 401);
    const dl = await fetch(`${base}/replays/${la[0].games[1].replayId}`, { headers: { authorization: `Bearer ${a.token}` } });
    assert.equal(Buffer.from(await dl.arrayBuffer()).toString(), 'game-two');
  } finally { app.close(); }
});

test('REST: GET /replays は、全リプレイを検索できる（名前・キャラ・モード・日時・自分の試合・ページ送り）', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
    const people = { A: await reg('Akane'), B: await reg('Misuzu'), C: await reg('Third') };
    const P = (k: keyof typeof people) => app.svc.authenticate(people[k].token)!;
    let t = 1_000_000;
    const play = async (x: 'A' | 'B' | 'C', y: 'A' | 'B' | 'C', mode: 'ranked' | 'free', hostChar: string, guestChar: string, withReplay = true) => {
      const [p, q] = [P(x), P(y)];
      app.svc.joinQueue(p, undefined, undefined, mode, true); app.svc.joinQueue(q, undefined, undefined, mode, true); app.svc.tick();
      const m = [...app.svc.matches.values()].find((mm) => mm.state === 'found')!;
      const host = m.hostId === p.id ? p : q, guest = host === p ? q : p;
      app.svc.accept(p, m.id); app.svc.accept(q, m.id); app.svc.connected(p, m.id);
      for (const no of [1, 2]) for (const who of [host, guest]) app.svc.reportGame(who, m.id, { gameNo: no, winner: 'host', hostChar, guestChar });
      m.endedAt = (t += 1000);
      if (withReplay) for (const no of [1, 2]) await fetch(`${base}/matches/${m.id}/replays?game_no=${no}`, { method: 'POST', headers: { authorization: `Bearer ${(host === P('A') ? people.A : host === P('B') ? people.B : people.C).token}` }, body: `rep-${m.id}-${no}` });
      return m.id;
    };
    const m1 = await play('A', 'B', 'free', 'Akane', 'Mio');
    const m2 = await play('A', 'C', 'ranked', 'Misuzu', 'Rumi');
    const m3 = await play('B', 'C', 'free', 'Kano', 'Mai');
    await play('A', 'B', 'free', 'Sayuri', 'Ikumi', false);            // リプレイが無い試合は出ない
    const find = async (tok: string, qs = '') => (await (await fetch(`${base}/replays${qs}`, { headers: { authorization: `Bearer ${tok}` } })).json()) as any;

    const all = await find(people.C.token);                           // 第三者でも、全部見られる
    assert.equal(all.total, 3);
    for (const i of all.items) for (const k of ['hostTitle', 'guestTitle']) assert.ok(typeof i[k].title === 'string' && 'titleChar' in i[k] && 'titleYears' in i[k], '両者の、いまの称号が付く');
    assert.deepEqual(all.items.map((i: any) => i.matchId), [m3, m2, m1]);   // 新しい順
    assert.ok(all.items.every((i: any) => i.games.every((g: any) => g.replayId)));
    assert.equal((await find(people.C.token, '?player=aka')).total, 2);      // 名前は部分一致・大文字小文字を問わない
    assert.equal((await find(people.C.token, '?player=MISUZU')).total, 2);
    assert.equal((await find(people.C.token, '?char=rumi')).total, 1);       // キャラは、どちらの側でもよい
    assert.equal((await find(people.C.token, '?char=mio')).total, 1);
    assert.equal((await find(people.C.token, '?mode=ranked')).total, 1);
    assert.equal((await find(people.C.token, '?mode=bogus')).total, 3);      // 知らないモードは、絞り込まない
    assert.equal((await find(people.A.token, '?mine=1')).total, 2);
    assert.equal((await find(people.C.token, '?player=akane&char=mio&mode=free')).total, 1);   // 条件は、すべて満たすもの
    assert.equal((await find(people.C.token, `?from=${1_001_500}`)).total, 2);                // 日時の範囲
    assert.equal((await find(people.C.token, `?from=${1_001_500}&to=${1_002_500}`)).total, 1);
    const p1 = await find(people.C.token, '?limit=2&offset=0'), p2 = await find(people.C.token, '?limit=2&offset=2');
    assert.deepEqual([p1.items.length, p2.items.length, p1.total, p2.total], [2, 1, 3, 3]);   // ページ送り
    assert.equal((await find(people.C.token, '?limit=100000&offset=-5')).items.length, 3);    // 範囲外の値は丸める
    assert.equal((await fetch(`${base}/replays`)).status, 401);

    const one = all.items[2];                                         // m1
    assert.equal(one.host === 'Akane' || one.host === 'Misuzu', true);
    assert.equal(one.role, null);                                     // 第三者の role は無い
    const dl = await fetch(`${base}/replays/${one.games[0].replayId}`, { headers: { authorization: `Bearer ${people.C.token}` } });
    assert.equal(dl.status, 200);
  } finally { app.close(); }
});

test('ReplayStore: 合計の上限を超えたら、新しいものを断らずに、古いものから消す（DBからも消える）', async () => {
  let t = 1000;
  const s = new ReplayStore(undefined, () => t, { maxTotalBytes: 300 });
  const a = s.add('m1', 'p1', 1, bytes(100, 1)).meta; t += 10;
  const b = s.add('m1', 'p1', 2, bytes(100, 2)).meta; t += 10;
  const c = s.add('m2', 'p1', 1, bytes(100, 3)).meta; t += 10;
  assert.equal(s.totalBytes(), 300);
  const d = s.add('m3', 'p1', 1, bytes(100, 4)).meta;                    // 上限を超える → いちばん古い a が消える
  assert.equal(s.meta.has(a.id), false);
  assert.ok(s.meta.has(b.id) && s.meta.has(c.id) && s.meta.has(d.id));
  assert.equal(s.totalBytes(), 300);
  assert.equal(await s.data(a.id), undefined);
});

test('ReplayStore: 保管期限を過ぎたものは、prune で消える。期限なし(0)なら消えない', () => {
  let t = 0;
  const day = 86_400_000;
  const s = new ReplayStore(undefined, () => t, { maxTotalBytes: 0, retentionMs: 30 * day });
  const old = s.add('m1', 'p1', 1, bytes(10, 1)).meta;
  t = 20 * day; const mid = s.add('m2', 'p1', 1, bytes(10, 2)).meta;
  t = 40 * day;
  assert.equal(s.prune(), 1);
  assert.equal(s.meta.has(old.id), false);
  assert.ok(s.meta.has(mid.id));
  const keep = new ReplayStore(undefined, () => t, { maxTotalBytes: 0, retentionMs: 0 });
  keep.add('m1', 'p1', 1, bytes(10, 1)); t = 1000 * day;
  assert.equal(keep.prune(), 0);
});

test('DB: 上限を超えて消したリプレイは、DBからも消える。試合の記録(勝敗)は残る', async () => {
  const db = await pgliteDb();
  const persist = new Persister(db); await persist.migrate();
  const inbox = new Map<string, Message[]>();
  const svc = new RankService((id, m) => { (inbox.get(id) ?? inbox.set(id, []).get(id)!).push(m); }, () => 1_000_000, { persist });
  const a = svc.authenticate(svc.register('あかね').token)!, b = svc.authenticate(svc.register('みすず').token)!;
  svc.joinQueue(a); svc.joinQueue(b); svc.tick();
  const matchId = [...svc.matches.keys()][0];
  let t = 1_000_000;
  const store = new ReplayStore(persist, () => t, { maxTotalBytes: 150 });
  const first = store.add(matchId, a.id, 1, bytes(100, 1)).meta; t += 10;
  store.add(matchId, b.id, 1, bytes(100, 2));                    // 合計 200 > 150 → 古い first が消える
  await persist.flush();
  assert.equal(store.meta.has(first.id), false);
  const rows = await db.query('SELECT count(*)::int AS c FROM replays');
  assert.equal(rows.rows[0].c, 1);
  const m = await db.query('SELECT count(*)::int AS c FROM matches WHERE id=$1', [matchId]);
  assert.equal(m.rows[0].c, 1);                                   // 試合の記録は残る
  await db.close();
});

test('REST: リプレイは、両者が送信を許可した試合だけ預かる（片方でも許可していなければ、保存せずに捨てる）', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
    const cases: Array<[string, boolean, boolean, boolean]> = [['両方許可', true, true, true], ['片方だけ', true, false, false], ['もう片方だけ', false, true, false], ['どちらも許可なし', false, false, false]];
    for (const [i, [label, ca, cb, stored]] of cases.entries()) {
      const a = await reg(`あ${i}`), b = await reg(`い${i}`);
      const pa = app.svc.authenticate(a.token)!, pb = app.svc.authenticate(b.token)!;
      app.svc.joinQueue(pa, undefined, undefined, 'free', ca); app.svc.joinQueue(pb, undefined, undefined, 'free', cb); app.svc.tick();
      const matchId = [...app.svc.matches.values()].find((m) => m.hostId === pa.id || m.guestId === pa.id)!.id;
      assert.equal(app.svc.replayBoth(matchId), stored, label);
      for (const tok of [a.token, b.token]) {
        const r = await fetch(`${base}/matches/${matchId}/replays?game_no=1`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: Buffer.from('REP-' + label) });
        const j = await r.json() as any;
        assert.equal(r.status, 200, label);
        if (stored) assert.ok(j.id, label); else assert.equal(j.skipped, 'both_consent_required', label);
      }
      const list = await (await fetch(`${base}/matches/${matchId}/replays`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any[];
      assert.equal(list.length, stored ? 2 : 0, label);                        // 許可した試合は、2人の分が載る／許可なしなら、1つも無い（中身は同じ）
    }
    // 許可の申告は、探すたびに更新される（前回オンでも、今回オフなら、預からない）
    const c = await reg('う'), d = await reg('え');
    const pc = app.svc.authenticate(c.token)!, pd = app.svc.authenticate(d.token)!;
    app.svc.joinQueue(pc, undefined, undefined, 'free', true); app.svc.leaveQueue(pc.id);
    app.svc.joinQueue(pc, undefined, undefined, 'free', false); app.svc.joinQueue(pd, undefined, undefined, 'free', true); app.svc.tick();
    const m2 = [...app.svc.matches.values()].find((m) => m.hostId === pc.id || m.guestId === pc.id)!;
    assert.equal(app.svc.replayBoth(m2.id), false);
  } finally { app.close?.(); app.http.close(); }
});
