// 1本ごとの両者報告の照合
export type Role = 'host' | 'guest';

export interface GameReport {
  winner: Role;
  hostChar?: string;
  guestChar?: string;
  replayHash?: string;
  receivedAt: number;
}

export const SINGLE_REPORT_WAIT_MS = 60_000;

export type Verdict =
  | { kind: 'confirmed'; winner: Role }
  | { kind: 'confirmed_single'; winner: Role; missing: Role } // 片方のみ、60秒経過
  | { kind: 'disputed' }
  | { kind: 'waiting' };

export function reconcile(
  host: GameReport | undefined,
  guest: GameReport | undefined,
  now: number,
): Verdict {
  if (host && guest) {
    return host.winner === guest.winner
      ? { kind: 'confirmed', winner: host.winner }
      : { kind: 'disputed' };
  }
  const only = host ?? guest;
  if (!only) return { kind: 'waiting' };
  if (now - only.receivedAt >= SINGLE_REPORT_WAIT_MS) {
    return { kind: 'confirmed_single', winner: only.winner, missing: host ? 'guest' : 'host' };
  }
  return { kind: 'waiting' };
}
