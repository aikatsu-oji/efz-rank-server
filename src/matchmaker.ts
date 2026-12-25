// キューの組み合わせ。純粋関数にして時計を外から渡す。
export interface QueueEntry {
  playerId: string;
  mu: number;
  joinedAt: number; // ms
  /** 過去の接続実績から見た直結しやすさ。小さいほどホストに向く。不明は undefined */
  natScore?: number;
  /** 直近に対戦した相手（新しい順） */
  recentOpponents: string[];
  /** 対戦モード。省略はranked */
  mode?: 'ranked' | 'free' | 'both';   // both = ランクとフリーを同時に探す（先に見つかった方）
}

export interface PairOptions {
  /** レート差を見ない（フリーマッチ用） */
  ignoreRating?: boolean;
  /** 直近の対戦相手を避けない（フリーマッチ用） */
  ignoreRecent?: boolean;
  /** この2人は、いまは組まない（辞退・期限切れのあとの、冷却中の組） */
  blocked?: (a: QueueEntry, b: QueueEntry) => boolean;
}

/** 環境変数で待ち時間(ミリ秒)を変える（開発サーバーで、同じ相手でも早く当てるため）。数値でない・負の値は、既定を使う。 */
export function envMs(name: string, def: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 && process.env[name] !== undefined && process.env[name] !== '' ? v : def;
}

export const BASE_WINDOW = 100;
export const WIDEN_STEP = 50;
export const WIDEN_EVERY_MS = 10_000;
export const MAX_WINDOW = 400;
export const RECENT_BLOCK = 3;
/** 人が少ないときのための緩和。待ちがこれ以上になったら、直近の相手でも当てる（同じ相手とまた当たるより、待たされ続けない方を取る）。 */
export const RECENT_RELAX_MS = envMs('RECENT_RELAX_MS', 30_000);
/** 待ちがこれ以上になったら、レート差を問わず当てる。 */
export const ANY_RATING_AFTER_MS = envMs('ANY_RATING_AFTER_MS', 60_000);

function waited(entry: QueueEntry, now: number): number {
  return Math.max(0, now - entry.joinedAt);
}

export function windowFor(entry: QueueEntry, now: number): number {
  if (waited(entry, now) >= ANY_RATING_AFTER_MS) return Infinity;
  const steps = Math.floor(Math.max(0, now - entry.joinedAt) / WIDEN_EVERY_MS);
  return Math.min(MAX_WINDOW, BASE_WINDOW + steps * WIDEN_STEP);
}

export interface Pairing {
  host: QueueEntry;
  guest: QueueEntry;
}

function blocked(a: QueueEntry, b: QueueEntry, now: number): boolean {
  if (Math.max(waited(a, now), waited(b, now)) >= RECENT_RELAX_MS) return false;   // 長く待っているなら、直近の相手でもよい
  return a.recentOpponents.slice(0, RECENT_BLOCK).includes(b.playerId) ||
    b.recentOpponents.slice(0, RECENT_BLOCK).includes(a.playerId);
}

export function chooseHost(a: QueueEntry, b: QueueEntry, rand: () => number = Math.random): [QueueEntry, QueueEntry] {
  if (a.natScore !== undefined && b.natScore !== undefined && a.natScore !== b.natScore) {
    return a.natScore < b.natScore ? [a, b] : [b, a];
  }
  return rand() < 0.5 ? [a, b] : [b, a];
}

/** 待ちが長い順に、許容幅内でレート差が最小の相手を選ぶ。 */
export function findPairs(queue: QueueEntry[], now: number, rand: () => number = Math.random, opts: PairOptions = {}): Pairing[] {
  const waiting = [...queue].sort((x, y) => x.joinedAt - y.joinedAt);
  const used = new Set<string>();
  const out: Pairing[] = [];
  for (const a of waiting) {
    if (used.has(a.playerId)) continue;
    let best: QueueEntry | undefined;
    let bestDiff = Infinity;
    for (const b of waiting) {
      if (b === a || used.has(b.playerId) || opts.blocked?.(a, b) || (!opts.ignoreRecent && blocked(a, b, now))) continue;
      const diff = opts.ignoreRating ? 0 : Math.abs(a.mu - b.mu);
      // 待ちが長い方の許容幅を採用する
      if ((opts.ignoreRating || diff <= Math.max(windowFor(a, now), windowFor(b, now))) && diff < bestDiff) {
        best = b;
        bestDiff = diff;
      }
    }
    if (best) {
      used.add(a.playerId);
      used.add(best.playerId);
      const [host, guest] = chooseHost(a, best, rand);
      out.push({ host, guest });
    }
  }
  return out;
}
