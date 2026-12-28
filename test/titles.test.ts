import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog, DEFAULT_CHARS, DEFAULT_ROWS, effectiveTitle, newlyEarned, normalize, ruleHolds, type TitleRow } from '../src/titles.ts';
import { TIER_COUNT, tierName } from '../src/rank.ts';

const FREE5 = ['rookie', 'beginner', 'fawn', 'char_worry', 'no_mid', 'shallow_chap', 'side_sure', 'vert_sure', 'lever_up', 'veteran_char', 'char_love', 'years_warrior'];   // 最初から持つもの
const base = { rankedGames: 0, rankedWins: 0, freeGames: 0, freeWins: 0, streak: 0, rank: null };

test('称号: 条件ごとに付く', () => {
  assert.deepEqual(newlyEarned([], base), ['rookie', 'beginner', 'fawn', 'char_worry', 'no_mid', 'shallow_chap', 'side_sure', 'vert_sure', 'lever_up', 'veteran_char', 'char_love', 'years_warrior']);
  assert.deepEqual(newlyEarned(FREE5, { ...base, rankedGames: 1 }), ['first_game']);
  assert.ok(newlyEarned(FREE5, { ...base, freeGames: 1, freeWins: 1 }).includes('first_win'));
  assert.ok(newlyEarned(FREE5, { ...base, rankedGames: 50 }).includes('regular'));
  assert.ok(!newlyEarned(FREE5, { ...base, rankedGames: 49 }).includes('regular'));
  assert.ok(newlyEarned(FREE5, { ...base, streak: 3 }).includes('streak3'));
  assert.ok(!newlyEarned(FREE5, { ...base, streak: 3 }).includes('streak5'));
  assert.ok(newlyEarned(FREE5, { ...base, rank: { tier: 10 } }).includes('dan1'));      // 初段
  assert.ok(!newlyEarned(FREE5, { ...base, rank: { tier: 9 } }).includes('dan1'));      // 1級
  assert.ok(newlyEarned(FREE5, { ...base, rank: { tier: 14 } }).includes('dan5'));      // 五段
  assert.ok(newlyEarned(FREE5, { ...base, rank: { tier: 19 } }).includes('dan10'));     // 十段
  // 全段位（10級〜十段）の称号。条件は「その段位以上」: 三段（tier 12）なら、10級〜1級と、初段〜三段の13個。四段より上は、付かない
  { const got = newlyEarned(FREE5, { ...base, rank: { tier: 12 } }).filter((t) => /^(kyu|dan)\d+$/.test(t));
    assert.equal(got.length, 13); assert.ok(got.includes('kyu10') && got.includes('kyu1') && got.includes('dan3')); assert.ok(!got.includes('dan4')); }
  assert.equal(newlyEarned(FREE5, { ...base, rank: null }).filter((t) => /^(kyu|dan)\d+$/.test(t)).length, 0);   // 認定戦中は、どれも付かない
  assert.equal(DEFAULT_ROWS.filter((t) => /^(kyu|dan)\d+$/.test(t.id)).length, 20);
  // 十段の上の 3 段（皆伝・極・永遠）: 十段では付かず、その段位以上で付く
  { const at = (tier: number) => newlyEarned(FREE5, { ...base, rank: { tier } }).filter((t) => t.startsWith('upper'));
    assert.deepEqual([19, 20, 21, 22].map(at), [[], ['upper1'], ['upper1', 'upper2'], ['upper1', 'upper2', 'upper3']]); }
  // 段・級の称号の名前は、段位そのものの名前（初段・10級など）と重ならない
  for (const t of DEFAULT_ROWS) if (/^(kyu|dan|upper)\d+$/.test(t.id)) assert.ok(!Array.from({ length: TIER_COUNT }, (_, i) => tierName(i)).includes(t.nameJa), t.id);
  // EFZ PRO: 十段で、ランキング10位以内のときだけ
  assert.ok(newlyEarned(FREE5, { ...base, rank: { tier: 19 }, position: 1 }).includes('efz_pro'));
  assert.ok(newlyEarned(FREE5, { ...base, rank: { tier: 19 }, position: 10 }).includes('efz_pro'));
  assert.ok(!newlyEarned(FREE5, { ...base, rank: { tier: 19 }, position: 11 }).includes('efz_pro'));   // 十段でも、11位なら付かない
  assert.ok(!newlyEarned(FREE5, { ...base, rank: { tier: 19 }, position: 0 }).includes('efz_pro'));
  assert.ok(!newlyEarned(FREE5, { ...base, rank: { tier: 19 } }).includes('efz_pro'));
  assert.ok(!newlyEarned(FREE5, { ...base, rank: { tier: 18 }, position: 1 }).includes('efz_pro'));    // 1位でも、九段なら付かない
  assert.ok(newlyEarned(FREE5, { ...base, rankedGames: 30, rankedWins: 21 }).includes('top_winner'));
  assert.ok(!newlyEarned(FREE5, { ...base, rankedGames: 30, rankedWins: 20 }).includes('top_winner'));
});

