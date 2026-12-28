import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RankService, CONTINUE_TIMEOUT_MS, ACCEPT_TIMEOUT_MS, type Message } from '../src/service.ts';

function setup(hooks: Record<string, unknown> = {}) {
  let t = 1_000_000;
  const inbox = new Map<string, Message[]>();
  const svc = new RankService((id, m) => { (inbox.get(id) ?? inbox.set(id, []).get(id)!).push(m); }, () => t, hooks as any);
  const mk = (n: string) => { const r = svc.register(n); return svc.authenticate(r.token)!; };
  const a = mk('A'), b = mk('B');
  const advance = (ms: number) => { t += ms; };
  return { svc, a, b, inbox, advance, mk };
}

function startMatch(s: ReturnType<typeof setup>, flat = false) {
  if (flat) s.a.glicko.mu = s.b.glicko.mu = 1500; // 連戦テスト用にレート差をなくす
  s.svc.joinQueue(s.a); s.svc.joinQueue(s.b);
  s.svc.tick();
  const found = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!;
  const id = found.matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id);
  s.svc.connected(s.a, id);
  const m = s.svc.getMatch(id);
  const host = m.hostId === s.a.id ? s.a : s.b;
  const guest = host === s.a ? s.b : s.a;
  return { id, m, host, guest };
}

test('BO3: 両者一致で確定し、先取2本で終了・段位反映', () => {
  const s = setup();
  const { id, m, host, guest } = startMatch(s);
  for (const no of [1, 2]) {
    s.svc.reportGame(host, id, { gameNo: no, winner: 'host' });
    s.svc.reportGame(guest, id, { gameNo: no, winner: 'host' });
  }
  assert.equal(m.state, 'done');
  assert.equal(m.winnerId, host.id);
  assert.ok(host.glicko.mu > 1500 && guest.glicko.mu < 1500);
  assert.equal(host.games, 2);                   // 認定戦は、1本ごとに数える（2本やった）
  assert.equal(host.rank, null); // 認定戦中
  assert.ok(s.inbox.get(host.id)!.some((x) => x.type === 'match.result' && x.won === true));
});

test('報告が食い違うと保留', () => {
  const s = setup();
  const { id, m, host, guest } = startMatch(s);
  s.svc.reportGame(host, id, { gameNo: 1, winner: 'host' });
  s.svc.reportGame(guest, id, { gameNo: 1, winner: 'guest' });
  assert.equal(m.state, 'disputed');
  assert.equal(m.games.length, 0);
  assert.equal(host.glicko.mu, 1500);
});

test('片方のみの報告は60秒後に確定し、未報告側を記録', () => {
  const s = setup();
  const { id, m, host, guest } = startMatch(s);
  s.svc.reportGame(host, id, { gameNo: 1, winner: 'host' });
  s.svc.tick();
  assert.equal(m.games.length, 0);
  s.advance(60_000);
  s.svc.tick();
  assert.equal(m.games.length, 1);
  assert.ok(s.svc.penalties.some((p) => p.playerId === guest.id && p.kind === 'no_report'));
});

test('途中切断は「中断」（勝敗なし）で、ペナルティはつかない（保留中）。何度切断しても、キューに入れる', () => {
  const s = setup();
  for (let i = 0; i < 3; i++) {
    const { m } = startMatch(s, true);
    s.svc.disconnected(s.a.id); // 常にAが切断する
    assert.equal(m.state, 'done');
    assert.equal(m.winnerId, undefined);          // 中断は勝ち負けではない
    s.advance(1000);
    s.a.recentOpponents = []; s.b.recentOpponents = [];
    assert.equal(s.a.bannedUntil, 0);
  }
  assert.equal(s.svc.penalties.length, 0);
  assert.doesNotThrow(() => s.svc.joinQueue(s.a));
});

