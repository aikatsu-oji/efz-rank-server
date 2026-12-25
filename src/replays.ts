// リプレイ（EfzRevival の .rep）の保管。メタ情報はメモリに持ち、本体は DB（bytea）に置く。
// DB が無い構成（開発・テスト）では、本体もメモリに持つ。
import { createHash, randomUUID } from 'node:crypto';
import type { Persister } from './db.ts';
import { ServiceError } from './service.ts';

export const MAX_REPLAY_BYTES = 2 * 1024 * 1024;   // 1ファイルの上限。実測: 約5分半の1本で約410KB（約75KB/分）なので、長い試合でも収まる余裕を見ている
const MAX_PER_PLAYER_MATCH = 8;                 // 1人が1試合に上げられる数（BO3 の各本＋全体＋余裕）
const MAX_BYTES_PER_MATCH = 8 * 1024 * 1024;    // 1試合の合計の上限
// サーバーの容量を食いつぶさないための上限。超えたら、新しいものを断るのではなく、古いものから消す。
//   REPLAY_MAX_TOTAL_MB   … 全リプレイの合計の上限（既定 5120 MB = 5 GB）。0 で無制限
//   REPLAY_RETENTION_DAYS … 保管する日数（既定 0 = 期限なし。容量の上限だけで消える）
const envNum = (name: string, def: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && process.env[name] !== undefined && process.env[name] !== '' ? v : def; };
export const MAX_TOTAL_BYTES = envNum('REPLAY_MAX_TOTAL_MB', 5120) * 1024 * 1024;
export const RETENTION_MS = envNum('REPLAY_RETENTION_DAYS', 0) * 86_400_000;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;       // 直近の本体をメモリに残す量（DB への読み出しを減らす）

export interface ReplayMeta {
  id: string; matchId: string; playerId: string; gameNo: number | null;
  sha256: string; size: number; createdAt: number;
}

export class ReplayStore {
  meta = new Map<string, ReplayMeta>();
  private cache = new Map<string, Buffer>();   // 挿入順 = 古い順
  private cacheBytes = 0;
  private persist?: Persister;
  private now: () => number;
  private maxTotal: number;
  private retention: number;
  constructor(persist?: Persister, now: () => number = Date.now, limits: { maxTotalBytes?: number; retentionMs?: number } = {}) {
    this.persist = persist; this.now = now;
    this.maxTotal = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
    this.retention = limits.retentionMs ?? RETENTION_MS;
  }

  restore(metas: ReplayMeta[]) { for (const m of metas) this.meta.set(m.id, m); this.prune(); }

  totalBytes(): number { let t = 0; for (const m of this.meta.values()) t += m.size; return t; }

  /** 期限切れと、容量の上限を超えた分を、古いものから消す。消した数を返す。 */
  prune(): number {
    const doomed: string[] = [];
    const now = this.now();
    let total = 0;
    const live: ReplayMeta[] = [];
    for (const m of this.meta.values()) {
      if (this.retention > 0 && now - m.createdAt > this.retention) doomed.push(m.id);
      else { live.push(m); total += m.size; }
    }
    if (this.maxTotal > 0 && total > this.maxTotal) {
      live.sort((a, b) => a.createdAt - b.createdAt);
      for (const m of live) {
        if (total <= this.maxTotal) break;
        doomed.push(m.id); total -= m.size;
      }
    }
    for (const id of doomed) {
      this.meta.delete(id);
      const c = this.cache.get(id);
      if (c) { this.cache.delete(id); this.cacheBytes -= c.length; }
    }
    if (doomed.length) this.persist?.deleteReplays(doomed);
    return doomed.length;
  }

  add(matchId: string, playerId: string, gameNo: number | null, data: Buffer): { meta: ReplayMeta; duplicate: boolean } {
    if (data.length === 0) throw new ServiceError('empty', 'リプレイが空です');
    if (data.length > MAX_REPLAY_BYTES) throw new ServiceError('too_large', 'リプレイが大きすぎます');
    const sha256 = createHash('sha256').update(data).digest('hex');
    const mine = [...this.meta.values()].filter((m) => m.matchId === matchId && m.playerId === playerId);
    const dup = mine.find((m) => m.sha256 === sha256);
    if (dup) return { meta: dup, duplicate: true };   // 同じ中身を再送されても1つだけ
    if (mine.length >= MAX_PER_PLAYER_MATCH) throw new ServiceError('rate_limited', 'この試合に上げられるリプレイの数の上限です');
    const total = [...this.meta.values()].filter((m) => m.matchId === matchId).reduce((a, m) => a + m.size, 0);
    if (total + data.length > MAX_BYTES_PER_MATCH) throw new ServiceError('too_large', 'この試合のリプレイの合計が上限を超えます');
    const meta: ReplayMeta = { id: randomUUID(), matchId, playerId, gameNo, sha256, size: data.length, createdAt: this.now() };
    this.meta.set(meta.id, meta);
    this.remember(meta.id, data);
    this.persist?.saveReplay(meta, data);
    this.prune();   // 上限を超えたら、古いものから消す
    return { meta, duplicate: false };
  }

  list(matchId: string): ReplayMeta[] {
    return [...this.meta.values()].filter((m) => m.matchId === matchId).sort((a, b) => a.createdAt - b.createdAt);
  }

  async data(id: string): Promise<Buffer | undefined> {
    if (!this.meta.has(id)) return undefined;
    const c = this.cache.get(id);
    if (c) return c;
    const d = await this.persist?.loadReplayData(id);
    if (d) this.remember(id, d);
    return d;
  }

  // DB が無いときは、追い出すと消えてしまうので、メモリに全部残す
  private remember(id: string, data: Buffer) {
    this.cache.set(id, data); this.cacheBytes += data.length;
    if (!this.persist) return;
    for (const [k, v] of this.cache) {
      if (this.cacheBytes <= CACHE_MAX_BYTES) break;
      this.cache.delete(k); this.cacheBytes -= v.length;
    }
  }
}
