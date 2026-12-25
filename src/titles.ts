// 称号。実績で自動的に付く（一度付いたら、ずっと持つ）。本人が、持っている中から、表示する1つを選ぶ。
// 称号の一覧（カタログ）は、データベース（titles / characters）にある。ここにあるのは、
//  - 一覧が無いとき（試験・DB 未設定）と、最初に DB へ入れる種（DEFAULT_ROWS / DEFAULT_CHARS）
//  - 条件（rule）の判定
// 並びは sort の小さい順（低い→高い）。選んでいないときの表示は、「初心者」。
// サーバーは「番号（id）」を返し、名前は、アプリが（GET /titles で取って、または、同梱の一覧から）出す。

export interface TitleStats {
  rankedGames: number;
  rankedWins: number;
  freeGames: number;
  freeWins: number;
  streak: number;                      // ランク戦の、いまの連勝（1本ごと）
  rank: { tier: number } | null;       // null = 認定戦中
  position?: number;                   // ランキングの順位（1 = 1位。段位 → ポイント → レートの順。認定戦中・停止中の人は、数えない。順位が無ければ 0）
}

/** 条件: 「指標 op 値」。min_games があれば、ランク戦が、その本数以上のときだけ、判定する。rule が null なら、いつでも付く */
export interface TitleRule {
  metric: string;
  op: '>=' | '>' | '<=' | '<' | '==';
  value: number;
  min_games?: number;
}

export interface TitleRow {
  id: string;
  sort: number;
  kind: 'achievement' | 'free';        // free = 実績に関係なく、だれでも選べる
  param: 'char' | 'years' | null;      // 〇〇に入れるもの（キャラクター／年数）。本人が選ぶ
  rule: TitleRule | null;
  nameJa: string;                      // 〇〇のある称号は、%s（キャラ・年数）
  nameEn: string;
  enabled: boolean;                    // false = 新しくは付かず、選べない（持っている人の記録は、残る）
}

export interface CharRow { id: string; nameJa: string; nameEn: string; sort: number }

export const MAX_YEARS = 30;
export const DEFAULT_TITLE = 'beginner';

/** 指標。ここに無い指標を使った条件は、付かない（指標を足すときは、サーバーの更新が要る） */
const METRICS: Record<string, (s: TitleStats) => number> = {
  ranked_games: (s) => s.rankedGames,
  ranked_wins: (s) => s.rankedWins,
  free_games: (s) => s.freeGames,
  free_wins: (s) => s.freeWins,
  total_games: (s) => s.rankedGames + s.freeGames,
  total_wins: (s) => s.rankedWins + s.freeWins,
  streak: (s) => s.streak,
  tier: (s) => (s.rank ? s.rank.tier : -1),          // 認定戦中は -1。10級=0、初段=10、十段=19
  ranked_win_rate: (s) => (s.rankedGames > 0 ? s.rankedWins / s.rankedGames : 0),
  dan10_top10: (s) => (s.rank && s.rank.tier >= 19 && typeof s.position === 'number' && s.position >= 1 && s.position <= 10 ? 1 : 0),   // 十段で、ランキング10位以内
};

export function ruleHolds(rule: TitleRule | null, s: TitleStats): boolean {
  if (rule == null) return true;
  const f = METRICS[rule.metric];
  if (!f) return false;
  if (typeof rule.min_games === 'number' && s.rankedGames < rule.min_games) return false;
  const v = f(s);
  switch (rule.op) {
    case '>=': return v >= rule.value;
    case '>': return v > rule.value;
    case '<=': return v <= rule.value;
    case '<': return v < rule.value;
    case '==': return v === rule.value;
    default: return false;
  }
}

export class Catalog {
  readonly rows: readonly TitleRow[];
  readonly chars: readonly CharRow[];
  private byId: Map<string, TitleRow>;
  private order: Map<string, number>;
  private charIds: Set<string>;

  constructor(rows: readonly TitleRow[], chars: readonly CharRow[]) {
    this.rows = [...rows].sort((a, b) => a.sort - b.sort);
    this.chars = [...chars].sort((a, b) => a.sort - b.sort);
    this.byId = new Map(this.rows.map((r) => [r.id, r]));
    this.order = new Map(this.rows.map((r, i) => [r.id, i]));
    this.charIds = new Set(this.chars.map((c) => c.id));
  }

