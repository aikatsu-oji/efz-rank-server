import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Persister, pgliteDb } from '../src/db.ts';
import { RankService, type Message } from '../src/service.ts';

async function boot(db: Awaited<ReturnType<typeof pgliteDb>>, clock: { t: number }) {
  const persist = new Persister(db);
  await persist.migrate();
  const inbox = new Map<string, Message[]>();
  const svc = new RankService((id, m) => { (inbox.get(id) ?? inbox.set(id, []).get(id)!).push(m); }, () => clock.t, { persist });
  svc.restore(await persist.load());
  return { persist, svc, inbox };
}

function playMatch(svc: RankService, inbox: Map<string, Message[]>, a: any, b: any, winner: 'host' | 'guest') {
  svc.joinQueue(a); svc.joinQueue(b); svc.tick();
  const id = inbox.get(a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  svc.accept(a, id); svc.accept(b, id); svc.connected(a, id);
  const m = svc.getMatch(id);
  const host = m.hostId === a.id ? a : b, guest = host === a ? b : a;
  for (const no of [1, 2]) { svc.reportGame(host, id, { gameNo: no, winner }); svc.reportGame(guest, id, { gameNo: no, winner }); }
  return { m, host, guest };
}

test('DB: 再起動してもプレイヤー・レート・試合・履歴・トークンが残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  let s = await boot(db, clock);
  const ra = s.svc.register('あかね'); const rb = s.svc.register('みすず');
  const a = s.svc.authenticate(ra.token)!, b = s.svc.authenticate(rb.token)!;
  const { m, host, guest } = playMatch(s.svc, s.inbox, a, b, 'host');
  assert.equal(m.state, 'done');
  await s.persist.flush();

  // 同じDBで別インスタンスを起動（=再起動）
  const s2 = await boot(db, clock);
  const a2 = s2.svc.authenticate(ra.token)!;   // 同じトークンで認証できる
  assert.equal(a2.name, 'あかね');
  const h2 = s2.svc.players.get(host.id)!, g2 = s2.svc.players.get(guest.id)!;
  assert.equal(h2.glicko.mu, host.glicko.mu);
  assert.equal(g2.glicko.rd, guest.glicko.rd);
  assert.equal(h2.games, 2);
  assert.deepEqual(h2.recentOpponents, [guest.id]);
  const m2 = s2.svc.getMatch(m.id);
  assert.equal(m2.state, 'done');
  assert.equal(m2.winnerId, host.id);
  assert.deepEqual(m2.games.map((g) => g.winner), ['host', 'host']);
  assert.equal(s2.svc.history.length, 4);
  assert.equal(s2.svc.matchesOf(host.id).length, 1);
  assert.equal((await db.query('SELECT count(*)::int AS c FROM reports')).rows[0].c, 4);
  await db.close();
});

