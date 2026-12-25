import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { VideoStore, videoKey, driveDownloadUrl } from '../src/videos.ts';
import type { ReplayMeta } from '../src/replays.ts';

const FID = (n: number) => `1AbCdEfGhIjKlMnOpQrStUvWxYz_${String(n).padStart(4, '0')}`;     // ドライブのファイルIDに見えるもの
const meta = (id: string, matchId: string, sha: string, at: number): ReplayMeta => ({ id, matchId, playerId: 'p', gameNo: 1, sha256: sha.padEnd(64, '0'), size: 10, createdAt: at });

test('VideoStore: 順番に渡し、貸している間は他に渡さず、失敗は3回であきらめ、同じ中身は1つにまとめる', () => {
  let t = 1000; const s = new VideoStore(undefined, () => t);
  const a = meta('r1', 'm1', 'aa', 1), a2 = meta('r2', 'm1', 'aa', 2) /* 相手が上げた同じ中身 */, b = meta('r3', 'm2', 'bb', 3);
  const all = [b, a2, a];
  const n1 = s.next(all)!; assert.equal(n1.meta.id, 'r1');                 // 古い順。同じ中身は1つだけ
  assert.equal(s.next(all)!.meta.id, 'r3');                                 // r1 は貸し出し中 → 次へ
  assert.equal(s.next(all), undefined);                                     // どちらも貸し出し中
  t += 31 * 60_000;                                                         // 貸し出しの期限が切れる
  assert.equal(s.next(all)!.meta.id, 'r1');
  s.fail(videoKey(a)); s.fail(videoKey(a)); assert.equal(s.fail(videoKey(a)), 3);
  t += 31 * 60_000;
  assert.equal(s.next([a, a2])?.meta.id, undefined);                        // 3回失敗 → あきらめる
  assert.equal(s.has(a), false);
  s.register(videoKey(b), FID(1), 100);
  assert.equal(s.has(b), true); assert.equal(s.size(videoKey(b)), 100); assert.equal(s.fileId(videoKey(b)), FID(1));
  assert.equal(s.next([b]), undefined);                                     // できたものは、もう渡さない
});

test('VideoStore: 変なファイルID・名前は断る。数と期限で古いものから外れ、持ち主のいない動画も外れ、外したファイルは「消す対象」に回る', () => {
  let t = 1000; const s = new VideoStore(undefined, () => t, { maxCount: 2, retentionMs: 10_000 });
  assert.throws(() => s.register('k1', 'x', 1), { code: 'bad_request' });                    // ファイルIDが短い
  assert.throws(() => s.register('k1', '../../etc/passwd/xxxxxxxxxx', 1), { code: 'bad_request' });
  assert.throws(() => s.register('../x', FID(1), 1), { code: 'bad_request' });               // 名前が危ない
  s.register('k1', FID(1), 100); t += 10; s.register('k2', FID(2), 100); t += 10; s.register('k3', FID(3), 100);
  assert.equal(s.prune(undefined), 1);                                                        // 3本 > 上限2 → 最も古い k1 が外れる
  assert.equal(s.fileId('k1'), undefined); assert.ok(s.fileId('k2')); assert.ok(s.fileId('k3'));
  assert.equal(s.prune(new Set(['k3'])), 1); assert.equal(s.fileId('k2'), undefined);        // 持ち主のいない動画
  t += 20_000; assert.equal(s.prune(undefined), 1); assert.equal(s.count(), 0);              // 期限切れ
  assert.deepEqual(s.takeDeletes().sort(), [FID(1), FID(2), FID(3)]);                        // ドライブから消す対象
  assert.deepEqual(s.takeDeletes(), []);                                                      // 渡したら、空
  s.register('k9', FID(9), 5); s.register('k9', FID(10), 5);                                  // 作り直し → 古いファイルは消す対象
  assert.deepEqual(s.takeDeletes(), [FID(9)]);
});