  /** 選べる称号か（カタログにあり、有効） */
  has(id: string): boolean { return !!this.byId.get(id)?.enabled; }
  param(id: string): 'char' | 'years' | null { return this.byId.get(id)?.param ?? null; }
  isChar(c: string): boolean { return this.charIds.has(c); }

  /** 条件を満たしているのに、まだ持っていない称号（新しく付いたもの）。無効な称号は、付かない */
  newlyEarned(have: readonly string[], s: TitleStats): string[] {
    const owned = new Set(have);
    return this.rows.filter((t) => t.enabled && !owned.has(t.id) && ruleHolds(t.rule, s)).map((t) => t.id);
  }

  /** 持っている称号を、並びの順にそろえ、カタログに無い id は捨てる */
  normalize(ids: readonly string[]): string[] {
    return [...new Set(ids)].filter((id) => this.order.has(id)).sort((a, b) => this.order.get(a)! - this.order.get(b)!);
  }

  /** 表示する称号: 本人の選択（持っていて、有効なとき）。なければ、「初心者」 */
  effective(have: readonly string[], selected: string | null | undefined): string {
    return selected && have.includes(selected) && this.has(selected) ? selected : DEFAULT_TITLE;
  }

  /** GET /titles の中身。名前の表と、〇〇に入れられるもの。version は、中身が変わると変わる */
  toPublic() {
    const titles = this.rows.filter((r) => r.enabled).map((r) => ({
      id: r.id, sort: r.sort, kind: r.kind, param: r.param, name: { ja: r.nameJa, en: r.nameEn },
    }));
    const characters = this.chars.map((c) => ({ id: c.id, name: { ja: c.nameJa, en: c.nameEn } }));
    const body = { titles, characters, maxYears: MAX_YEARS };
    return { version: shortHash(JSON.stringify(body)), ...body };
  }
}

function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

const r = (id: string, sort: number, kind: TitleRow['kind'], nameJa: string, nameEn: string, rule: TitleRule | null = null, param: TitleRow['param'] = null): TitleRow =>
  ({ id, sort, kind, param, rule, nameJa, nameEn, enabled: true });
const ge = (metric: string, value: number, min_games?: number): TitleRule => ({ metric, op: '>=', value, ...(min_games === undefined ? {} : { min_games }) });

/** 段位の称号は、全段位（10級〜十段）。条件は「その段位以上」なので、上の段位の人は、下の段位の称号も持つ。
 * 最初に DB へ入れる種。DB に行があれば、そちらが優先（上書きしない）。並びは、sort 順 */