test('DB: 認定戦後の段位・ペナルティ/BANが復元される', async () => {
  const db = await pgliteDb();
  const clock = { t: 5_000_000 };
  const s = await boot(db, clock);
  const a = s.svc.authenticate(s.svc.register('A').token)!, b = s.svc.authenticate(s.svc.register('B').token)!;
  for (let i = 0; i < 5; i++) {
    a.glicko.mu = b.glicko.mu = 1500; a.recentOpponents = []; b.recentOpponents = [];
    playMatch(s.svc, s.inbox, a, b, 'host');
    clock.t += 60_000;
  }
  assert.ok(a.rank && b.rank);
  for (let i = 0; i < 3; i++) {
    a.glicko.mu = b.glicko.mu = 1500; a.recentOpponents = []; b.recentOpponents = [];
    s.svc.joinQueue(a); s.svc.joinQueue(b); s.svc.tick();
    const id = s.inbox.get(a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
    s.svc.accept(a, id); s.svc.accept(b, id); s.svc.connected(a, id);
    s.svc.disconnected(a.id);                      // 途中切断は、いまはペナルティなし（保留中）
    s.svc.addPenalty(a.id, 'disconnect');          // 永続化の確認のため、ペナルティは、直接つける
    clock.t += 1000;
  }
  assert.ok(a.bannedUntil > 0);
  await s.persist.flush();

  const s2 = await boot(db, clock);
  const a2 = s2.svc.players.get(a.id)!;
  assert.deepEqual(a2.rank, a.rank);
  assert.equal(a2.bannedUntil, a.bannedUntil);
  assert.equal(s2.svc.penalties.filter((p) => p.playerId === a.id && p.kind === 'disconnect').length, 3);
  assert.throws(() => s2.svc.joinQueue(a2), /ペナルティ/);
  assert.equal(s2.svc.leaderboard().length, 2);
  await db.close();
});

test('DB: 途中だった試合は再起動で中止扱いになる', async () => {
  const db = await pgliteDb();
  const clock = { t: 9_000_000 };
  const s = await boot(db, clock);
  const a = s.svc.authenticate(s.svc.register('A').token)!, b = s.svc.authenticate(s.svc.register('B').token)!;
  s.svc.joinQueue(a); s.svc.joinQueue(b); s.svc.tick();
  const id = s.inbox.get(a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.accept(a, id); s.svc.accept(b, id);
  await s.persist.flush();
  const s2 = await boot(db, clock);
  assert.equal(s2.svc.getMatch(id).state, 'aborted');
  assert.equal((await db.query(`SELECT state FROM matches WHERE id=$1`, [id])).rows[0].state, 'aborted');
  await db.close();
});

test('DB: 書き込み失敗は握りつぶさずflushで分かる', async () => {
  const db = await pgliteDb();
  const p = new Persister(db);
  p.onError = () => {};
  await p.migrate();
  p.save({ penalties: [{ playerId: 'nobody', kind: 'decline', createdAt: 1 }] }); // FK違反
  await assert.rejects(p.flush());
  await db.close();
});

test('DB: フリーマッチの試合モードとフリー戦績が再起動後も残り、ランクの値は変わらない', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  const s = await boot(db, clock);
  const ra = s.svc.register('あかね'); const rb = s.svc.register('みすず');
  const a = s.svc.authenticate(ra.token)!, b = s.svc.authenticate(rb.token)!;
  s.svc.joinQueue(a, undefined, undefined, 'free'); s.svc.joinQueue(b, undefined, undefined, 'free'); s.svc.tick();
  const id = s.inbox.get(a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.accept(a, id); s.svc.accept(b, id); s.svc.connected(a, id);
  const m = s.svc.getMatch(id);
  const host = m.hostId === a.id ? a : b, guest = host === a ? b : a;
  for (const no of [1, 2]) { s.svc.reportGame(host, id, { gameNo: no, winner: 'host' }); s.svc.reportGame(guest, id, { gameNo: no, winner: 'host' }); }
  assert.equal(m.state, 'done');
  await s.persist.flush();

  const s2 = await boot(db, clock);
  const m2 = s2.svc.getMatch(id);
  assert.equal(m2.mode, 'free');
  assert.equal(m2.state, 'done');
  const h2 = s2.svc.players.get(host.id)!, g2 = s2.svc.players.get(guest.id)!;
  assert.deepEqual([h2.freeGames, h2.freeWins, g2.freeGames, g2.freeWins], [2, 2, 2, 0]);
  assert.equal(h2.games, 0);
  assert.equal(h2.glicko.mu, 1500);
  assert.equal(s2.svc.history.length, 0);
});

test('DB: 名前を変えたあと再起動しても、新しい名前が残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  const s = await boot(db, clock);
  const r = s.svc.register('Before');
  const p = s.svc.authenticate(r.token)!;
  s.svc.rename(p, 'After');
  await s.persist.flush();
  const s2 = await boot(db, clock);
  assert.equal(s2.svc.authenticate(r.token)!.name, 'After');
});

test('DB: 試合の終了理由（辞退・期限切れ・やめた）と、辞退のあとの状態が、再起動後も残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  let s = await boot(db, clock);
  const ra = s.svc.register('A'); const rb = s.svc.register('B');
  const a = s.svc.authenticate(ra.token)!, b = s.svc.authenticate(rb.token)!;
  s.svc.joinQueue(a); s.svc.joinQueue(b); s.svc.tick();
  const id = s.inbox.get(a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.decline(b, id);
  const role = s.svc.getMatch(id).hostId === b.id ? 'host' : 'guest';
  await s.persist.flush();
  const s2 = await boot(db, clock);
  const m2 = s2.svc.getMatch(id);
  assert.equal(m2.state, 'aborted');
  assert.equal(m2.endReason, `declined:${role}`);
  assert.ok(Number.isFinite(m2.foundAt));
});

test('DB(称号): カタログの種が入り、持ち物・選択が再起動後も残る。古い ratings の列からも移る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  let s = await boot(db, clock);
  const cat = await s.persist.loadCatalog();
  assert.ok(cat.rows.length >= 20 && cat.chars.length === 22 && cat.has('dan1') && cat.param('years_warrior') === 'years');
  const r = s.svc.register('あかね');
  const a = s.svc.authenticate(r.token)!;
  assert.ok(a.titles.includes('beginner'));
  s.svc.setTitle(a, 'veteran_char', 'Akane');
  s.svc.setTitle(a, 'years_warrior', null, 7);
  await s.persist.flush();
  s = await boot(db, clock);                                                // 再起動
  const a2 = s.svc.authenticate(r.token)!;
  assert.deepEqual([a2.titleSel, a2.titleYears, a2.titleChar], ['years_warrior', 7, 'Akane']);
  assert.ok(a2.titles.includes('veteran_char'));
  // 移行: 古い ratings の列だけがあり、新しい表が空のとき、持ち物と選択を移す
  const db2 = await pgliteDb();
  await db2.query(`CREATE TABLE IF NOT EXISTS _t (x int)`);
  const s0 = await boot(db2, clock);
  const r0 = s0.svc.register('みすず');
  const m = s0.svc.authenticate(r0.token)!;
  await s0.persist.flush();
  await db2.query(`DELETE FROM player_titles; DELETE FROM player_title_choice;`);
  await db2.query(`UPDATE ratings SET titles='["rookie","fawn","dan1"]'::jsonb, title_sel='fawn' WHERE player_id=$1`, [m.id]);
  const s1 = await boot(db2, clock);
  const m1 = s1.svc.authenticate(r0.token)!;
  assert.equal(m1.titleSel, 'fawn');
  assert.ok(m1.titles.includes('dan1') && m1.titles.includes('fawn'));
});

