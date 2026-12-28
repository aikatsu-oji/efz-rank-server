// 段位: 10級→1級(index 0-9)、初段→十段(index 10-19)、その上に名前つきの段位(index 20-)。MMRは表示せず、段位とポイントだけを見せる。
export const DAN_START = 10;
const DAN_KANJI = ['初', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
/** 十段の上の段位の名前（下から順）。名前を変える・段位を増減するのは、ここだけ。 */
export const UPPER_TIER_NAMES = ['皆伝', '極', '永遠'];
export const UPPER_START = DAN_START + DAN_KANJI.length;   // 20
export const TIER_COUNT = UPPER_START + UPPER_TIER_NAMES.length;
export const PLACEMENT_GAMES = 5;
const POINTS_PER_TIER = 100;
const PLACEMENT_MAX_TIER = 12; // 認定戦の開始段位は二段まで

export interface RankState {
  tier: number;
  points: number; // 0..99
}

export function tierName(tier: number): string {
  if (tier < DAN_START) return `${DAN_START - tier}級`;
  if (tier >= UPPER_START) return UPPER_TIER_NAMES[Math.min(tier, TIER_COUNT - 1) - UPPER_START];
  return `${DAN_KANJI[tier - DAN_START]}段`;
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

// 十段以上のポイント: 勝率 85% で増減が釣り合う（TOP_LOSS / (TOP_WIN + TOP_LOSS) = 0.85）。それより勝てば上がり、下回れば下がる。
const TOP_RULE_START = UPPER_START - 1;   // 十段
const TOP_WIN = 6;
const TOP_LOSS = 34;

/**
 * BO3の勝敗を段位ポイントに反映する。
 * MMRが段位の目安より高いほど、勝てば多く増え、負ければ少なく減る（九段まで）。十段以上は固定（下の TOP_WIN / TOP_LOSS）。
 */
export function applyMatchResult(r: RankState, mmr: number, won: boolean): RankState {
  const diff = mmr - tierMmr(r.tier);
  let { tier, points } = r;
  const top = tier >= TOP_RULE_START;   // 十段以上は、MMR によらず固定の増減
  if (won) {
    points += top ? TOP_WIN : Math.round(clamp(20 + diff / 10, 10, 40));
    while (points >= POINTS_PER_TIER) {
      if (tier >= TIER_COUNT - 1) {
        points = POINTS_PER_TIER - 1;
        break;
      }
      tier++;
      points -= POINTS_PER_TIER;
    }
  } else {
    points -= top ? TOP_LOSS : Math.round(clamp(20 - diff / 10, 10, 40));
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
