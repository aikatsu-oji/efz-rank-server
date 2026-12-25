import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StatsHistory, MAX_HOURS } from '../src/history.ts';
import { Persister, pgliteDb } from '../src/db.ts';

const S = (t: number, online: number) => ({ t, online, ranked: 0, free: 0, playing: 0 });

test('履歴: 期間で切る。上限（7日）を超える指定は、7日に切る。古い記録はメモリから落ちる', () => {
  let now = 1_000_000_000_000;
  const h = new StatsHistory(() => now);
  for (let i = 9; i >= 0; i--) h.add(S(now - i * 3_600_000, i));       // 9時間前 → いま（古い順に入れる）
  assert.equal(h.query(5).length, 6);                                   // 5時間前も含む（0〜5）
  assert.equal(h.query(0).length, 2, '最小は1時間');
  assert.equal(h.query(99999).length, 10);
  assert.equal(h.query(NaN).length, 10, '不正な値は、既定の48時間');
  h.add(S(now - 5, 99));                                                // 時計が戻った記録は、無視する
  assert.equal(h.query(48).length, 10);
  now += (MAX_HOURS + 30) * 3_600_000;
  h.add(S(now, 1));
  assert.equal(h.query(MAX_HOURS).length, 1, '古い記録は、消えている');
});

test('DB: 人数の記録が、再起動後も残る。90日より古い記録は、書くついでに消える', async () => {
  const db = await pgliteDb();
  const p = new Persister(db);
  await p.migrate();
  const base = Date.now();
  p.save({ sample: S(base - 100 * 24 * 3_600_000, 3) });                // 100日前
  p.save({ sample: S(base - 60_000, 4) });
  p.save({ sample: S(base, 5) });
  p.save({ sample: S(base, 6) });                                        // 同じ時刻は、無視（重複しない）
  await p.flush();
  const rows = await p.loadSamples(0);
  assert.deepEqual(rows.map((r) => r.online), [4, 5], '100日前の分は消え、同時刻の重複は入らない');
  assert.deepEqual((await p.loadSamples(base - 1000)).map((r) => r.online), [5]);
});