test('受諾しない側は外れ、受諾した側はキューに戻る', () => {
  const s = setup();
  s.svc.joinQueue(s.a); s.svc.joinQueue(s.b);
  s.svc.tick();
  const id = (s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s.svc.accept(s.a, id);
  s.advance(ACCEPT_TIMEOUT_MS);
  s.svc.tick();
  assert.equal(s.svc.getMatch(id).state, 'aborted');
  assert.ok(s.svc.queue.has(s.a.id));
  assert.ok(!s.svc.queue.has(s.b.id));
});

test('5試合の認定戦後に段位が付く', () => {
  const s = setup();
  for (let i = 0; i < 5; i++) {
    const { id, host, guest } = startMatch(s, true);
    for (const no of [1, 2]) {
      s.svc.reportGame(host, id, { gameNo: no, winner: 'host' });
      s.svc.reportGame(guest, id, { gameNo: no, winner: 'host' });
    }
    s.advance(60_000);
    s.a.recentOpponents = []; s.b.recentOpponents = []; // 連戦ブロックを外す
  }
  assert.ok(s.a.rank && s.b.rank);
});

test('片側でも住所が無い（取得失敗・前回の古い住所を持ち越さない）ときは、両側とも peer を空にして、両方を中継に回す', () => {
  const s2 = setup();
  s2.svc.joinQueue(s2.a, undefined, { host: '1.1.1.1', port: 5000 });
  s2.svc.joinQueue(s2.b);                                           // B は、住所を取れなかった
  s2.svc.tick();
  const id = (s2.inbox.get(s2.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s2.svc.accept(s2.a, id); s2.svc.accept(s2.b, id);
  assert.equal(s2.inbox.get(s2.a.id)!.find((m) => m.type === 'match.start')!.peer, null, 'A にも、空で渡す（A だけ直接を試すと、B と食い違う）');
  assert.equal(s2.inbox.get(s2.b.id)!.find((m) => m.type === 'match.start')!.peer, null);
  // 前回の住所は、次の「探す」で住所が無ければ、消える
  const s3 = setup();
  s3.svc.joinQueue(s3.b, undefined, { host: '2.2.2.2', port: 6000 }); s3.svc.leaveQueue(s3.b.id);
  s3.svc.joinQueue(s3.a, undefined, { host: '1.1.1.1', port: 5000 });
  s3.svc.joinQueue(s3.b);
  s3.svc.tick();
  const id3 = (s3.inbox.get(s3.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s3.svc.accept(s3.a, id3); s3.svc.accept(s3.b, id3);
  assert.equal(s3.inbox.get(s3.a.id)!.find((m) => m.type === 'match.start')!.peer, null, '古い住所は持ち越さない');
});

test('match.start に相手の接続先が載る', () => {
  const s = setup();
  s.svc.joinQueue(s.a, undefined, { host: '1.1.1.1', port: 5000 });
  s.svc.joinQueue(s.b, undefined, { host: '2.2.2.2', port: 6000 });
  s.svc.tick();
  const id = (s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id);
  const start = s.inbox.get(s.a.id)!.find((m) => m.type === 'match.start')!;
  assert.deepEqual(start.peer, { host: '2.2.2.2', port: 6000 });
});

test('自分のRevival終了の申告(abandon)は、中断として扱う（罰なし）。遅れた申告は無視される', () => {
  const s = setup();
  const { m } = startMatch(s, true);
  s.svc.abandon(s.a.id, 'no-such-match'); // 別の試合IDは無視
  assert.notEqual(m.state, 'done');
  s.svc.abandon(s.a.id, m.id);
  assert.equal(m.state, 'done');
  assert.equal(m.winnerId, undefined);
  assert.equal(s.svc.penalties.filter((p) => p.playerId === s.a.id && p.kind === 'disconnect').length, 0);
  s.svc.abandon(s.b.id, m.id); // 確定後の申告は何も起こさない
  assert.equal(s.svc.penalties.filter((p) => p.playerId === s.b.id).length, 0);
});

// ---- フリーマッチ ----
function startFree(s: ReturnType<typeof setup>) {
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  const id = (s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id);
  s.svc.connected(s.a, id);
  const m = s.svc.getMatch(id);
  const host = m.hostId === s.a.id ? s.a : s.b;
  return { id, m, host, guest: host === s.a ? s.b : s.a };
}

test('フリー: BO3で終了するがレート・段位・認定戦・履歴は変わらず、フリー戦績だけ増える', () => {
  const s = setup();
  const { id, m, host, guest } = startFree(s);
  assert.equal(m.mode, 'free');
  const before = [host.glicko.mu, guest.glicko.mu];
  for (const no of [1, 2]) {
    s.svc.reportGame(host, id, { gameNo: no, winner: 'host' });
    s.svc.reportGame(guest, id, { gameNo: no, winner: 'host' });
  }
  assert.equal(m.state, 'done');
  assert.equal(m.winnerId, host.id);
  assert.deepEqual([host.glicko.mu, guest.glicko.mu], before);
  assert.equal(host.games, 0); assert.equal(guest.games, 0); // 認定戦に数えない
  assert.equal(host.rank, null); assert.equal(host.recentOpponents.length, 0);
  assert.equal(s.svc.history.length, 0);
  assert.deepEqual([host.freeGames, host.freeWins], [2, 2]);       // フリーの戦績も、1本ごと
  assert.deepEqual([guest.freeGames, guest.freeWins], [2, 0]);
  const res = s.inbox.get(host.id)!.findLast((x) => x.type === 'match.result')!;
  assert.equal(res.mode, 'free');
  assert.deepEqual((res.profile as any).free, { games: 2, wins: 2 });
  assert.equal((s.svc.matchesOf(host.id)[0] as any).mode, 'free');
});

test('フリー: 切断してもペナルティなし・キュー禁止なし。中断なので、勝敗・戦績はつかない', () => {
  const s = setup();
  for (let i = 0; i < 4; i++) {
    const { m } = startFree(s);
    s.svc.disconnected(s.a.id);
    assert.equal(m.state, 'done');
    assert.equal(m.winnerId, undefined);
    s.advance(1000);
  }
  assert.equal(s.svc.penalties.length, 0);
  assert.equal(s.a.bannedUntil, 0);
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); // 入れる
  assert.equal(s.b.freeWins, 0);
  assert.equal(s.a.glicko.mu, 1500);
});

test('フリー: 受諾しなくても、報告が片方だけでもペナルティは付かない', () => {
  const s = setup();
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  const id = (s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!).matchId as string;
  s.svc.accept(s.a, id);
  s.advance(ACCEPT_TIMEOUT_MS); s.svc.tick();
  assert.equal(s.svc.penalties.length, 0);
  assert.equal(s.svc.queue.get(s.a.id)?.mode, 'free'); // 受諾した側はフリーのキューに戻る
  s.advance(61_000);                                   // 同じ2人は、期限切れのあと、冷却（60秒）のあいだ、組まれない
  const t = startFree(s);
  s.svc.reportGame(t.host, t.id, { gameNo: 1, winner: 'host' }); // 片方のみ
  s.advance(60_000); s.svc.tick();
  assert.equal(s.svc.penalties.length, 0);
});

test('フリー: ペナルティ中でもキューに入れる。ランクは入れない', () => {
  const s = setup();
  s.a.bannedUntil = 9_999_999_999;
  assert.throws(() => s.svc.joinQueue(s.a), /ペナルティ/);
  s.svc.joinQueue(s.a, undefined, undefined, 'free');
  assert.equal(s.svc.queue.get(s.a.id)?.mode, 'free');
});

test('モード違いは組まれない。フリーはレート差が大きくても、直近の相手とでも組まれる', () => {
  const s = setup();
  s.svc.joinQueue(s.a, undefined, undefined, 'ranked'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  assert.equal(s.svc.queue.size, 2); // 組まれない
  assert.equal(s.inbox.get(s.a.id)?.some((m) => m.type === 'match.found') ?? false, false);

  const s2 = setup();
  s2.a.glicko.mu = 2400; s2.b.glicko.mu = 800; // 大きなレート差
  s2.a.recentOpponents = [s2.b.id]; s2.b.recentOpponents = [s2.a.id]; // 直近の相手
  s2.svc.joinQueue(s2.a, undefined, undefined, 'free'); s2.svc.joinQueue(s2.b, undefined, undefined, 'free');
  s2.svc.tick();
  assert.ok(s2.inbox.get(s2.a.id)!.some((m) => m.type === 'match.found' && m.mode === 'free'));

  // ランクは従来どおり（同条件では組まれない）
  const s3 = setup();
  s3.a.glicko.mu = 2400; s3.b.glicko.mu = 800;
  s3.svc.joinQueue(s3.a); s3.svc.joinQueue(s3.b);
  s3.svc.tick();
  assert.equal(s3.svc.queue.size, 2);
});

test('mode省略は従来どおりランク。不正なmodeは拒否', () => {
  const s = setup();
  s.svc.joinQueue(s.a);
  assert.equal(s.svc.queue.get(s.a.id)?.mode, 'ranked');
  assert.throws(() => s.svc.joinQueue(s.b, undefined, undefined, 'casual' as any), /mode/);
});

test('期限切れ・中止ずみの試合への遅れた受諾にも、cancelled を返す（画面が「接続中」で止まらない）', () => {
  const s = setup();
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.decline(s.b, id);                       // B が辞退 → 試合は中止
  s.svc.accept(s.a, id);                        // A の受諾が遅れて届く
  const got = s.inbox.get(s.a.id)!.filter((m) => m.type === 'match.cancelled').map((m) => m.reason);
  assert.ok(got.includes('expired'));
});

test('辞退しても、試合の発見時刻は有限のまま（-Infinity は DB に保存できず、待ち時間の計算も壊す）。受諾した側は、有限の待ち時間でキューに戻る', () => {
  const s = setup();
  const saved: any[] = [];
  (s.svc as any).hooks = { ...(s.svc as any).hooks, persist: { save: (b: any) => saved.push(b) } };
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.accept(s.a, id);
  s.svc.decline(s.b, id);
  const m = s.svc.getMatch(id);
  assert.equal(m.state, 'aborted');
  assert.ok(Number.isFinite(m.foundAt), 'foundAt が有限');
  const back = s.svc.queue.get(s.a.id);
  assert.ok(back && Number.isFinite(back.joinedAt), '受諾した側は、有限の joinedAt でキューに戻る');
  assert.equal(s.svc.queue.has(s.b.id), false, '辞退した側は、外れる');
  const lastMatch = saved.filter((x) => x.match?.id === id).pop()!.match;
  assert.equal(lastMatch.state, 'aborted');
  assert.ok(Number.isFinite(lastMatch.foundAt), 'DB に渡す found_at が有限');
});

// ---- 辞退・期限切れの扱い（辞退した側だけに記録／冷却／終了理由）----
function foundPair(s: ReturnType<typeof setup>, mode: 'ranked' | 'free' = 'ranked') {
  s.svc.joinQueue(s.a, undefined, undefined, mode); s.svc.joinQueue(s.b, undefined, undefined, mode);
  s.svc.tick();
  return s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
}
const declineCount = (s: ReturnType<typeof setup>, id: string) => ((s.svc as any).penalties as any[]).filter((x) => x.playerId === id && x.kind === 'decline').length;

test('辞退の記録は、辞退した側だけ。まだ受諾していなかった相手は悪くないので、記録せず、キューに戻す', () => {
  const s = setup();
  const id = foundPair(s);
  s.svc.decline(s.b, id);                       // A は、まだ受諾していない
  assert.equal(declineCount(s, s.b.id), 1);
  assert.equal(declineCount(s, s.a.id), 0, '辞退していない側に、記録は付かない');
  assert.ok(s.svc.queue.has(s.a.id), '辞退していない側は、キューに戻る');
  assert.equal(s.svc.queue.has(s.b.id), false);
  assert.equal(s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.cancelled')!.reason, 'opponent_declined');
  assert.equal(s.svc.getMatch(id).endReason, `declined:${s.svc.getMatch(id).hostId === s.b.id ? 'host' : 'guest'}`);
});

test('承諾の期限切れ: 受諾していない側だけに記録。両方が受諾していなければ、両方', () => {
  const t = setup();
  const id = foundPair(t);
  t.svc.accept(t.a, id);
  t.advance(ACCEPT_TIMEOUT_MS + 1_000); t.svc.tick();
  assert.equal(declineCount(t, t.a.id), 0);
  assert.equal(declineCount(t, t.b.id), 1);
  assert.match(t.svc.getMatch(id).endReason!, /^accept_timeout:(host|guest)$/);

  const u = setup();
  const id2 = foundPair(u);
  u.advance(ACCEPT_TIMEOUT_MS + 1_000); u.svc.tick();
  assert.equal(declineCount(u, u.a.id), 1);
  assert.equal(declineCount(u, u.b.id), 1);
  assert.equal(u.svc.getMatch(id2).endReason, 'accept_timeout:both');
});

test('フリーは、辞退の記録が付かない。終了理由は残る', () => {
  const s = setup();
  const id = foundPair(s, 'free');
  s.svc.decline(s.b, id);
  assert.equal(declineCount(s, s.a.id) + declineCount(s, s.b.id), 0);
  assert.ok(s.svc.getMatch(id).endReason?.startsWith('declined:'));
});

test('辞退のあと、同じ2人は、冷却時間のあいだ、組まれない（人が少なくても）。冷却が明けたら、また組まれる', () => {
  const s = setup();
  const id = foundPair(s, 'free');
  s.svc.decline(s.b, id);
  s.svc.joinQueue(s.b, undefined, undefined, 'free');   // 辞退した側も、すぐ探し直す。A は、まだキューにいる
  s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)!.filter((m) => m.type === 'match.found').length, 1, '冷却中は、組まれない');
  s.advance(59_000); s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)!.filter((m) => m.type === 'match.found').length, 1, '59秒では、まだ');
  s.advance(2_000); s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)!.filter((m) => m.type === 'match.found').length, 2, '60秒たてば、組まれる');
});

test('冷却は、辞退した2人だけに効く。ほかの人とは、すぐ組まれる', () => {
  const s = setup();
  const id = foundPair(s, 'free');
  s.svc.decline(s.b, id);
  const c = s.mk('Cc');
  s.svc.joinQueue(c, undefined, undefined, 'free');
  s.svc.tick();
  assert.ok(s.inbox.get(c.id)!.some((m) => m.type === 'match.found'), 'A と C は、すぐ組まれる');
});

test('match.abort の detail（失敗の理由コード）が、運用ログに出る', () => {
  const lines: string[] = [];
  const s = setup({ log: (l: string) => lines.push(l) });
  const c = customMatch(s);
  s.svc.abandon(c.guest.id, c.id, false, 'link_failed_guest');
  assert.ok(lines.some((l) => l.startsWith('match abort ') && l.includes('role=guest') && l.includes('detail=link_failed_guest')), lines.join('\n'));
});

test('終了理由が、運用ログに出る', () => {
  const lines: string[] = [];
  const s = setup({ log: (l: string) => lines.push(l) });
  const id = foundPair(s);
  s.svc.decline(s.b, id);
  assert.ok(lines.some((l) => l.startsWith('match aborted') && l.includes('reason=declined:')), lines.join('\n'));
});

test('ボット（LOW_PRIORITY_NAMES）は、人が45秒待つまでは、人と組まれない。45秒たてば組まれる', () => {
  const s = setup({ lowPriorityNames: ['bot1'] });
  const bot = s.mk('bot1');
  s.svc.joinQueue(bot, undefined, undefined, 'free'); s.svc.joinQueue(s.a, undefined, undefined, 'free');
  s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)?.some((m) => m.type === 'match.found') ?? false, false, '待ち始めは、組まれない');
  s.advance(44_000); s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)?.some((m) => m.type === 'match.found') ?? false, false, '44秒では、まだ');
  s.advance(2_000); s.svc.tick();
  assert.ok(s.inbox.get(s.a.id)!.some((m) => m.type === 'match.found'), '45秒たてば、組まれる');
});