export const DEFAULT_ROWS: readonly TitleRow[] = [
  r('rookie', 10, 'achievement', '新人', 'Rookie'),
  r('beginner', 20, 'free', '初心者', 'Beginner'),
  r('fawn', 30, 'free', '生まれたての子鹿', 'Newborn Fawn'),
  r('char_worry', 40, 'free', 'キャラ悩み中', 'Undecided on a Character'),
  r('no_mid', 50, 'free', '中段たてません', 'No Mid Attacks'),
  r('shallow_chap', 60, 'free', '浅チャプ勢', 'Shallow Chap Player'),
  r('side_sure', 62, 'free', '横自信あり', 'Confident Sideways'),
  r('vert_sure', 64, 'free', '縦自信あり', 'Confident Vertical'),
  r('lever_up', 66, 'free', '常にレバーは上', 'Lever Always Up'),
  r('veteran_char', 70, 'free', '歴戦の%s使い', 'Veteran %s Player', null, 'char'),
  r('char_love', 80, 'free', '%slove', '%s love', null, 'char'),
  r('years_warrior', 90, 'free', '%s年戦士', '%s-Year Veteran', null, 'years'),
  r('first_game', 100, 'achievement', '初陣', 'First Battle', ge('total_games', 1)),
  r('first_win', 110, 'achievement', '初勝利', 'First Win', ge('total_wins', 1)),
  r('free_fan', 120, 'achievement', 'フリー好き', 'Free Match Fan', ge('free_games', 30)),
  r('regular', 130, 'achievement', '常連', 'Regular', ge('total_games', 50)),
  r('veteran', 140, 'achievement', '百戦錬磨', 'Veteran', ge('total_games', 100)),
  r('certified', 150, 'achievement', '認定ずみ', 'Certified', ge('tier', 0)),
  r('kyu10', 151, 'achievement', '10級', '10th Kyu', ge('tier', 0)),
  r('streak3', 160, 'achievement', '三連勝', '3 Win Streak', ge('streak', 3)),
  r('streak5', 170, 'achievement', '五連勝', '5 Win Streak', ge('streak', 5)),
  r('kyu9', 171, 'achievement', '9級', '9th Kyu', ge('tier', 1)),
  r('kyu8', 172, 'achievement', '8級', '8th Kyu', ge('tier', 2)),
  r('kyu7', 173, 'achievement', '7級', '7th Kyu', ge('tier', 3)),
  r('kyu6', 174, 'achievement', '6級', '6th Kyu', ge('tier', 4)),
  r('kyu5', 175, 'achievement', '5級', '5th Kyu', ge('tier', 5)),
  r('kyu4', 176, 'achievement', '4級', '4th Kyu', ge('tier', 6)),
  r('kyu3', 177, 'achievement', '3級', '3rd Kyu', ge('tier', 7)),
  r('kyu2', 178, 'achievement', '2級', '2nd Kyu', ge('tier', 8)),
  r('kyu1', 179, 'achievement', '1級', '1st Kyu', ge('tier', 9)),
  r('dan1', 180, 'achievement', '初段', '1st Dan', ge('tier', 10)),
  r('dan2', 182, 'achievement', '二段', '2nd Dan', ge('tier', 11)),
  r('dan3', 184, 'achievement', '三段', '3rd Dan', ge('tier', 12)),
  r('dan4', 186, 'achievement', '四段', '4th Dan', ge('tier', 13)),
  r('dan5', 190, 'achievement', '五段', '5th Dan', ge('tier', 14)),
  r('dan6', 192, 'achievement', '六段', '6th Dan', ge('tier', 15)),
  r('dan7', 194, 'achievement', '七段', '7th Dan', ge('tier', 16)),
  r('dan8', 196, 'achievement', '八段', '8th Dan', ge('tier', 17)),
  r('dan9', 198, 'achievement', '九段', '9th Dan', ge('tier', 18)),
  r('dan10', 200, 'achievement', '十段', '10th Dan', ge('tier', 19)),
  r('top_winner', 210, 'achievement', '勝ち頭', 'Top Winner', ge('ranked_win_rate', 0.7, 30)),
  r('efz_pro', 220, 'achievement', 'EFZ PRO', 'EFZ PRO', ge('dan10_top10', 1)),   // 十段で、ランキング10位以内になったとき（一度付いたら、ずっと持つ）
];

/** 〇〇に入れられるキャラクター（ゲームのバトルログの表記） */
export const DEFAULT_CHARS: readonly CharRow[] = [
  ['Akane', '茜'], ['Akiko', '秋子'], ['Ayu', 'あゆ'], ['Doppel', 'ドッペル'], ['Ikumi', '郁未'], ['Kanna', '神奈'], ['Kano', '佳乃'],
  ['Kaori', '香里'], ['Mai', '舞'], ['Makoto', '真琴'], ['Mayu', '繭'], ['Minagi', '美凪'], ['Mio', '澪'], ['Misaki', 'みさき'],
  ['Mishio', '美汐'], ['Misuzu', '観鈴'], ['Nagamori', '長森'], ['Nayuki (Awake)', '名雪(起き)'], ['Nayuki (Sleepy)', '名雪(寝ぼけ)'],
  ['Rumi', '留美'], ['Sayuri', '佐祐理'], ['Shiori', '栞'],
].map(([id, ja], i) => ({ id, nameJa: ja, nameEn: id, sort: (i + 1) * 10 }));

// ---- いま使っているカタログ（起動時に、DB から読んで、差し替える。無ければ、種のまま） ----
let current = new Catalog(DEFAULT_ROWS, DEFAULT_CHARS);
export const catalog = (): Catalog => current;
export const setCatalog = (c: Catalog): void => { current = c; };

export const newlyEarned = (have: readonly string[], s: TitleStats): string[] => current.newlyEarned(have, s);
export const normalize = (ids: readonly string[]): string[] => current.normalize(ids);
export const effectiveTitle = (have: readonly string[], selected: string | null | undefined): string => current.effective(have, selected);