test('DB(称号): 一覧から消した（無効にした）称号を選んでいた人は、読み直しで、初心者に戻る。持ち物は残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  const s = await boot(db, clock);
  const r = s.svc.register('あかね');
  const a = s.svc.authenticate(r.token)!;
  s.svc.setTitle(a, 'fawn');
  assert.equal(s.svc.profile(a).title, 'fawn');
  await db.query(`UPDATE titles SET enabled=false WHERE id='fawn'`);
  const { setCatalog } = await import('../src/titles.ts');
  setCatalog(await s.persist.loadCatalog());
  assert.equal(s.svc.profile(a).title, 'beginner', '無効になった称号は、表示されない');
  s.svc.onCatalogChanged();
  assert.equal(a.titleSel, null, '選択も外れる');
  assert.ok(a.titles.includes('fawn'), '持ち物の記録は、残る');
  await db.query(`UPDATE titles SET enabled=true WHERE id='fawn'`);
  setCatalog(await s.persist.loadCatalog());
});

test('DB: 試合の、各側の接続の経路と版（host_src / host_ver / guest_src / guest_ver）が残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 1_000_000 };
  const s = await boot(db, clock);
  const ra = s.svc.register('あかね'); const rb = s.svc.register('みすず');
  const a = s.svc.authenticate(ra.token)!, b = s.svc.authenticate(rb.token)!;
  s.svc.setClient(a.id, { src: 'launcher', ver: '0.3.10' });
  s.svc.setClient(b.id, { src: 'mod', ver: '0.1.4' });
  const { m } = playMatch(s.svc, s.inbox, a, b, 'host');
  await s.persist.flush();
  const r = (await db.query(`SELECT host_id, host_src, host_ver, guest_src, guest_ver FROM matches WHERE id=$1`, [m.id])).rows[0] as any;
  const [hs, hv, gs, gv] = r.host_id === a.id ? ['launcher', '0.3.10', 'mod', '0.1.4'] : ['mod', '0.1.4', 'launcher', '0.3.10'];
  assert.deepEqual([r.host_src, r.host_ver, r.guest_src, r.guest_ver], [hs, hv, gs, gv]);
  const s2 = await boot(db, clock);                       // 読み直しても、残る
  assert.equal(s2.svc.getMatch(m.id).client?.host?.src, hs);
});