test('ボットが先に待っていても、人どうしが先に組まれる（ボットは余る）', () => {
  const s = setup({ lowPriorityNames: ['bot1'] });
  const bot = s.mk('bot1');
  s.svc.joinQueue(bot, undefined, undefined, 'free');
  s.advance(5_000);
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  assert.ok(s.inbox.get(s.a.id)!.some((m) => m.type === 'match.found'));
  const f = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!;
  assert.ok(s.inbox.get(s.b.id)!.some((m) => m.type === 'match.found' && m.matchId === f.matchId), 'A と B が組まれた');
  assert.equal(s.inbox.get(bot.id)?.some((m) => m.type === 'match.found') ?? false, false, 'ボットは組まれていない');
});

test('ボット同士も、両方が45秒待つまでは組まれない。指定しない名前は、ふつうに組まれる', () => {
  const s = setup({ lowPriorityNames: ['bot1', 'bot2'] });
  const b1 = s.mk('bot1'), b2 = s.mk('bot2');
  s.svc.joinQueue(b1, undefined, undefined, 'free'); s.svc.joinQueue(b2, undefined, undefined, 'free');
  s.svc.tick();
  assert.equal(s.inbox.get(b1.id)?.some((m) => m.type === 'match.found') ?? false, false);
  s.advance(46_000); s.svc.tick();
  assert.ok(s.inbox.get(b1.id)!.some((m) => m.type === 'match.found'), '45秒たてば、組まれる');
  const t = setup({ lowPriorityNames: ['bot1'] });       // A,B はボットではない
  t.svc.joinQueue(t.a, undefined, undefined, 'free'); t.svc.joinQueue(t.b, undefined, undefined, 'free');
  t.svc.tick();
  assert.ok(t.inbox.get(t.a.id)!.some((m) => m.type === 'match.found'), '人どうしは、すぐ組まれる');
});

function finishMatchGames(s: ReturnType<typeof setup>, winners: Array<'host' | 'guest'>, mode: 'ranked' | 'free' = 'ranked', perGame = false) {
  s.svc.joinQueue(s.a, undefined, undefined, mode); s.svc.joinQueue(s.b, undefined, undefined, mode);
  s.svc.tick();
  const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id); s.svc.connected(s.a, id, perGame); if (perGame) s.svc.connected(s.b, id, true);
  const m = s.svc.getMatch(id);
  const host = m.hostId === s.a.id ? s.a : s.b, guest = host === s.a ? s.b : s.a;
  winners.forEach((w, i) => { s.svc.reportGame(host, id, { gameNo: i + 1, winner: w }); s.svc.reportGame(guest, id, { gameNo: i + 1, winner: w }); });
  return { id, host, guest };
}

function finishMatch(s: ReturnType<typeof setup>, mode: 'ranked' | 'free' = 'ranked') {
  s.svc.joinQueue(s.a, undefined, undefined, mode); s.svc.joinQueue(s.b, undefined, undefined, mode);
  s.svc.tick();
  const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id); s.svc.connected(s.a, id);
  const m = s.svc.getMatch(id);
  const host = m.hostId === s.a.id ? s.a : s.b, guest = host === s.a ? s.b : s.a;
  for (const no of [1, 2]) { s.svc.reportGame(host, id, { gameNo: no, winner: 'host' }); s.svc.reportGame(guest, id, { gameNo: no, winner: 'host' }); }
  return { id, host, guest };
}

test('ランクの結果に、レートとポイントの増減（change）が付く', () => {
  const s = setup();
  const { id, host, guest } = finishMatch(s);
  const hr = s.inbox.get(host.id)!.findLast((m) => m.type === 'match.result')!;
  const gr = s.inbox.get(guest.id)!.findLast((m) => m.type === 'match.result')!;
  const hc = hr.change as any, gc = gr.change as any;
  assert.ok(hc.ratingAfter > hc.ratingBefore && gc.ratingAfter < gc.ratingBefore);   // 勝てば上がり、負ければ下がる
  assert.equal(hc.rankBefore, null);                                                  // 認定戦の途中は、段位がまだない
  assert.equal(hc.tierBefore, null); assert.equal(hc.tierAfter, null);
  assert.equal(hr.matchId, id);
});

test('段位の番号（tier）が、対戦相手の知らせと、結果の増減にも付く（段位を画像で出すため）', () => {
  // ホストは乱数で決まるので、勝つ人を固定する。段位の動き: 始め → 1 本目のあと（game.result）→ 2 本目のあと（match.result）
  const cases = [
    { winner: 'a', a: { tier: 20, points: 98 }, b: { tier: 22, points: 50 }, ta: [20, 21, 21], tb: [22, 22, 21] },   // a は 1 本目で上がり、b は 2 本目で下がる
    { winner: 'b', a: { tier: 20, points: 20 }, b: { tier: 21, points: 90 }, ta: [20, 19, 19], tb: [21, 21, 22] },   // a は 1 本目で十段に下がり、b は 2 本目で上がる
  ] as const;
  const NAME: Record<number, string> = { 20: '皆伝', 21: '極', 22: '永遠' };
  for (const c of cases) {
    const s = setup();
    s.a.rank = { ...c.a }; s.b.rank = { ...c.b };
    const { id, host, guest } = startMatch(s);
    const winner = host === (c.winner === 'a' ? s.a : s.b) ? 'host' : 'guest';
    for (const gameNo of [1, 2]) for (const p of [host, guest]) s.svc.reportGame(p, id, { gameNo, winner });
    for (const [me, mine, theirs] of [[s.a, c.ta, c.tb], [s.b, c.tb, c.ta]] as const) {
      const box = s.inbox.get(me.id)! as any[];
      const found = box.find((m) => m.type === 'match.found');
      assert.equal(found.opponent.rankTier, theirs[0]);
      assert.equal(found.opponent.rank, NAME[theirs[0]], '名前の文字は、いままでどおり');
      const first = box.find((m) => m.type === 'game.result'), last = box.find((m) => m.type === 'match.result');
      const tiers = (ch: any) => [ch.tierBefore, ch.tierAfter];
      assert.deepEqual(tiers(first.change), [mine[0], mine[1]]);
      assert.deepEqual(tiers(first.opponent.change), [theirs[0], theirs[1]]);
      assert.deepEqual(tiers(last.change), [mine[1], mine[2]]);
      assert.deepEqual(tiers(last.opponent.change), [theirs[1], theirs[2]]);
      assert.equal(me.rank!.tier, mine[2]);
    }
  }
  const t = setup(); finishMatch(t);
  assert.equal((t.inbox.get(t.a.id)!.find((m) => m.type === 'match.found') as any).opponent.rankTier, null, '認定戦中は null');
});

test('再戦（カスタムルーム）: 両者が申し込むと、レート変動なしの試合が始まる', () => {
  const s = setup();
  const { id, host, guest } = finishMatch(s);
  const muBefore = host.glicko.mu;
  s.svc.requestRematch(host, id);
  assert.ok(s.inbox.get(guest.id)!.some((m) => m.type === 'rematch.offered'));        // 先に申し込むと、相手に届く
  assert.ok(!s.inbox.get(host.id)!.some((m) => m.type === 'match.start' && m.matchId !== id));
  s.svc.requestRematch(guest, id);                                                    // 相手も申し込む → 成立
  const st1 = s.inbox.get(host.id)!.findLast((m) => m.type === 'match.start')!;
  const st2 = s.inbox.get(guest.id)!.findLast((m) => m.type === 'match.start')!;
  assert.notEqual(st1.matchId, id);
  assert.equal(st1.matchId, st2.matchId);
  assert.equal(st1.mode, 'free');                                                     // レート・段位に影響しない
  assert.equal(st1.custom, true);
  assert.equal(s.svc.isCustom(st1.matchId as string), true);                           // リプレイは受け付けない
  assert.equal(s.svc.isCustom(id), false);
  assert.equal(st1.role, 'host'); assert.equal(st2.role, 'guest');
  s.svc.connected(host, st1.matchId as string);
  const m2 = s.svc.getMatch(st1.matchId as string);
  for (const no of [1, 2]) { s.svc.reportGame(host, m2.id, { gameNo: no, winner: 'guest' }); s.svc.reportGame(guest, m2.id, { gameNo: no, winner: 'guest' }); }
  assert.equal(m2.state, 'done');
  assert.equal(host.glicko.mu, muBefore);
});

test('再戦: 相手が「対戦をやめる」と、申し込んだ側に知らせる／後から申し込んでも断られる／時間切れ', () => {
  const s = setup();
  const { id, host, guest } = finishMatch(s);
  s.svc.requestRematch(host, id);
  s.svc.leaveRematch(guest, id);
  assert.ok(s.inbox.get(host.id)!.some((m) => m.type === 'rematch.declined' && m.reason === 'left'));
  const n = s.inbox.get(guest.id)!.length;
  s.svc.requestRematch(guest, id);                                                    // もう閉じている
  assert.ok(s.inbox.get(guest.id)!.slice(n).some((m) => m.type === 'rematch.declined'));

  const t = setup();
  const r = finishMatch(t);
  t.svc.requestRematch(r.host, r.id);
  t.advance(31_000); t.svc.tick();
  assert.ok(t.inbox.get(r.host.id)!.some((m) => m.type === 'rematch.declined' && m.reason === 'timeout'));
});

test('同時に探す(both): ランクで組める相手がいればランク、いなければフリーで組む。二重には組まれない', () => {
  // 1) 相手がランクで探している → ランクで成立
  const s = setup();
  s.svc.joinQueue(s.a, undefined, undefined, 'both'); s.svc.joinQueue(s.b, undefined, undefined, 'ranked');
  s.svc.tick();
  const f1 = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!;
  assert.equal(f1.mode, 'ranked');
  // 2) 相手がフリーで探している → フリーで成立
  const t = setup();
  t.svc.joinQueue(t.a, undefined, undefined, 'both'); t.svc.joinQueue(t.b, undefined, undefined, 'free');
  t.svc.tick();
  assert.equal(t.inbox.get(t.a.id)!.findLast((m) => m.type === 'match.found')!.mode, 'free');
  // 3) 両方とも同時に探している → ランクが優先
  const u = setup();
  u.svc.joinQueue(u.a, undefined, undefined, 'both'); u.svc.joinQueue(u.b, undefined, undefined, 'both');
  u.svc.tick();
  assert.equal(u.inbox.get(u.a.id)!.filter((m) => m.type === 'match.found').length, 1);   // 1回だけ
  assert.equal(u.inbox.get(u.a.id)!.findLast((m) => m.type === 'match.found')!.mode, 'ranked');
  // 4) 統計は、ランクとフリーの両方に数える
  const v = setup();
  v.svc.joinQueue(v.a, undefined, undefined, 'both');
  assert.deepEqual(v.svc.stats(1).queue, { ranked: 1, free: 1 });
});

