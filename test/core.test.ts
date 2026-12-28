import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INITIAL, update, inflateRd } from '../src/glicko2.ts';
import { applyMatchResult, placementRank, tierName } from '../src/rank.ts';
import { findPairs, type QueueEntry } from '../src/matchmaker.ts';
import { reconcile } from '../src/reconcile.ts';

test('Glicko-2: Glickman論文の例', () => {
  // 論文: 1500/200/0.06 vs 1400/30 勝ち → 新RDは約151.5, ratingは1500より上
  const r = update({ mu: 1500, rd: 200, vol: 0.06 }, { mu: 1400, rd: 30, vol: 0.06 }, 1);
  assert.ok(r.mu > 1500);
  assert.ok(Math.abs(r.rd - 175) < 30 && r.rd < 200);
  const loser = update(INITIAL, { ...INITIAL }, 0);
  assert.ok(loser.mu < 1500 && loser.rd < 350);
});

test('Glicko-2: 30日休むとRDが350まで戻る', () => {
  assert.equal(Math.round(inflateRd({ mu: 1500, rd: 50, vol: 0.06 }, 30).rd), 350);
  assert.equal(inflateRd({ mu: 1500, rd: 80, vol: 0.06 }, 0).rd, 80);
});

test('段位: 20段階・級位は降格なし・段位は降格あり', () => {
  assert.equal(tierName(0), '10級');
  assert.equal(tierName(9), '1級');
  assert.equal(tierName(10), '初段');
  assert.equal(tierName(19), '十段');
  assert.equal(tierName(20), '皆伝'); assert.equal(tierName(21), '極'); assert.equal(tierName(22), '永遠');   // 十段の上
  assert.deepEqual(applyMatchResult({ tier: 3, points: 5 }, 1300, false), { tier: 3, points: 0 });
  const d = applyMatchResult({ tier: 10, points: 5 }, 1750, false);
  assert.equal(d.tier, 9);
  const up = applyMatchResult({ tier: 2, points: 90 }, 1200, true);
  // 十段以上: 勝ち +6・負け -34 の固定（勝率 85% で釣り合う）。MMR にはよらない。十段から昇格でき、いちばん上は 99 で止まる。上の段位も降格あり
  assert.deepEqual(applyMatchResult({ tier: 19, points: 50 }, 1500, true), { tier: 19, points: 56 });
  assert.deepEqual(applyMatchResult({ tier: 19, points: 50 }, 3000, false), { tier: 19, points: 16 });
  assert.deepEqual(applyMatchResult({ tier: 19, points: 95 }, 2425, true), { tier: 20, points: 1 });
  assert.deepEqual(applyMatchResult({ tier: 22, points: 95 }, 2650, true), { tier: 22, points: 99 });
  assert.deepEqual(applyMatchResult({ tier: 20, points: 5 }, 2500, false), { tier: 19, points: 71 });
  assert.equal(applyMatchResult({ tier: 18, points: 50 }, 2350, true).points, 70);   // 九段までは、いままでどおり
  assert.equal(up.tier, 3);
  assert.ok(placementRank(3000).tier <= 12);
  assert.equal(placementRank(900).tier, 0);
});

const e = (id: string, mu: number, joinedAt = 0, recent: string[] = []): QueueEntry => ({ playerId: id, mu, joinedAt, recentOpponents: recent });

test('マッチング: 初期±100、10秒ごとに±50、上限±400', () => {
  assert.equal(findPairs([e('a', 1500), e('b', 1650)], 0).length, 0);
  assert.equal(findPairs([e('a', 1500), e('b', 1650)], 10_000).length, 1); // ±150
  assert.equal(findPairs([e('a', 1500), e('b', 2000)], 59_000).length, 0); // 上限±400（1分未満）
  assert.equal(findPairs([e('a', 1500), e('b', 1900)], 600_000).length, 1);
});

test('マッチング: 人が少ないときは、長く待つと、直近の相手やレート差があっても当てる', () => {
  // 2人だけ。直前に対戦した相手でも、30秒待てば当たる（30秒未満は避ける）
  assert.equal(findPairs([e('a', 1500, 0, ['b']), e('b', 1500)], 29_000).length, 0);
  assert.equal(findPairs([e('a', 1500, 0, ['b']), e('b', 1500, 0, ['a'])], 30_000).length, 1);
  // 待ちが長い方を基準にする（片方が新しく入ってきても、もう片方が30秒待っていれば当たる）
  assert.equal(findPairs([e('a', 1500, 0, ['b']), e('b', 1500, 40_000, ['a'])], 40_500).length, 1);
  // レート差は、1分待つと問わない（上限±400を超えていても当たる）
  assert.equal(findPairs([e('a', 1500), e('b', 2300)], 59_000).length, 0);
  assert.equal(findPairs([e('a', 1500), e('b', 2300)], 60_000).length, 1);
  // 30秒未満は、他に相手がいれば、直近の相手より、そちらを選ぶ
  const p = findPairs([e('a', 1500, 0, ['b']), e('b', 1500), e('c', 1560)], 29_000);
  assert.deepEqual([p[0].host.playerId, p[0].guest.playerId].sort(), ['a', 'c']);
});

test('マッチング: 直近3人は避け、近い相手を優先', () => {
  assert.equal(findPairs([e('a', 1500, 0, ['b']), e('b', 1500)], 0).length, 0);
  const p = findPairs([e('a', 1500), e('b', 1590), e('c', 1510)], 0);
  assert.equal(p.length, 1);
  assert.deepEqual([p[0].host.playerId, p[0].guest.playerId].sort(), ['a', 'c']);
});

test('マッチング: NATが緩い方がホスト', () => {
  const [p] = findPairs([{ ...e('a', 1500), natScore: 2 }, { ...e('b', 1500), natScore: 1 }], 0);
  assert.equal(p.host.playerId, 'b');
});

test('照合: 一致/食い違い/片方のみ60秒', () => {
  const r = (winner: 'host' | 'guest', receivedAt = 0) => ({ winner, receivedAt });
  assert.equal(reconcile(r('host'), r('host'), 0).kind, 'confirmed');
  assert.equal(reconcile(r('host'), r('guest'), 0).kind, 'disputed');
  assert.equal(reconcile(r('host'), undefined, 59_000).kind, 'waiting');
  const v = reconcile(undefined, r('guest'), 60_000);
  assert.deepEqual(v, { kind: 'confirmed_single', winner: 'guest', missing: 'host' });
});