test('チャットの記録: 再起動しても直近の分が残り、番号は続きから振られ、24時間より古いものは消える', async () => {
  const { ChatRoom, HISTORY_SIZE } = await import('../src/chat.ts');
  const { CHAT_KEEP_MS } = await import('../src/db.ts');
  const db = await pgliteDb();
  const persist = new Persister(db);
  await persist.migrate();
  const room = new ChatRoom();
  let now = 100 * 3_600_000;
  const ids: number[] = [];
  // 古い1件（25時間前）と、新しい分
  const old = room.say('p1', 1, null, now - 25 * 3_600_000);
  persist.saveChat(old as any);
  for (let i = 0; i < HISTORY_SIZE + 5; i++) {
    now += 5000;   // 間隔制限（1.5秒）を超える
    const r = room.say('p1', 1 + (i % 3), i % 2 === 0 ? 4 : null, now);
    assert.ok(!('error' in r));
    persist.saveChat(r as any);
    ids.push((r as any).id);
  }
  await persist.flush();
  // 再起動: 新しい部屋に、記録から戻す（同じ DB）
  const persist2 = new Persister(db);
  await persist2.migrate();
  const room2 = new ChatRoom();
  room2.restore(await persist2.loadChatRecent(HISTORY_SIZE + 10, now + 1000));
  const hist = room2.recent();
  assert.equal(hist.length, HISTORY_SIZE);
  assert.equal(hist[hist.length - 1].id, ids[ids.length - 1]);
  assert.equal(hist[0].id, ids[ids.length - HISTORY_SIZE]);            // 古い順
  assert.ok(!hist.some((e) => e.id === (old as any).id));              // 25時間前の分は、無い
  const r = room2.say('p1', 1, null, now + 5000);
  assert.ok(!('error' in r));
  assert.equal((r as any).id, ids[ids.length - 1] + 1);                // 番号は、続きから
  // 24時間を過ぎると、記録からも消える
  const rows = await persist2.loadChatRecent(1000, now + CHAT_KEEP_MS + 60_000);
  assert.equal(rows.length, 0);
  await persist2.close();
});

test('DB: 引き継ぎコードは再起動しても残り、交換したトークンの切り替えも残る（使ったコードは戻らない）', async () => {
  const db = await pgliteDb();
  const clock = { t: 5_000_000 };
  const s = await boot(db, clock);
  const r = s.svc.register('あかね'); const p = s.svc.authenticate(r.token)!;
  const c = s.svc.issueClaimCode(p, 'admin');
  await s.persist.flush();
  const s2 = await boot(db, clock);                       // 再起動
  const x = s2.svc.redeemClaimCode(c.code);               // 再起動のあとでも、コードが使える
  assert.equal(x.id, p.id);
  await s2.persist.flush();
  const s3 = await boot(db, clock);                       // もう一度、再起動
  assert.equal(s3.svc.authenticate(r.token), undefined, '古いトークンは、再起動しても使えない');
  assert.equal(s3.svc.authenticate(x.token)!.id, p.id, '新しいトークンは、再起動しても使える');
  assert.throws(() => s3.svc.redeemClaimCode(c.code), /引き継ぎコード/, '使ったコードは、再起動しても戻らない');
  const c2 = s3.svc.issueClaimCode(s3.svc.authenticate(x.token)!, 'self');
  await s3.persist.flush();
  clock.t += RankService.CLAIM_TTL_MS + 1;
  const s4 = await boot(db, clock);
  assert.throws(() => s4.svc.redeemClaimCode(c2.code), /期限/ , '期限切れのコードは、読み込まれない');
});