test('同時に探す(both): ペナルティ中は、フリーだけで探す。ランクだけの指定は、従来どおり断る', () => {
  const s = setup();
  s.a.bannedUntil = 9_999_999_999;
  s.svc.joinQueue(s.a, undefined, undefined, 'both');
  s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.mode, 'free');
  assert.throws(() => s.svc.joinQueue(s.a, undefined, undefined, 'ranked'));
});

test('結果に、相手の増減と名前が付く。対戦をやめると、相手にも知らせる', () => {
  const s = setup();
  const { id, host, guest } = finishMatch(s);
  const hr = s.inbox.get(host.id)!.findLast((m) => m.type === 'match.result')!;
  const gr = s.inbox.get(guest.id)!.findLast((m) => m.type === 'match.result')!;
  assert.equal((hr.opponent as any).name, guest.name);
  assert.deepEqual((hr.opponent as any).change, gr.change);          // 自分から見た相手の増減 = 相手自身の増減
  assert.deepEqual((gr.opponent as any).change, hr.change);
  s.svc.leaveRematch(host, id);                                       // 申し込んでいない側が抜けても
  assert.ok(s.inbox.get(guest.id)!.some((m) => m.type === 'rematch.left'));
});

test('1本ごとに、ポイント・戦績が反映され、決着前でも1本ごとに結果が届く。決着後に二重には数えない', () => {
  const s = setup();
  const { id, host, guest } = finishMatchGames(s, ['host']);                       // 1本目だけ
  const g1 = s.inbox.get(host.id)!.findLast((m) => m.type === 'game.result')!;
  assert.equal(g1.gameNo, 1); assert.equal(g1.won, true); assert.equal(g1.canLeave, true);
  assert.deepEqual(g1.score, { host: 1, guest: 0 });
  assert.equal(g1.myWins, 1); assert.equal(g1.oppWins, 0);                       // 受け取る人から見た、勝ち数
  const g1g = s.inbox.get(guest.id)!.findLast((m) => m.type === 'game.result')!;
  assert.equal(g1g.myWins, 0); assert.equal(g1g.oppWins, 1);
  const c1 = g1.change as any;
  assert.ok(c1.ratingAfter > c1.ratingBefore);                                    // この1本で、レートが動いた
  assert.equal(host.games, 1);                                                    // 認定戦は、1本ごとに数える
  assert.equal(s.inbox.get(host.id)!.some((m) => m.type === 'match.result'), false);   // まだ決着していない
  assert.equal((g1.opponent as any).name, guest.name);
  assert.ok((g1.opponent as any).change.ratingAfter < (g1.opponent as any).change.ratingBefore);
  // 2本目で決着: 2本ぶんだけ（4本ぶんにはならない）
  s.svc.reportGame(host, id, { gameNo: 2, winner: 'host' }); s.svc.reportGame(guest, id, { gameNo: 2, winner: 'host' });
  assert.equal(host.games, 2); assert.equal(guest.games, 2);
  const res = s.inbox.get(host.id)!.findLast((m) => m.type === 'match.result')!;
  assert.equal(res.won, true);
  assert.equal(s.inbox.get(host.id)!.filter((m) => m.type === 'game.result').length, 1);   // 決着した本は、match.result で知らせる
});

test('1本終わったあとの「対戦をやめる」: ペナルティなしで終わり、相手にも伝わる。ポイントは1本ごとに反映ずみ', () => {
  const s = setup();
  const { id, host, guest } = finishMatchGames(s, ['host']);
  const muAfter1 = host.glicko.mu;
  s.svc.leaveMatch(guest, id);
  const m = s.svc.getMatch(id);
  assert.equal(m.state, 'done');
  assert.equal(m.winnerId, host.id);                                                // 1-0 でやめたら、リードしていた側の勝ち
  assert.equal(s.svc.penalties.length, 0);                                           // 罰なし
  const gr = s.inbox.get(guest.id)!.findLast((x) => x.type === 'match.result')!;
  const hr = s.inbox.get(host.id)!.findLast((x) => x.type === 'match.result')!;
  assert.equal(gr.ended, 'left'); assert.equal(gr.leftBy, 'me');
  assert.equal(hr.ended, 'left'); assert.equal(hr.leftBy, 'opponent');
  assert.equal(host.glicko.mu, muAfter1);                                           // やめても、ポイントは変わらない（1本ごとに反映ずみ）
  assert.ok((gr.change as any).ratingAfter < (gr.change as any).ratingBefore);      // 最終結果に、最後の1本の増減が付く（自分の分）
  assert.ok((hr.opponent as any).change.ratingAfter < (hr.opponent as any).change.ratingBefore);   // 相手の分も
  assert.throws(() => s.svc.leaveMatch(guest, id));                                  // 終わった対戦は、もう一度やめられない
});

test('「対戦をやめる」: 1本も終わっていない間は、断る。1-1 でやめたら、引き分け（勝者なし）', () => {
  const s = setup();
  const a = finishMatchGames(s, []);
  assert.throws(() => s.svc.leaveMatch(a.host, a.id));                              // 1本もない
  const t = setup();
  const b = finishMatchGames(t, ['host', 'guest']);
  t.svc.leaveMatch(b.host, b.id);
  assert.equal(t.svc.getMatch(b.id).winnerId, undefined);
  const r = t.inbox.get(b.guest.id)!.findLast((x) => x.type === 'match.result')!;
  assert.equal(r.won, null);
});

test('1本ごとに EFZ を閉じる: 両方が対応していれば、「続ける」を両方が押すと、次の1本の接続情報(game.next)が届く', () => {
  const s = setup();
  const { id, host, guest } = finishMatchGames(s, ['host'], 'ranked', true);
  assert.equal(s.svc.getMatch(id).between, true);
  s.svc.continueGame(host, id, { host: '203.0.113.1', port: 40001 });
  assert.equal(s.inbox.get(host.id)!.some((m) => m.type === 'game.next'), false);              // 相手を待つ
  s.svc.continueGame(guest, id, { host: '203.0.113.2', port: 40002 });
  const h = s.inbox.get(host.id)!.findLast((m) => m.type === 'game.next')!;
  const g = s.inbox.get(guest.id)!.findLast((m) => m.type === 'game.next')!;
  assert.equal(h.gameNo, 2); assert.equal(g.gameNo, 2);
  assert.equal(h.role, 'host'); assert.equal(g.role, 'guest');
  assert.deepEqual(h.peer, { host: '203.0.113.2', port: 40002 });                              // 新しい住所
  assert.deepEqual(g.peer, { host: '203.0.113.1', port: 40001 });
  assert.notEqual(h.relayKey, g.relayKey);
  assert.equal(s.svc.getMatch(id).between, false);
  // 2本目で決着
  s.svc.reportGame(host, id, { gameNo: 2, winner: 'host' }); s.svc.reportGame(guest, id, { gameNo: 2, winner: 'host' });
  assert.equal(s.svc.getMatch(id).state, 'done');
  assert.throws(() => s.svc.continueGame(host, id));                                            // 終わったら、続けられない
});

test('1本ごとに EFZ を閉じる: 「続ける」を、片方が押さないまま時間が過ぎたら、押さなかった側がやめたことにして、罰なしで終える', () => {
  const s = setup();
  const { id, host, guest } = finishMatchGames(s, ['host'], 'ranked', true);
  s.svc.continueGame(host, id, { host: '203.0.113.1', port: 40001 });
  s.advance(CONTINUE_TIMEOUT_MS + 1000); s.svc.tick();
  const m = s.svc.getMatch(id);
  assert.equal(m.state, 'done');
  assert.equal(s.svc.penalties.length, 0);
  const hr = s.inbox.get(host.id)!.findLast((x) => x.type === 'match.result')!;
  assert.equal(hr.ended, 'left'); assert.equal(hr.leftBy, 'opponent');                           // 押さなかったのは、ゲスト
  assert.equal(m.winnerId, host.id);
  void guest;
});

test('1本ごとに EFZ を閉じる: 合間(EFZ を閉じている間)の切断は、罰しない。古いクライアント(perGame なし)も、途中切断のペナルティは保留中でなし', () => {
  const s = setup();
  const a = finishMatchGames(s, ['host'], 'ranked', true);
  s.svc.disconnected(a.guest.id);
  assert.equal(s.svc.getMatch(a.id).state, 'done');
  assert.equal(s.svc.penalties.length, 0);
  const t = setup();
  const b = finishMatchGames(t, ['host'], 'ranked', false);                                       // 古いクライアント
  assert.equal(t.svc.getMatch(b.id).between, undefined);
  assert.throws(() => t.svc.continueGame(b.host, b.id));
  t.svc.disconnected(b.guest.id);
  assert.equal(t.svc.penalties.length, 0);
});

test('1本ごとに EFZ を閉じる: 合間に「対戦をやめる」を押すと、そこで終わる（罰なし）', () => {
  const s = setup();
  const { id, host, guest } = finishMatchGames(s, ['host'], 'ranked', true);
  s.svc.leaveMatch(guest, id);
  const m = s.svc.getMatch(id);
  assert.equal(m.state, 'done'); assert.equal(m.between, false);
  assert.equal(s.svc.penalties.length, 0);
  assert.throws(() => s.svc.continueGame(host, id));
});