test('称号: 持っているものは、重ねて付かない。表示は、選んだもの。なければ、いちばん高いもの', () => {
  assert.deepEqual(newlyEarned([...FREE5, 'first_game'], { ...base, rankedGames: 1 }), []);
  assert.equal(effectiveTitle(['rookie', 'first_game', 'regular'], null), 'beginner');      // 選んでいなければ、初心者
  assert.equal(effectiveTitle(['rookie', 'first_game', 'regular'], 'first_game'), 'first_game');
  assert.equal(effectiveTitle(['rookie', 'beginner'], 'beginner'), 'beginner');
  assert.equal(effectiveTitle(['rookie'], 'dan10'), 'beginner');                                 // 持っていないものは、選べない
  assert.deepEqual(normalize(['regular', 'rookie', 'zzz', 'rookie']), ['rookie', 'regular']);
  assert.equal(new Set(DEFAULT_ROWS.map((t) => t.id)).size, DEFAULT_ROWS.length);
});

const row = (id: string, sort: number, over: Partial<TitleRow> = {}): TitleRow =>
  ({ id, sort, kind: 'achievement', param: null, rule: null, nameJa: id, nameEn: id, enabled: true, ...over });

test('カタログ: 条件(JSON)で判定する。指標が未知なら、付かない。min_games と、無効な称号', () => {
  assert.equal(ruleHolds({ metric: 'total_games', op: '>=', value: 3 }, { ...base, rankedGames: 2, freeGames: 1 }), true);
  assert.equal(ruleHolds({ metric: 'tier', op: '>=', value: 0 }, base), false);                       // 認定戦中は tier = -1
  assert.equal(ruleHolds({ metric: 'nope', op: '>=', value: 0 }, base), false);                       // 知らない指標
  assert.equal(ruleHolds({ metric: 'ranked_win_rate', op: '>=', value: 0.5, min_games: 10 }, { ...base, rankedGames: 9, rankedWins: 9 }), false);
  assert.equal(ruleHolds(null, base), true);
  const c = new Catalog([row('a', 10), row('b', 20, { rule: { metric: 'streak', op: '>=', value: 2 } }), row('old', 30, { enabled: false })], DEFAULT_CHARS);
  assert.deepEqual(c.newlyEarned([], { ...base, streak: 2 }), ['a', 'b']);                            // 無効な 'old' は、付かない
  assert.equal(c.effective(['a', 'old'], 'old'), 'beginner');                                          // 無効（消された）称号を選んでいても、初心者に戻る
  assert.equal(c.effective(['a', 'b'], 'b'), 'b');
  assert.equal(c.effective(['a', 'b'], null), 'beginner');                                            // 選んでいなければ、初心者（その行が無くても、既定の id）
  assert.deepEqual(c.normalize(['b', 'zzz', 'a']), ['a', 'b']);
  assert.equal(c.toPublic().titles.length, 2);                                                         // GET /titles には、有効なものだけ
  const v1 = c.toPublic().version;
  const onlyRank = new Catalog([row('a', 10)], DEFAULT_CHARS, [{ tier: 21, lang: 'ja', fileId: '1Rank21_file_id_0123456789' }]).toPublic() as any;
  assert.deepEqual(onlyRank.ranks, [{ tier: 21, image: { ja: '1Rank21_file_id_0123456789' } }]);
  assert.ok(onlyRank.imageUrl.includes('{fileId}'), '段位の画像だけでも、imageUrl は付く');
  assert.notEqual(onlyRank.version, new Catalog([row('a', 10)], DEFAULT_CHARS).toPublic().version);
  assert.notEqual(new Catalog([row('a', 10)], DEFAULT_CHARS).toPublic().version, v1);                  // 中身が変わると、版が変わる
});
