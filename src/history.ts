// 接続者数などの履歴（数分ごとの記録）。外部のWEBサイトのグラフ用。人数だけで、名前は含まない。
import type { StatsSample } from './db.ts';

export const MAX_HOURS = 168;               // 1回の問い合わせで返す期間の上限（7日）
const KEEP_MS = (MAX_HOURS + 24) * 3_600_000;   // メモリに持つ期間

export class StatsHistory {
  private points: StatsSample[] = [];
  private now: () => number;

  constructor(now?: () => number) { this.now = now ?? Date.now; }

  restore(rows: StatsSample[]) {
    this.points = [...rows].sort((a, b) => a.t - b.t);
    this.trim();
  }

  add(s: StatsSample) {
    const last = this.points[this.points.length - 1];
    if (last && s.t <= last.t) return;       // 時計が戻っても、順序と一意性を保つ
    this.points.push(s);
    this.trim();
  }

  private trim() {
    const from = this.now() - KEEP_MS;
    let i = 0;
    while (i < this.points.length && this.points[i].t < from) i++;
    if (i) this.points.splice(0, i);
  }

  /** 直近 hours 時間の点。[時刻(ms), オンライン, ランク待機, フリー待機, 対戦中] の並び（小さく返す） */
  query(hours: number): number[][] {
    const h = Math.min(MAX_HOURS, Math.max(1, Math.floor(Number.isFinite(hours) ? hours : 48)));
    const from = this.now() - h * 3_600_000;
    return this.points.filter((p) => p.t >= from).map((p) => [p.t, p.online, p.ranked, p.free, p.playing]);
  }
}