test('プロフィール詳細: ランク/フリー別の戦績、使用キャラクター、直近の対戦（相手名・結果・スコア・レート増減）', () => {
  const s = setup();
  const a = finishMatchGames(s, ['host', 'host']);                                  // ランク 2-0
  const hostName = a.host.name;
  // 使用キャラを持つ試合にしたいので、結果にキャラを付けて報告し直す形で、もう1試合
  const m2 = (() => {
    s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
    s.svc.tick();
    const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
    s.svc.accept(s.a, id); s.svc.accept(s.b, id); s.svc.connected(s.a, id);
    const m = s.svc.getMatch(id);
    const host = m.hostId === s.a.id ? s.a : s.b, guest = host === s.a ? s.b : s.a;
    for (const no of [1, 2]) for (const p of [host, guest]) s.svc.reportGame(p, id, { gameNo: no, winner: 'guest', hostChar: 'Shiori', guestChar: 'Minagi' });
    return { id, host, guest };
  })();
  const d = s.svc.profileDetail(a.host);
  assert.equal(d.name, hostName);
  assert.equal(d.record.ranked.wins + d.record.ranked.losses, 1);
  assert.equal(d.record.free.wins + d.record.free.losses, 1);
  assert.equal(d.recent.length, 2);
  const free = d.recent.find((r: any) => r.mode === 'free') as any;
  const ranked = d.recent.find((r: any) => r.mode === 'ranked') as any;
  assert.equal(ranked.ratingDelta !== null, true);                                    // ランクだけ、レートの増減を持つ
  assert.equal(free.ratingDelta, null);
  assert.equal(ranked.opponent, a.guest.name);
  assert.equal(ranked.opponentId, a.guest.id);
  assert.deepEqual(ranked.score, { me: 2, opp: 0 });
  assert.equal(ranked.result === 'win' || ranked.result === 'lose', true);
  // キャラクター: m2 で host が使った Shiori か Minagi が数えられる（自分の側のキャラだけ）
  const me = m2.host.id === a.host.id ? 'host' : 'guest';
  const mine = d.characters.map((c: any) => c.name);
  assert.deepEqual(mine, [me === 'host' ? 'Shiori' : 'Minagi']);
  assert.equal(d.characters[0].games, 2);
  assert.equal(s.svc.playerById(a.host.id)!.id, a.host.id);
});

function customMatch(s: ReturnType<typeof setup>, perGame = true) {
  s.svc.invite(s.a, s.b.id, { host: '203.0.113.1', port: 40001 });
  s.svc.respondInvite(s.b, s.a.id, true, { host: '203.0.113.2', port: 40002 });
  const start = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.start')!;
  const id = start.matchId as string;
  s.svc.connected(s.a, id, perGame); s.svc.connected(s.b, id, perGame);
  return { id, start, host: s.a, guest: s.b };
}
const report = (s: ReturnType<typeof setup>, c: ReturnType<typeof customMatch>, no: number, winner: 'host' | 'guest') => {
  s.svc.reportGame(c.host, c.id, { gameNo: no, winner }); s.svc.reportGame(c.guest, c.id, { gameNo: no, winner });
};

test('カスタムマッチ（招待）: 承諾すると、申し込んだ側がホストで、カスタムの試合が始まる。相手へ招待が届く', () => {
  const s = setup();
  s.svc.invite(s.a, s.b.id, { host: '203.0.113.1', port: 40001 });
  const inv = s.inbox.get(s.b.id)!.findLast((m) => m.type === 'custom.invited')!;
  assert.equal(inv.fromId, s.a.id); assert.equal(inv.from, s.a.name);
  s.svc.respondInvite(s.b, s.a.id, true, { host: '203.0.113.2', port: 40002 });
  const sa = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.start')!;
  const sb = s.inbox.get(s.b.id)!.findLast((m) => m.type === 'match.start')!;
  assert.equal(sa.role, 'host'); assert.equal(sb.role, 'guest');
  assert.equal(sa.custom, true); assert.equal(sa.mode, 'free');
  assert.deepEqual(sa.peer, { host: '203.0.113.2', port: 40002 });
  assert.deepEqual(sb.peer, { host: '203.0.113.1', port: 40001 });
});

test('カスタムマッチ（招待）: 辞退・期限切れ・取り消し・相手が対戦中/オフライン', () => {
  const s = setup();
  s.svc.invite(s.a, s.b.id);
  s.svc.respondInvite(s.b, s.a.id, false);
  assert.equal(s.inbox.get(s.a.id)!.findLast((m) => m.type === 'custom.declined')!.reason, 'declined');
  s.svc.invite(s.a, s.b.id);
  s.advance(RankService.INVITE_WAIT_MS + 1000); s.svc.tick();
  assert.equal(s.inbox.get(s.a.id)!.findLast((m) => m.type === 'custom.declined')!.reason, 'timeout');
  assert.equal(s.inbox.get(s.b.id)!.findLast((m) => m.type === 'custom.cancelled')!.fromId, s.a.id);
  s.svc.respondInvite(s.b, s.a.id, true);                                  // 期限切れのあとの承諾は、無視される
  assert.equal(s.inbox.get(s.a.id)!.some((m) => m.type === 'match.start'), false);
  s.svc.invite(s.a, s.b.id); s.svc.cancelInvite(s.a);
  assert.equal(s.inbox.get(s.b.id)!.findLast((m) => m.type === 'custom.cancelled')!.fromId, s.a.id);
  assert.throws(() => s.svc.invite(s.a, s.a.id));                          // 自分には、申し込めない
  assert.throws(() => s.svc.invite(s.a, '00000000-0000-0000-0000-000000000000'));
  const c = customMatch(s);                                                // a・b は、いま対戦中
  const third = s.svc.register('Third', 'JP');
  assert.throws(() => s.svc.invite(third.player ?? s.svc.authenticate(third.token)!, s.a.id), /対戦中/);
  void c;
});

test('カスタムマッチ（招待）: 招待された側が切断したら、申し込んだ側へ知らせる。オフラインの人へは申し込めない', () => {
  const online = new Set<string>();
  const svc = new RankService(() => {}, Date.now, { isOnline: (id) => online.has(id) });
  const a = svc.authenticate(svc.register('A', 'JP').token)!, b = svc.authenticate(svc.register('B', 'JP').token)!;
  assert.throws(() => svc.invite(a, b.id), /オンラインではありません/);
  online.add(b.id);
  svc.invite(a, b.id);
  assert.doesNotThrow(() => svc.disconnected(b.id));
});

test('カスタムマッチ: 本数制限なし（3本以上続く）。レート・段位・フリーの戦績は変わらない。やめると罰なしで終わる', () => {
  const s = setup();
  const c = customMatch(s);
  const before = { a: s.svc.profile(s.a), b: s.svc.profile(s.b) };
  const results: string[] = [];
  for (let no = 1; no <= 4; no++) {
    report(s, c, no, 'host');                                                       // ホストが4連勝しても、終わらない
    assert.equal(s.svc.getMatch(c.id).state, 'playing', `game ${no}`);
    const g = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'game.result')!;
    assert.equal(g.gameNo, no); assert.ok(!g.between); assert.ok(g.change == null);   // レートの増減なし。EFZ は閉じない（「続ける」待ちはない）
    results.push(String(g.myWins));
  }
  assert.deepEqual(results, ['1', '2', '3', '4']);
  const after = { a: s.svc.profile(s.a), b: s.svc.profile(s.b) };
  assert.deepEqual(after.a.rank, before.a.rank); assert.deepEqual(after.b.rank, before.b.rank);
  assert.equal(after.a.games, before.a.games);                                       // 認定戦・ランクの試合数も増えない
  assert.deepEqual(after.a.free, before.a.free);                                     // フリーの戦績にも数えない
  assert.equal(s.svc.penalties.length, 0);
  report(s, c, 5, 'guest');
  s.svc.leaveMatch(c.guest, c.id);                                                   // やめる
  const m = s.svc.getMatch(c.id);
  assert.equal(m.state, 'done'); assert.equal(m.winnerId, c.host.id);                // 4-1 で、ホストが勝ち越し
  assert.equal(s.svc.penalties.length, 0);
  assert.equal(s.svc.history.filter((h) => h.matchId === c.id).length, 0);
});

test('カスタムマッチ: 途中で切断しても、罰なし。古いクライアント（1本ごと方式に未対応）がいるときは、従来の先取り', () => {
  const s = setup();
  const c = customMatch(s);
  report(s, c, 1, 'host');
  s.svc.disconnected(c.guest.id);                                                    // 「続ける」の前に切断
  assert.equal(s.svc.getMatch(c.id).state, 'done');
  assert.equal(s.svc.penalties.length, 0);
  const t = setup();
  const o = customMatch(t, false);                                                   // 未対応
  report(t, o, 1, 'host'); report(t, o, 2, 'host');
  assert.equal(t.svc.getMatch(o.id).state, 'done');                                  // 2本先取で終わる（従来どおり）
});

test('プロフィール: カスタムマッチは、フリーとは別に数える', () => {
  const s = setup();
  const c = customMatch(s);
  report(s, c, 1, 'host'); report(s, c, 2, 'guest'); report(s, c, 3, 'host');
  s.svc.leaveMatch(c.guest, c.id);
  const d = s.svc.profileDetail(c.host);
  assert.deepEqual(d.record.custom, { wins: 1, losses: 0, draws: 0 });
  assert.deepEqual(d.record.free, { wins: 0, losses: 0, draws: 0 });
  assert.equal((d.recent[0] as any).mode, 'custom');
});

test('プロフィールに、相手のいまの状態（offline/online/searching/in_match）が入る', () => {
  const online = new Set<string>();
  const svc = new RankService(() => {}, Date.now, { isOnline: (id) => online.has(id) });
  const mk = (n: string) => { const r = svc.register(n); return svc.authenticate(r.token)!; };
  const a = mk('Pa'), b = mk('Pb');
  const presence = (p: typeof a) => svc.profileDetail(p).presence;
  assert.equal(presence(a), 'offline');
  online.add(a.id); online.add(b.id);
  assert.equal(presence(a), 'online');
  svc.joinQueue(a, undefined, { host: '203.0.113.1', port: 1 }, 'free');
  assert.equal(presence(a), 'searching');
  svc.leaveQueue(a.id);
  svc.invite(a, b.id, { host: '203.0.113.1', port: 1 });
  svc.respondInvite(b, a.id, true, { host: '203.0.113.2', port: 2 });
  assert.equal(presence(b), 'in_match');
  assert.equal(presence(a), 'in_match');
});


