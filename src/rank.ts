// 段位: 10級→1級(index 0-9)、初段→十段(index 10-19)。MMRは表示せず、段位とポイントだけを見せる。
export const TIER_COUNT = 20;
export const DAN_START = 10;
export const PLACEMENT_GAMES = 5;
const POINTS_PER_TIER = 100;
const PLACEMENT_MAX_TIER = 12; // 認定戦の開始段位は二段まで

export interface RankState {
  tier: number;
  points: number; // 0..99
}

export function tierName(tier: number): string {
  if (tier < DAN_START) return `${DAN_START - tier}級`;
  const d = tier - DAN_START;
  const kanji = ['初', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  return `${kanji[d]}段`;
}

/** その段位の目安MMR */
export function tierMmr(tier: number): number {
  return 1000 + tier * 75;
}

/** 認定戦終了時のMMRから開始段位を決める */
export function placementRank(mmr: number): RankState {
  const t = Math.floor((mmr - 1000) / 75);
  return { tier: Math.max(0, Math.min(PLACEMENT_MAX_TIER, t)), points: 0 };
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/**
 * BO3の勝敗を段位ポイントに反映する。
 * MMRが段位の目安より高いほど、勝てば多く増え、負ければ少なく減る。
 */
export function applyMatchResult(r: RankState, mmr: number, won: boolean): RankState {
  const diff = mmr - tierMmr(r.tier);
  let { tier, points } = r;
  if (won) {
    points += Math.round(clamp(20 + diff / 10, 10, 40));
    while (points >= POINTS_PER_TIER) {
      if (tier >= TIER_COUNT - 1) {
        points = POINTS_PER_TIER - 1;
        break;
      }
      tier++;
      points -= POINTS_PER_TIER;
    }
  } else {
    points -= Math.round(clamp(20 - diff / 10, 10, 40));
    if (points < 0) {
      if (tier >= DAN_START) {
        // 初段以上は降格あり
        tier--;
        points += POINTS_PER_TIER;
      } else {
        // 級位は降格なし
        points = 0;
      }
    }
  }
  return { tier, points };
}