test('VideoStore(ディスク): 台帳は再起動しても残り、あきらめた印・消す対象も引き継ぐ。壊れた台帳でも起動できる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'efzvid-'));
  try {
    const s1 = new VideoStore(dir); s1.register('keep_1', FID(1), 64); s1.fail('bad_1'); s1.fail('bad_1'); s1.fail('bad_1');
    s1.register('gone_1', FID(2), 8); s1.prune(new Set(['keep_1']));                           // gone_1 を外す → 消す対象に
    const s2 = new VideoStore(dir);
    assert.equal(s2.size('keep_1'), 64); assert.equal(s2.fileId('keep_1'), FID(1));
    assert.equal(s2.fileId('gone_1'), undefined);
    const bad = meta('r9', 'bad', '1', 1);                                                      // key は bad_<sha16> なので、印の bad_1 とは別物 → 渡される
    assert.ok(s2.next([bad]));
    assert.deepEqual(s2.takeDeletes(), [FID(2)]);
    assert.deepEqual(new VideoStore(dir).takeDeletes(), []);                                    // 渡した分は、ファイルからも消えている
    writeFileSync(join(dir, 'index.json'), '{ これは壊れている');
    assert.equal(new VideoStore(dir).count(), 0);                                               // 壊れていても、空で始まる
    assert.ok(readFileSync(join(dir, 'index.json'), 'utf8').length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('REST: 録画役の道（合言葉・次の1本・リプレイ取得・台帳への登録）と、一覧の印・動画のダウンロード', async () => {
  const app = createApp({ tickMs: 50, recorderToken: 'recorder-token-0123456789' });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const R = { 'x-recorder-token': 'recorder-token-0123456789' };
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ id: string; token: string }>;
    const [a, b, c] = [await reg('A'), await reg('B'), await reg('C')];
    const pa = app.svc.authenticate(a.token)!, pb = app.svc.authenticate(b.token)!;
    app.svc.joinQueue(pa, undefined, undefined, 'ranked', true); app.svc.joinQueue(pb, undefined, undefined, 'ranked', true); app.svc.tick();
    const [matchId] = [...app.svc.matches.keys()];
    const rep = Buffer.from('EFZ-REPLAY-VIDEO-TEST-' + 'x'.repeat(500));
    const up = (tok: string) => fetch(`${base}/matches/${matchId}/replays?game_no=1`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: rep });
    const ra = await (await up(a.token)).json() as any; await up(b.token);          // 同じ中身を、両方が上げる

    // 合言葉
    assert.equal((await fetch(`${base}/recorder/next`)).status, 401);
    assert.equal((await fetch(`${base}/recorder/next`, { headers: { 'x-recorder-token': 'wrong-wrong-wrong-wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/recorder/next`, { headers: { authorization: `Bearer ${a.token}` } })).status, 401);   // 普通のユーザーは入れない

    // 録画待ちの一覧: 合言葉が要る。同じ中身は1本にまとまり、貸し出しはしない（一覧を見ても、順番は変わらない）
    assert.equal((await fetch(`${base}/recorder/pending`)).status, 401);
    assert.equal((await fetch(`${base}/recorder/pending`, { headers: { authorization: `Bearer ${a.token}` } })).status, 401);
    const p0 = await (await fetch(`${base}/recorder/pending`, { headers: R })).json() as any;
    assert.equal(p0.count, 1); assert.equal(p0.done, 0); assert.equal(p0.items[0].leased, false); assert.equal(p0.items[0].matchId, matchId);
    assert.equal(p0.items[0].info.mode, 'ranked'); assert.equal(typeof p0.items[0].info.host, 'string');
    assert.equal((await (await fetch(`${base}/recorder/pending`, { headers: R })).json() as any).items[0].leased, false);

    // 次の1本は1つだけ（同じ中身は、まとめる）
    const n1 = await (await fetch(`${base}/recorder/next`, { headers: R })).json() as any;
    assert.ok(n1.key && n1.replayId); assert.equal(n1.matchId, matchId);
    // 動画に焼き込む情報: 名前・モード・日時・本数（相手の名前や日時は、ここから録画役に渡る）
    assert.equal(n1.info.host.length > 0, true); assert.equal(n1.info.guest.length > 0, true); assert.deepEqual([n1.info.host, n1.info.guest].sort(), ['A', 'B']);
    assert.equal(n1.info.mode, 'ranked'); assert.equal(n1.info.gameNo, 1); assert.equal(typeof n1.info.at, 'number'); assert.ok(n1.info.at > 0);
    assert.deepEqual(await (await fetch(`${base}/recorder/next`, { headers: R })).json(), { none: true });   // 貸し出し中
    const p1 = await (await fetch(`${base}/recorder/pending`, { headers: R })).json() as any;
    assert.equal(p1.count, 1); assert.equal(p1.items[0].leased, true);                                       // 一覧には残り、貸し出し中の印が付く
    const got = Buffer.from(await (await fetch(`${base}/recorder/replays/${n1.replayId}`, { headers: R })).arrayBuffer());
    assert.deepEqual(got, rep);

    // 失敗 → 次に、やり直せる（貸し出しが解ける）
    assert.equal((await fetch(`${base}/recorder/videos/${n1.key}/failed`, { method: 'POST', headers: R })).status, 200);
    const n2 = await (await fetch(`${base}/recorder/next`, { headers: R })).json() as any; assert.equal(n2.key, n1.key);

    // 台帳に載せる: ファイルIDが変・知らない名前は断る
    const put = (key: string, body: unknown) => fetch(`${base}/recorder/videos/${key}`, { method: 'PUT', headers: { ...R, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await put(n1.key, { fileId: 'x', size: 5 })).status, 400);
    assert.equal((await put('nope_0000', { fileId: FID(1), size: 5 })).status, 404);
    assert.equal((await fetch(`${base}/replays/${ra.id}/video`, { headers: { authorization: `Bearer ${c.token}` } })).status, 404);   // まだ無い
    assert.equal((await put(n1.key, { fileId: FID(1), size: 2000 })).status, 200);
    const p2 = await (await fetch(`${base}/recorder/pending`, { headers: R })).json() as any;
    assert.equal(p2.count, 0); assert.equal(p2.done, 1);                                                      // 動画になったので、一覧から消える

    // 一覧に印が付き、誰でも（認証すれば）ダウンロードできる。録画待ちは、もう出ない
    const list = await (await fetch(`${base}/matches/${matchId}/replays`, { headers: { authorization: `Bearer ${c.token}` } })).json() as any[];
    assert.equal(list.length, 2); assert.ok(list.every((x) => x.video === true));           // 両方の人の分に、同じ動画の印
    const mine = await (await fetch(`${base}/me/replays`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any[];
    assert.equal(mine[0]?.games?.[0]?.video ?? true, true);
    const dl = await fetch(`${base}/replays/${ra.id}/video`, { headers: { authorization: `Bearer ${c.token}` } });
    assert.equal(dl.status, 200);
    const info = await dl.json() as any;                                                    // 本体は渡さず、ドライブのダウンロード用アドレスを渡す
    assert.equal(info.url, driveDownloadUrl(FID(1))); assert.ok(info.url.startsWith('https://drive.usercontent.google.com/download?id=')); assert.equal(info.size, 2000);
    assert.ok(/\.mp4$/.test(info.name));
    assert.equal((await fetch(`${base}/replays/${ra.id}/video`)).status, 401);
    assert.equal((await fetch(`${base}/replays/nope/video`, { headers: { authorization: `Bearer ${c.token}` } })).status, 404);
    assert.deepEqual(await (await fetch(`${base}/recorder/next`, { headers: R })).json(), { none: true });

    // ドライブから消してほしいもの（今は無い）。合言葉が要る
    assert.equal((await fetch(`${base}/recorder/deletes`, { method: 'POST' })).status, 401);
    assert.deepEqual(await (await fetch(`${base}/recorder/deletes`, { method: 'POST', headers: R })).json(), { fileIds: [] });
  } finally { app.close(); }
});

test('REST: 終わった試合の一覧（/me/replays・/replays）に、本ごとの「動画あり」の印が付く（自分の分でも、相手の分でも）', async () => {
  const app = createApp({ tickMs: 50, recorderToken: 'recorder-token-0123456789' });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const R = { 'x-recorder-token': 'recorder-token-0123456789', 'content-type': 'application/json' };
  try {
    const reg = async (name: string) => (await fetch(`${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
    const [a, b] = [await reg('Akane'), await reg('Misuzu')];
    const pa = app.svc.authenticate(a.token)!, pb = app.svc.authenticate(b.token)!;
    app.svc.joinQueue(pa, undefined, undefined, 'free', true); app.svc.joinQueue(pb, undefined, undefined, 'free', true); app.svc.tick();
    const matchId = [...app.svc.matches.keys()][0]; const m = app.svc.getMatch(matchId);
    const host = m.hostId === pa.id ? pa : pb, guest = host === pa ? pb : pa;
    app.svc.accept(pa, matchId); app.svc.accept(pb, matchId); app.svc.connected(pa, matchId);
    for (const no of [1, 2]) { app.svc.reportGame(host, matchId, { gameNo: no, winner: 'host', hostChar: 'Akane', guestChar: 'Mio' }); app.svc.reportGame(guest, matchId, { gameNo: no, winner: 'host', hostChar: 'Akane', guestChar: 'Mio' }); }
    const up = (tok: string, no: number, body: string) => fetch(`${base}/matches/${matchId}/replays?game_no=${no}`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body });
    await up(a.token, 1, 'game-one'); await up(b.token, 1, 'game-one'); await up(b.token, 2, 'game-two');     // 1本目は両方、2本目は Misuzu だけ
    const games = async (path: string, tok: string) => {
      const j = await (await fetch(base + path, { headers: { authorization: `Bearer ${tok}` } })).json() as any;
      return (Array.isArray(j) ? j : j.items)[0].games as { gameNo: number; replayId: string; video: boolean }[];
    };
    assert.deepEqual((await games('/me/replays', a.token)).map((g) => g.video), [false, false]);                // まだ、どちらも動画なし
    const total = async (path: string, tok: string) => ((await (await fetch(base + path, { headers: { authorization: `Bearer ${tok}` } })).json()) as any).total as number;
    assert.equal(await total('/replays?video=1', a.token), 0);                                                  // 動画で絞ると、まだ0件
    assert.equal(await total('/replays', a.token), 1);                                                          // 絞らなければ、1件
    const n1 = await (await fetch(`${base}/recorder/next`, { headers: R })).json() as any;                      // 古い順 = 1本目（同じ中身は1つ）
    await fetch(`${base}/recorder/videos/${n1.key}`, { method: 'PUT', headers: R, body: JSON.stringify({ fileId: FID(5), size: 777 }) });
    assert.deepEqual((await games('/me/replays', a.token)).map((g) => g.video), [true, false]);                 // Akane（1本目は自分の分）
    assert.deepEqual((await games('/me/replays', b.token)).map((g) => g.video), [true, false]);                 // Misuzu（同じ中身なので、同じ動画）
    assert.deepEqual((await games('/replays?mine=1', a.token)).map((g) => g.video), [true, false]);            // 検索の一覧にも
    assert.equal(await total('/replays?video=1', a.token), 1);                                                  // 動画で絞ると、1件（1本でも動画があれば入る）
    assert.deepEqual((await games('/replays?video=1&mine=1', b.token)).map((g) => g.video), [true, false]);   // ほかの条件と、組み合わせられる
    assert.equal(await total('/replays?video=1&mode=ranked', a.token), 0);                                      // モードが合わなければ、出ない（フリーの対戦）
    assert.equal(await total('/replays?video=0', a.token), 1);                                                  // video=1 以外は、絞らない
    const g1 = (await games('/me/replays', a.token))[0];
    const info = await (await fetch(`${base}/replays/${g1.replayId}/video`, { headers: { authorization: `Bearer ${a.token}` } })).json() as any;
    assert.equal(info.url, driveDownloadUrl(FID(5)));
    const g2 = (await games('/me/replays', a.token))[1];
    assert.equal((await fetch(`${base}/replays/${g2.replayId}/video`, { headers: { authorization: `Bearer ${a.token}` } })).status, 404);   // 2本目は、まだ
  } finally { app.close(); }
});

test('REST: 録画役の合言葉を決めていなければ、録画役の道は、ないものとして扱う（404）', async () => {
  const app = createApp({ tickMs: 50, recorderToken: '' });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `http://127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  try { assert.equal((await fetch(`${base}/recorder/next`, { headers: { 'x-recorder-token': 'anything-anything-12' } })).status, 404); }
  finally { app.close(); }
});