test('カスタムマッチ: 1本も終わっていなくても、やめられる（Concertoの「対戦終了」）。EFZ を直接閉じても、罰なし・やめた扱い', () => {
  const s = setup();
  const c = customMatch(s);
  s.svc.leaveMatch(c.guest, c.id);
  assert.equal(s.svc.getMatch(c.id).state, 'done');
  assert.equal(s.svc.penalties.length, 0);
  const s2 = setup();
  const c2 = customMatch(s2);
  report(s2, c2, 1, 'host');
  s2.svc.abandon(c2.guest.id, c2.id);                                              // EFZ を直接閉じた（match.abort）
  const m2 = s2.svc.getMatch(c2.id);
  assert.equal(m2.state, 'done');
  assert.equal(s2.svc.penalties.length, 0);
  assert.ok(s2.inbox.get(s2.a.id)!.some((m) => m.type === 'match.result'));        // 相手へも、結果が届く
});

test('Concerto の「中断」(quit)も、EFZ の強制終了(self)も、ペナルティはつかない（保留中）', () => {
  const q = setup(); const m1 = startMatch(q);
  q.svc.abandon(q.a.id, m1.id, true);                     // quit
  assert.equal(q.svc.getMatch(m1.id).state, 'done');
  assert.equal(q.svc.penalties.filter((p) => p.playerId === q.a.id).length, 0);
  const loserRole = m1.host.id === q.a.id ? 'guest' : 'host';
  assert.equal(q.svc.getMatch(m1.id).games.every((g) => g.winner === loserRole), true);   // 中断した側の負け
  const f = setup(); const m2 = startMatch(f);
  f.svc.abandon(f.a.id, m2.id);                           // self（EFZ が終了）
  assert.equal(f.svc.penalties.filter((p) => p.playerId === f.a.id && p.kind === 'disconnect').length, 0);
});

test('中断は、勝ち負けではない: その本は「中断」として載り、レート・戦績は動かない。終わった本の勝敗は、そのまま残る', () => {
  const s = setup(); const m = startMatch(s);
  const gamesBefore = s.a.games, muBefore = s.a.glicko.mu;
  s.svc.abandon(s.a.id, m.id, true);
  assert.equal(s.svc.getMatch(m.id).state, 'done');
  assert.equal(s.svc.getMatch(m.id).games.length, 0);               // 勝敗のついた本は、なし
  assert.equal(s.a.games, gamesBefore); assert.equal(s.a.glicko.mu, muBefore);
  const res = s.inbox.get(s.b.id)!.findLast((x) => x.type === 'match.result')!;
  const gr = res.gameResults as Array<{ gameNo: number; aborted?: boolean }>;
  assert.deepEqual(gr.map((g) => [g.gameNo, !!g.aborted]), [[1, true]]);
  assert.equal(res.won, null);
});

test('totals: 直近24時間の件数は、完了した対戦だけ（辞退・中断は含めない）。24時間より前も含めない', () => {
  const s = setup();
  assert.equal(s.svc.totals().done24h, 0);
  finishMatch(s, 'ranked');                                   // 完了
  assert.deepEqual([s.svc.totals().matches, s.svc.totals().done24h], [1, 1]);
  s.advance(61_000);
  s.svc.joinQueue(s.a, undefined, undefined, 'free'); s.svc.joinQueue(s.b, undefined, undefined, 'free');
  s.svc.tick();                                               // 成立するが、受諾されずに、期限切れ（辞退扱い）
  s.advance(ACCEPT_TIMEOUT_MS + 1_000); s.svc.tick();
  const t = s.svc.totals();
  assert.equal(t.matches, 2, '成立した件数には、数える');
  assert.equal(t.done24h, 1, '辞退（受諾期限切れ）は、24時間の件数に含めない');
  s.advance(25 * 3_600_000);
  assert.equal(s.svc.totals().done24h, 0, '24時間より前の完了は、数えない');
  assert.equal(s.svc.totals().matches, 2);
});

test('接続中の中断: 理由は「通信が切れた／EFZ が終わった（申告）／Concerto で中断」を区別して残し、中断した時刻も残す', () => {
  const run = (act: (s: ReturnType<typeof setup>, m: any) => void) => {
    const s = setup();
    s.svc.joinQueue(s.a); s.svc.joinQueue(s.b); s.svc.tick();
    const id = s.inbox.get(s.a.id)!.findLast((x) => x.type === 'match.found')!.matchId as string;
    s.svc.accept(s.a, id); s.svc.accept(s.b, id);
    const m = s.svc.getMatch(id);
    assert.equal(m.state, 'connecting');
    s.advance(40_000);
    act(s, m);
    return m;
  };
  const m1 = run((s, m) => s.svc.disconnected(m.hostId));
  assert.equal(m1.endReason, 'disconnect_connecting:host'); assert.ok(m1.endedAt && m1.endedAt > m1.foundAt, '中断の時刻が残る');
  const m2 = run((s, m) => s.svc.abandon(m.guestId, m.id));
  assert.equal(m2.endReason, 'abandon_connecting:guest');
  const m3 = run((s, m) => s.svc.abandon(m.hostId, m.id, true));
  assert.equal(m3.endReason, 'quit_connecting:host');
});

test('メンテナンスの予告: stats に出て、メンテナンスに入ると消える。入らなくても、予定の30分後に消える', () => {
  const s = setup();
  assert.equal(s.svc.stats(0).notice, null);
  const at = 1_000_000 + 10 * 60_000;                                // 10分後
  s.svc.setNotice(at, '対戦は、そのあとで再開します', 10);
  assert.deepEqual(s.svc.stats(0).notice, { message: '対戦は、そのあとで再開します', startAt: at, etaMinutes: 10 });
  s.advance(20 * 60_000);                                            // 予定を過ぎても、30分は見せる（遅れているだけかもしれない）
  assert.ok(s.svc.stats(0).notice);
  s.advance(25 * 60_000);                                            // 予定（+10分）から35分たった
  assert.equal(s.svc.stats(0).notice, null);
  const NOW = 1_000_000 + 45 * 60_000;
  // 予告 → メンテナンスに入る: 予告は役目を終える
  s.svc.setNotice(NOW + 60_000, 'もうすぐ');
  assert.ok(s.svc.stats(0).notice);
  s.svc.setMaintenance(true, '更新中', 5);
  assert.equal(s.svc.stats(0).notice, null);
  s.svc.setMaintenance(false);
  assert.equal(s.svc.stats(0).notice, null, 'メンテナンスが終わっても、予告は戻らない');
  // 取り消し・でたらめな値
  s.svc.setNotice(NOW + 60_000, 'x'.repeat(500));
  assert.equal(s.svc.stats(0).notice!.message.length, 200);
  s.svc.setNotice(null);
  assert.equal(s.svc.stats(0).notice, null);
  s.svc.setNotice(Number.NaN, 'x');
  assert.equal(s.svc.stats(0).notice, null);
});

test('切断ログ用の matchBrief: 試合が無ければ空。あれば、試合IDの先頭8文字・段階・役割・経過だけ（個人の情報は含めない）', () => {
  const s = setup();
  assert.equal(s.svc.matchBrief(s.a.id), '');
  s.svc.joinQueue(s.a); s.svc.joinQueue(s.b); s.svc.tick();
  const id = s.inbox.get(s.a.id)!.findLast((x) => x.type === 'match.found')!.matchId as string;
  s.svc.accept(s.a, id); s.svc.accept(s.b, id);
  s.advance(12_000);
  const m = s.svc.getMatch(id);
  const guest = m.guestId === s.a.id ? s.a.id : s.b.id;
  const brief = s.svc.matchBrief(guest);
  assert.match(brief, new RegExp(` match=${id.slice(0, 8)} mstate=connecting role=guest since_found_ms=\\d+`));
  assert.ok(!brief.includes(id), '試合IDの全体は、出さない');
  s.svc.disconnected(guest);
  assert.equal(s.svc.matchBrief(guest), '', '終わった試合は、出さない');
});

test('承諾の待ち時間は、20秒。通知にも、その値が入る（アプリの残り時間の表示は、この値を使う）', () => {
  assert.equal(ACCEPT_TIMEOUT_MS, 20_000);
  const s = setup();
  s.svc.joinQueue(s.a); s.svc.joinQueue(s.b); s.svc.tick();
  const found = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!;
  assert.equal(found.acceptWithinMs, 20_000);
  const id = found.matchId as string;
  s.advance(19_000); s.svc.tick();
  assert.equal(s.svc.getMatch(id).state, 'found', '19秒では、まだ待っている');
  s.advance(2_000); s.svc.tick();
  assert.match(s.svc.getMatch(id).endReason!, /^accept_timeout:/, '20秒をすぎたら、応答なし');
});

