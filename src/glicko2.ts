// Glicko-2 (設計書: 初期1500 / RD350 / vol0.06 / τ0.5)
export interface Glicko {
  mu: number; // レーティング（1500中心）
  rd: number;
  vol: number;
}

export const INITIAL: Glicko = { mu: 1500, rd: 350, vol: 0.06 };
export const TAU = 0.5;
const SCALE = 173.7178;
const MAX_RD = 350;
const RD_RECOVER_DAYS = 30;
const EPS = 1e-6;

const g = (phi: number) => 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
const E = (m: number, mj: number, phij: number) => 1 / (1 + Math.exp(-g(phij) * (m - mj)));

/** 対戦しなかった期間に応じてRDを戻す。30日で最大(350)に達する。 */
export function inflateRd(p: Glicko, idleDays: number, floorRd = 50): Glicko {
  if (idleDays <= 0) return p;
  const c2 = (MAX_RD ** 2 - floorRd ** 2) / RD_RECOVER_DAYS;
  const rd = Math.min(MAX_RD, Math.sqrt(p.rd ** 2 + c2 * idleDays));
  return { ...p, rd };
}

/** 1本の結果（score: 1=勝ち, 0=負け）を反映した新しい値を返す。 */
export function update(p: Glicko, opp: Glicko, score: 0 | 1): Glicko {
  const m = (p.mu - 1500) / SCALE;
  const phi = p.rd / SCALE;
  const mj = (opp.mu - 1500) / SCALE;
  const phij = opp.rd / SCALE;

  const gj = g(phij);
  const Ej = E(m, mj, phij);
  const v = 1 / (gj * gj * Ej * (1 - Ej));
  const delta = v * gj * (score - Ej);

  // ボラティリティの更新（Illinois法）
  const a = Math.log(p.vol * p.vol);
  const f = (x: number) => {
    const ex = Math.exp(x);
    const d2 = phi * phi + v + ex;
    return (ex * (delta * delta - phi * phi - v - ex)) / (2 * d2 * d2) - (x - a) / (TAU * TAU);
  };
  let A = a;
  let B: number;
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0) k++;
    B = a - k * TAU;
  }
  let fA = f(A);
  let fB = f(B);
  while (Math.abs(B - A) > EPS) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA /= 2;
    }
    B = C;
    fB = fC;
  }
  const newVol = Math.exp(A / 2);

  const phiStar = Math.sqrt(phi * phi + newVol * newVol);
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const newM = m + newPhi * newPhi * gj * (score - Ej);

  return { mu: newM * SCALE + 1500, rd: newPhi * SCALE, vol: newVol };
}