test('DB: 空のアカウントの削除は、再起動しても残る。対戦のあるアカウントは、DB側でも消さない', async () => {
  const db = await pgliteDb();
  const clock = { t: 7_000_000 };
  const s = await boot(db, clock);
  const ra = s.svc.register('空っぽ'); const rb = s.svc.register('みすず'); const rc = s.svc.register('あかね');
  const b = s.svc.authenticate(rb.token)!, c = s.svc.authenticate(rc.token)!;
  const { host } = playMatch(s.svc, s.inbox, b, c, 'host');
  const cl = s.svc.issueClaimCode(s.svc.authenticate(ra.token)!, 'self');   // 空のアカウントに、期限切れのコードを持たせて、消えるか確かめる
  clock.t += RankService.CLAIM_TTL_MS + 1;
  const res = s.svc.removeEmptyAccounts([ra.id]);
  assert.deepEqual(res.deleted, [] as string[], '有効なコードがある間は消さない…');   // 期限が切れていても、コードが残っているうちは、消さない
  void cl; void host;
  await s.persist.flush();
  // 本物の削除: コードのないアカウントを作って消す
  const rd = s.svc.register('消す人');
  const res2 = s.svc.removeEmptyAccounts([rd.id]);
  assert.deepEqual(res2.deleted, [rd.id]);
  // DB側の安全装置: 対戦のある人を、直接 removePlayers に積んでも、消えない
  s.persist.save({ removePlayers: [b.id] });
  await s.persist.flush();
  const s2 = await boot(db, clock);
  assert.equal(s2.svc.authenticate(rd.token), undefined, '消したアカウントは、再起動しても戻らない');
  assert.equal(s2.svc.authenticate(rb.token)!.id, b.id, '対戦のあるアカウントは、残る');
  assert.ok(s2.svc.players.get(ra.id), '消さなかった空のアカウントは、残る');
});

test('DB: 最終接続時刻は、再起動しても残る（記録の無い人は、未設定のまま）', async () => {
  const db = await pgliteDb();
  const clock = { t: 9_000_000 };
  const s = await boot(db, clock);
  const ra = s.svc.register('あかね'); const rb = s.svc.register('みすず');
  clock.t += 120_000;
  s.svc.markSeen(ra.id, true);
  await s.persist.flush();
  const s2 = await boot(db, clock);
  assert.equal(s2.svc.players.get(ra.id)!.lastSeenAt, 9_120_000);
  assert.equal(s2.svc.players.get(rb.id)!.lastSeenAt, undefined);
});

test('DB: 無効化は再起動しても残り、有効に戻した状態も残る', async () => {
  const db = await pgliteDb();
  const clock = { t: 11_000_000 };
  const s = await boot(db, clock);
  const r = s.svc.register('あかね'); const p = s.svc.authenticate(r.token)!;
  s.svc.setDisabled(p, true);
  await s.persist.flush();
  const s2 = await boot(db, clock);
  assert.equal(s2.svc.authenticate(r.token), undefined, '再起動しても、無効のまま');
  assert.equal(s2.svc.players.get(p.id)!.disabledAt, 11_000_000);
  s2.svc.setDisabled(s2.svc.players.get(p.id)!, false);
  await s2.persist.flush();
  const s3 = await boot(db, clock);
  assert.equal(s3.svc.authenticate(r.token)!.id, p.id, '戻した状態も、再起動後に残る');
});