test('称号: 対戦で付き、通知に入り、本人が選べる。相手には、選んだものが見える', () => {
  const s = setup();
  assert.deepEqual(s.a.titles, ['rookie', 'beginner', 'fawn', 'char_worry', 'no_mid', 'shallow_chap', 'side_sure', 'vert_sure', 'lever_up', 'veteran_char', 'char_love', 'years_warrior']);   // だれでも選べる称号は、最初から持つ
  assert.equal(s.svc.profile(s.a).title, 'beginner');
  const { id, host, guest } = startMatch(s);
  s.svc.reportGame(host, id, { gameNo: 1, winner: 'host' });
  s.svc.reportGame(guest, id, { gameNo: 1, winner: 'host' });
  // 1本目で、初陣・初勝利（勝った側）／初陣（負けた側）。通知の newTitles に入る
  assert.ok(host.titles.includes('first_game') && host.titles.includes('first_win'));
  assert.ok(guest.titles.includes('first_game') && !guest.titles.includes('first_win'));
  const gr = s.inbox.get(host.id)!.findLast((x) => x.type === 'game.result')!;
  assert.deepEqual([...(gr.newTitles as string[])].sort(), ['first_game', 'first_win']);
  const gr2 = s.inbox.get(guest.id)!.findLast((x) => x.type === 'game.result')!;
  assert.deepEqual(gr2.newTitles, ['first_game']);
  // 表示は、選ばなければ、いちばん高いもの。選べるのは、持っているものだけ
  assert.equal(s.svc.profile(host).title, 'beginner');
  s.svc.setTitle(host, 'first_game');
  assert.equal(s.svc.profile(host).title, 'first_game');
  assert.throws(() => s.svc.setTitle(host, 'dan10'), /持っていない/);
  assert.throws(() => s.svc.setTitle(host, 'nope'), /持っていない/);
  s.svc.setTitle(host, null);
  assert.equal(s.svc.profile(host).title, 'beginner');
  // 歴戦の〇〇使い: キャラは、一覧から選ぶ。選ばない・一覧にない名前は、はじく。表示中だけ、titleChar が出る
  assert.throws(() => s.svc.setTitle(host, 'veteran_char'), /キャラクター/);
  assert.throws(() => s.svc.setTitle(host, 'veteran_char', 'Nobody'), /キャラクター/);
  s.svc.setTitle(host, 'veteran_char', 'Nayuki (Awake)');
  assert.deepEqual([s.svc.profile(host).title, s.svc.profile(host).titleChar], ['veteran_char', 'Nayuki (Awake)']);
  s.svc.setTitle(host, 'char_love', 'Mai');                       // ◯◯love も、同じ仕組み
  assert.deepEqual([s.svc.profile(host).title, s.svc.profile(host).titleChar], ['char_love', 'Mai']);
  assert.throws(() => s.svc.setTitle(host, 'years_warrior'), /年数/);                       // 〇〇年戦士: 年数は、本人が選ぶ
  assert.throws(() => s.svc.setTitle(host, 'years_warrior', null, 0), /年数/);
  assert.throws(() => s.svc.setTitle(host, 'years_warrior', null, 31), /年数/);
  assert.throws(() => s.svc.setTitle(host, 'years_warrior', null, 2.5), /年数/);
  s.svc.setTitle(host, 'years_warrior', null, 12);
  assert.deepEqual([s.svc.profile(host).title, s.svc.profile(host).titleYears, s.svc.profile(host).titleChar], ['years_warrior', 12, null]);
  s.svc.setTitle(host, null);
  assert.equal(s.svc.profile(host).titleChar, null);
  assert.deepEqual(s.svc.profile(host).titles, ['rookie', 'beginner', 'fawn', 'char_worry', 'no_mid', 'shallow_chap', 'side_sure', 'vert_sure', 'lever_up', 'veteran_char', 'char_love', 'years_warrior', 'first_game', 'first_win']);
  s.svc.setTitle(host, 'fawn');                                  // 実績がなくても、選べる
  assert.equal(s.svc.profile(host).title, 'fawn');
});

test('称号: 連勝は、負けると途切れ、勝ち頭は、30試合以上・勝率7割以上', () => {
  const s = setup();
  s.a.glicko.mu = s.b.glicko.mu = 1500;
  const play = (winner: 'a' | 'b') => {
    const { id, host, guest } = startMatch(s, true);
    const w = (winner === 'a' ? s.a : s.b) === host ? 'host' : 'guest';
    for (const no of [1, 2]) { s.svc.reportGame(host, id, { gameNo: no, winner: w }); s.svc.reportGame(guest, id, { gameNo: no, winner: w }); }
    s.advance(60_000);
    s.a.recentOpponents = []; s.b.recentOpponents = [];   // 連戦ブロックを外す
    return id;
  };
  play('a');   // A: 2連勝（2本）
  assert.equal(s.a.streak, 2);
  assert.ok(!s.a.titles.includes('streak3'));
  play('a');   // 4連勝 → 三連勝
  assert.ok(s.a.titles.includes('streak3') && !s.a.titles.includes('streak5'));
  play('a');   // 6連勝 → 五連勝
  assert.ok(s.a.titles.includes('streak5'));
  play('b');   // 負けると、いまの連勝は0。ただし、持った称号は残る
  assert.equal(s.a.streak, 0);
  assert.ok(s.a.titles.includes('streak5') && s.a.titles.includes('certified'));
  assert.equal(s.a.wins, 6);
});

test('playerList: 登録済みの全員を、オンラインの人を先にして並べる', () => {
  const online = new Set<string>();
  const s = setup({ isOnline: (id: string) => online.has(id) });
  const c = s.mk('C');
  online.add(s.b.id);                         // B だけオンライン
  const list = s.svc.playerList();
  assert.equal(list.length, 3);               // ランク未取得（プレイスメント中）の人も出る
  assert.equal(list[0].name, 'B');
  assert.equal(list[0].presence, 'online');
  assert.deepEqual(list.slice(1).map((r) => r.presence), ['offline', 'offline']);
  assert.deepEqual(list.map((r) => r.position), [1, 2, 3]);
  assert.ok(!('token' in list[0]));
  assert.equal(s.svc.playerList(1, 2).length, 1);   // 2件ずつの2ページ目
  void c;
});

test('playerList: アクティブ順。オンラインの人の次は、最後につないだ時刻の新しい順（段位より優先）。記録が無い人は、登録した時刻', () => {
  const online = new Set<string>();
  const s = setup({ isOnline: (id: string) => online.has(id) });
  const c = s.mk('C'), d = s.mk('D'), e = s.mk('E');
  s.a.lastSeenAt = 1_000; s.a.rank = { tier: 9, points: 50 } as any;   // 段位は高いが、いちばん長く来ていない
  s.b.lastSeenAt = 5_000;
  c.lastSeenAt = 9_000;
  d.lastSeenAt = undefined; d.createdAt = 7_000;                       // 記録が無い
  e.lastSeenAt = 2_000; online.add(e.id);                              // オンライン
  assert.deepEqual(s.svc.playerList().map((r) => r.name), ['E', 'C', 'D', 'B', 'A']);
  assert.ok(!('lastSeenAt' in s.svc.playerList()[0]), '時刻そのものは、出さない');
});

test('試合の記録に、各側の接続の経路と版（src / ver）が入る。知らない側は、空', () => {
  const saved: any[] = [];
  const s = setup({ persist: { save: (b: any) => saved.push(b) } });
  s.svc.setClient(s.a.id, { src: 'mod', ver: '0.1.4' });         // B は、経路を名乗らない古いクライアント
  const { m } = startMatch(s);
  const aRole = m.hostId === s.a.id ? 'host' : 'guest';
  const bRole = aRole === 'host' ? 'guest' : 'host';
  assert.deepEqual(m.client?.[aRole], { src: 'mod', ver: '0.1.4' });
  assert.equal(m.client?.[bRole], undefined);
  assert.ok(saved.some((b) => b.match?.id === m.id && b.match.client?.[aRole]?.src === 'mod'), '成立時に、保存に回る');
});

test('運営用の調査: 対戦の履歴・中断の理由の集計・相手が分かる。トークン・接続先は含めない。先頭8文字で引ける', () => {
  const s = setup();
  const r = finishMatch(s);
  const r2 = s.svc.adminLookup(r.host.id);
  assert.equal(r2.status, 'ok');
  const d = (r2 as any).data;
  assert.equal(d.matchCount, 1);
  assert.equal(d.recent[0].matchId, r.id);
  assert.equal(d.recent[0].role, 'host');
  assert.equal(d.recent[0].won, true);
  assert.equal(d.recent[0].opponent.id, r.guest.id);
  assert.equal(d.recent[0].games, 2);
  const g = (s.svc.adminLookup(r.guest.id.slice(0, 8)) as any).data;
  assert.equal(g.recent[0].role, 'guest');
  assert.equal(g.recent[0].won, false);
  const text = JSON.stringify(d);
  assert.ok(!/tokenHash|endpoint/.test(text) && !text.includes(r.host.tokenHash));
  // 中断の理由の集計（理由の先頭の語で数える）
  s.svc.getMatch(r.id).endReason = 'disconnect_connecting:guest';
  assert.deepEqual((s.svc.adminLookup(r.host.id) as any).data.endReasons, { disconnect_connecting: 1 });
  assert.equal(s.svc.adminLookup('short').status, 'not_found');
  assert.equal(s.svc.adminLookup('zzzzzzzz-nothing').status, 'not_found');
});

test('引き継ぎコード: 交換で新しいトークンに替わり、古いトークンは使えない。コードは1回きり・期限あり・再発行で前のものは無効', () => {
  const s = setup();
  const old = s.svc.register('かなで'); const p = s.svc.authenticate(old.token)!;
  const c1 = s.svc.issueClaimCode(p, 'self');
  assert.match(c1.code, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
  assert.equal(c1.expiresAt, 1_000_000 + RankService.CLAIM_TTL_MS);
  // 再発行すると、前のコードは無効
  const c2 = s.svc.issueClaimCode(p, 'self');
  assert.throws(() => s.svc.redeemClaimCode(c1.code), /引き継ぎコード/);
  // 小文字・ハイフンなし・前後の空白でも通る
  const r = s.svc.redeemClaimCode(`  ${c2.code.replace('-', '').toLowerCase()} `);
  assert.equal(r.id, p.id); assert.equal(r.name, 'かなで');
  assert.notEqual(r.token, old.token);
  assert.equal(s.svc.authenticate(old.token), undefined, '古いトークンは使えない');
  assert.equal(s.svc.authenticate(r.token)!.id, p.id, '新しいトークンで入れる');
  assert.throws(() => s.svc.redeemClaimCode(c2.code), /引き継ぎコード/, '1回きり');
  // 期限切れ
  const c3 = s.svc.issueClaimCode(s.svc.authenticate(r.token)!, 'admin');
  s.advance(RankService.CLAIM_TTL_MS + 1);
  assert.throws(() => s.svc.redeemClaimCode(c3.code), /期限/, '期限が切れたら使えない');
  assert.throws(() => s.svc.redeemClaimCode('AAAAA-AAAAA'), /引き継ぎコード/, '知らないコード');
  assert.throws(() => s.svc.redeemClaimCode('short'), /引き継ぎコード/);
});

test('引き継ぎコード: 本人の発行は1時間に5回まで（運営の発行は制限しない）', () => {
  const s = setup();
  for (let i = 0; i < 5; i++) s.svc.issueClaimCode(s.a, 'self');
  assert.throws(() => s.svc.issueClaimCode(s.a, 'self'), /多すぎます/);
  s.svc.issueClaimCode(s.a, 'admin');
  s.advance(3_600_001);
  s.svc.issueClaimCode(s.a, 'self');
});

test('空のアカウントの掃除: 候補は、空・登録から一定日数・つながっていない・引き継ぎコードが無い人だけ。消すのは指定したものだけ', () => {
  const online = new Set<string>();
  const s = setup({ isOnline: (id: string) => online.has(id) });
  const DAY = 86_400_000;
  const empty = s.mk('空っぽ');                  // 空で、古い
  const fresh = (() => { s.advance(20 * DAY); return s.mk('新しい'); })();   // 空だが、登録したばかり
  const withClaim = s.mk('コードあり'); s.advance(0);
  const live = s.mk('接続中');
  const r = finishMatch(s);                       // A と B は対戦した
  s.advance(20 * DAY);
  s.svc.issueClaimCode(withClaim, 'admin');
  online.add(live.id);
  const ids = (minAgeDays: number) => s.svc.emptyAccounts(minAgeDays * DAY).map((p) => p.id);
  const c14 = ids(14);
  assert.ok(c14.includes(empty.id), '空で古い');
  assert.ok(!c14.includes(r.host.id) && !c14.includes(r.guest.id), '対戦した人は、候補にならない');
  assert.ok(!c14.includes(withClaim.id), '有効な引き継ぎコードがある人は、候補にならない');
  assert.ok(!c14.includes(live.id), 'つながっている人は、候補にならない');
  assert.ok(!ids(30).includes(fresh.id) && ids(0).includes(fresh.id), '登録からの日数で絞れる');
  // 消す: 空のものだけ。対戦した人・つながっている人・コードのある人は、理由つきで飛ばす
  const res = s.svc.removeEmptyAccounts([empty.id, r.host.id, live.id, withClaim.id, 'zzzzzzzz-none']);
  assert.deepEqual(res.deleted, [empty.id]);
  assert.deepEqual(res.skipped.map((x) => x.reason).sort(), ['claim_code', 'not_empty', 'not_found', 'online'].sort());
  assert.equal(s.svc.players.get(empty.id), undefined);
  assert.equal(s.svc.players.has(r.host.id), true, '対戦した人は、残る');
});

test('最終接続時刻: つないだとき・切れたときに記録する。つないだときの記録は1分に1回まで。掃除の候補は、最後につないでからの日数で決まる', () => {
  const s = setup();
  const DAY = 86_400_000;
  const p = s.mk('つなぐ人'); const q = s.mk('つながない人');
  assert.equal(p.lastSeenAt, undefined, '記録を始める前は、未設定');
  s.advance(20 * DAY);
  assert.ok(s.svc.emptyAccounts(14 * DAY).some((x) => x.id === p.id), '記録が無ければ、登録からの日数');
  const t0 = 1_000_000 + 20 * DAY;
  s.svc.markSeen(p.id);
  assert.equal(p.lastSeenAt, t0);
  s.advance(30_000); s.svc.markSeen(p.id);
  assert.equal(p.lastSeenAt, t0, '1分以内のつなぎ直しは、書かない');
  s.advance(1_000); s.svc.markSeen(p.id, true);
  assert.equal(p.lastSeenAt, t0 + 31_000, '切れたときは、必ず書く');
  const ids = s.svc.emptyAccounts(14 * DAY).map((x) => x.id);
  assert.ok(!ids.includes(p.id), '最近つないだ人は、候補にならない');
  assert.ok(ids.includes(q.id), 'つないでいない人は、候補のまま');
  assert.equal((s.svc.adminLookup(p.id) as any).data.player.lastSeenAt, p.lastSeenAt);
});

test('無効化: 認証を断る・一覧とランキングから外す・待機を外す・対戦中は無効化しない・有効に戻せる・引き継ぎはできない', () => {
  const s = setup();
  const reg = s.svc.register('止める人'); const p = s.svc.authenticate(reg.token)!;
  assert.ok(s.svc.playerList().some((x: any) => x.id === p.id));
  s.svc.joinQueue(p);
  s.svc.setDisabled(p, true);
  assert.equal(s.svc.authenticate(reg.token), undefined, '認証を断る');
  assert.equal(s.svc.isDisabledToken(reg.token), true, '理由が分かる');
  assert.equal(s.svc.isDisabledToken('unknown-token'), false);
  assert.ok(!s.svc.playerList().some((x: any) => x.id === p.id), '一覧から外れる');
  assert.ok(!s.svc.leaderboard().some((x: any) => x.id === p.id));
  assert.equal(s.svc.publicRanking().placement, 2, '認定中の人数からも外れる（A・B の2人）');
  // 引き継ぎはできない（先に有効に戻す）
  const code = s.svc.issueClaimCode(p, 'admin');
  assert.throws(() => s.svc.redeemClaimCode(code.code), /引き継ぎコード/);
  s.svc.setDisabled(p, false);
  assert.equal(s.svc.authenticate(reg.token)!.id, p.id, '戻せる');
  assert.ok(s.svc.playerList().some((x: any) => x.id === p.id));
  // 対戦中は無効化しない
  const r = startMatch(s);
  assert.throws(() => s.svc.setDisabled(r.host, true), /対戦中/);
  // 空のアカウントの一括無効化: 空のものだけ
  const e = s.svc.register('空'); const ep = s.svc.authenticate(e.token)!;
  const res = s.svc.disableEmptyAccounts([ep.id, r.host.id, ep.id]);
  assert.deepEqual(res.disabled, [ep.id]);
  assert.deepEqual(res.skipped.map((x) => x.reason).sort(), ['already_disabled', 'not_empty'].sort());
});

test('称号: 全段位の称号は「その段位以上」で付く。EFZ PRO は、十段でランキング10位以内のときだけ（対戦していない人にも付く）', () => {
  const s = setup();
  const play = (winner: 'a' | 'b') => {
    const { id, host, guest } = startMatch(s, true);
    const w = (winner === 'a' ? s.a : s.b) === host ? 'host' : 'guest';
    for (const no of [1, 2]) { s.svc.reportGame(host, id, { gameNo: no, winner: w }); s.svc.reportGame(guest, id, { gameNo: no, winner: w }); }
    s.advance(60_000);
    s.a.recentOpponents = []; s.b.recentOpponents = [];
  };
  // 十段でポイントが上の人を10人（対戦しない）。A = 十段で11位、B = 三段
  const others = Array.from({ length: 10 }, (_, i) => { const p = s.mk('O' + i); p.rank = { tier: 19, points: 900 - i }; p.games = 10; return p; });
  s.a.rank = { tier: 19, points: 60 }; s.a.games = 10;
  s.b.rank = { tier: 12, points: 50 }; s.b.games = 10;
  play('a');   // A が勝つ: 十段のまま、11位のまま（負けた B は、降格することがあるので、初段までを見る）
  assert.ok(s.b.titles.includes('kyu10') && s.b.titles.includes('kyu1') && s.b.titles.includes('dan1') && !s.b.titles.includes('dan5'));
  assert.ok(s.a.rank!.tier === 19 && s.a.titles.includes('dan10') && s.a.titles.includes('dan9'));
  assert.ok(!s.a.titles.includes('efz_pro'), '十段でも、11位なら付かない');
  assert.ok(others.every((p) => p.titles.includes('efz_pro')), '対戦していない10位以内（十段）にも付く');
  assert.ok(!s.b.titles.includes('efz_pro'));
  // 10位の人が止められて、A が10位に入る
  others[9].disabledAt = 1;
  play('a');
  assert.ok(s.a.rank!.tier >= 19 && s.a.titles.includes('efz_pro'), '十段以上で10位以内になったら付く');   // 2勝目で、十段の上に昇格することがある
  // 10位以内でなくなっても、持った称号は残る
  others[9].disabledAt = null as any;
  play('b');
  assert.ok(s.a.titles.includes('efz_pro'));
});

test('ホストの待ち受けに失敗した人は、24時間、ゲスト側に回す（host_listener_port_mismatch_*）', () => {
  const s = setup();
  const pair = () => {
    s.advance(10 * 60_000);   // 同じ相手の待ち時間を越える
    s.a.recentOpponents = []; s.b.recentOpponents = [];
    s.a.glicko.mu = s.b.glicko.mu = 1500;
    s.svc.joinQueue(s.a); s.svc.joinQueue(s.b); s.svc.tick();
    const id = s.inbox.get(s.a.id)!.findLast((m) => m.type === 'match.found')!.matchId as string;
    s.svc.accept(s.a, id); s.svc.accept(s.b, id);
    return s.svc.getMatch(id);
  };
  const first = pair();
  const bad = first.hostId;                         // この人が、ホストで待ち受けに失敗した
  s.svc.abandon(bad, first.id, false, 'host_listener_port_mismatch_22223');
  for (let i = 0; i < 12; i++) {                    // 以後は、必ずゲスト
    const m = pair();
    assert.equal(m.guestId, bad, `${i + 1}回目もゲスト`);
    s.svc.abandon(m.hostId, m.id, false, 'link_failed_host');   // ほかの理由は、対象外（相手はホストのまま）
  }
  s.advance(24 * 60 * 60_000);                      // 24時間たつと、元に戻る（どちらにもなる）
  const roles = new Set<string>();
  for (let i = 0; i < 40; i++) { const m = pair(); roles.add(m.hostId === bad ? 'host' : 'guest'); s.svc.abandon(m.guestId, m.id); }
  assert.ok(roles.has('host'), '期限のあとは、またホストにもなる');
});
