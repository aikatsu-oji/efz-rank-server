// リプレイの動画（mp4）の台帳。録画役（Windows のPC）が作った動画は、運営者の Google ドライブに置く。
// サーバーが持つのは「どの動画が、ドライブのどのファイルか」という台帳だけ（動画の本体は持たない）。
// 利用者は、サーバーに頼むと、ドライブのダウンロード用のアドレスへ案内される。
//   VIDEO_DIR            … 台帳（index.json）の置き場所（ボリューム）。無ければ、メモリだけ（開発・テスト用）
//   VIDEO_RETENTION_DAYS … 台帳に残す日数（既定 60）。超えたら台帳から消し、ドライブのファイルも消すよう、録画役に頼む。0 で期限なし
//   VIDEO_MAX_COUNT      … 台帳に残す動画の数（既定 600）。超えたら、古いものから消す。0 で無制限
//
// 動画の名前（key）は「試合ID_リプレイの中身の先頭16文字」。同じ試合の同じ中身は、どちらの人が上げても、1つの動画になる。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ServiceError } from './service.ts';
import type { ReplayMeta } from './replays.ts';

const LEASE_MS = 30 * 60_000;                      // 録画役に「やって」と渡してから、返事が無くても待つ時間
const MAX_ATTEMPTS = 3;                            // 録画に失敗した回数の上限（超えたら、あきらめる）
const envNum = (name: string, def: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && process.env[name] !== undefined && process.env[name] !== '' ? v : def; };
export const RETENTION_MS = envNum('VIDEO_RETENTION_DAYS', 60) * 86_400_000;
export const MAX_COUNT = envNum('VIDEO_MAX_COUNT', 600);

export const videoKey = (m: Pick<ReplayMeta, 'matchId' | 'sha256'>) => `${m.matchId}_${m.sha256.slice(0, 16)}`;
export const validKey = (k: string) => /^[A-Za-z0-9_-]{1,100}$/.test(k);
export const validFileId = (id: string) => /^[A-Za-z0-9_-]{10,120}$/.test(id);
/** ドライブの、ダウンロード用のアドレス（「リンクを知っている全員が閲覧可」のファイルに使える） */
export const driveDownloadUrl = (fileId: string) => `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`;   // confirm=t: 「ウイルススキャンできません」の確認画面を飛ばす

interface Item { key: string; fileId: string; size: number; createdAt: number }

export class VideoStore {
  private items = new Map<string, Item>();
  private failures = new Map<string, number>();            // key → 失敗した回数
  private leases = new Map<string, number>();              // key → 貸し出しの期限
  private deletes = new Set<string>();                     // ドライブから消してほしいファイルID（録画役が取りに来る）
  private file?: string;
  private now: () => number;
  private retention: number;
  private maxCount: number;

  constructor(dir?: string, now: () => number = Date.now, limits: { retentionMs?: number; maxCount?: number } = {}) {
    this.now = now;
    this.retention = limits.retentionMs ?? RETENTION_MS;
    this.maxCount = limits.maxCount ?? MAX_COUNT;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      this.file = join(dir, 'index.json');
      if (existsSync(this.file)) {
        try {
          const j = JSON.parse(readFileSync(this.file, 'utf8'));
          for (const it of j.items ?? []) if (validKey(it.key) && validFileId(it.fileId)) this.items.set(it.key, it);
          for (const [k, n] of Object.entries(j.failures ?? {})) if (validKey(k)) this.failures.set(k, Number(n));
          for (const id of j.deletes ?? []) if (validFileId(id)) this.deletes.add(id);
        } catch { /* 壊れていたら、空から始める（動画の本体は、ドライブに残っている） */ }
      }
    }
  }

  private save() {
    if (!this.file) return;
    const body = JSON.stringify({ items: [...this.items.values()], failures: Object.fromEntries(this.failures), deletes: [...this.deletes] });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, body); renameSync(tmp, this.file);
  }

  has(m: Pick<ReplayMeta, 'matchId' | 'sha256'>): boolean { return this.items.has(videoKey(m)); }
  fileId(key: string): string | undefined { return this.items.get(key)?.fileId; }
  size(key: string): number | undefined { return this.items.get(key)?.size; }
  count(): number { return this.items.size; }

  /** 録画待ちの一覧（古い順）。貸し出しはしない。貸し出し中のものも含める（lease: true）。あきらめたもの・動画があるものは、含めない。 */
  pending(all: Iterable<ReplayMeta>): { key: string; meta: ReplayMeta; leased: boolean }[] {
    const t = this.now();
    const byKey = new Map<string, ReplayMeta>();
    for (const m of all) { const k = videoKey(m); const o = byKey.get(k); if (!o || m.createdAt < o.createdAt) byKey.set(k, m); }
    const out: { key: string; meta: ReplayMeta; leased: boolean }[] = [];
    for (const [key, meta] of byKey) {
      if (this.items.has(key)) continue;
      if ((this.failures.get(key) ?? 0) >= MAX_ATTEMPTS) continue;
      out.push({ key, meta, leased: (this.leases.get(key) ?? 0) > t });
    }
    return out.sort((a, b) => a.meta.createdAt - b.meta.createdAt);
  }

  /** まだ動画が無く、貸し出し中でも、あきらめてもいないリプレイを1つ選ぶ（古い順）。選んだものは、一定時間、他に貸さない。 */
  next(all: Iterable<ReplayMeta>): { key: string; meta: ReplayMeta } | undefined {
    const t = this.now();
    const byKey = new Map<string, ReplayMeta>();                   // 同じ中身は、1つだけ（いちばん早く上がったもの）
    for (const m of all) { const k = videoKey(m); const o = byKey.get(k); if (!o || m.createdAt < o.createdAt) byKey.set(k, m); }
    const cands: { key: string; meta: ReplayMeta }[] = [];
    for (const [key, m] of byKey) {
      if (this.items.has(key)) continue;
      if ((this.failures.get(key) ?? 0) >= MAX_ATTEMPTS) continue;
      if ((this.leases.get(key) ?? 0) > t) continue;
      cands.push({ key, meta: m });
    }
    cands.sort((a, b) => a.meta.createdAt - b.meta.createdAt);
    const pick = cands[0];
    if (pick) this.leases.set(pick.key, t + LEASE_MS);
    return pick;
  }

  /** 録画役が、ドライブに上げた動画を、台帳に載せる */
  register(key: string, fileId: string, size: number): void {
    if (!validKey(key)) throw new ServiceError('bad_request', '名前が正しくありません');
    if (!validFileId(fileId)) throw new ServiceError('bad_request', 'ファイルIDが正しくありません');
    const old = this.items.get(key);
    if (old && old.fileId !== fileId) this.deletes.add(old.fileId);   // 作り直したものがあれば、古いファイルは消してもらう
    this.items.set(key, { key, fileId, size: Math.max(0, Math.floor(size) || 0), createdAt: this.now() });
    this.failures.delete(key); this.leases.delete(key);
    this.save();
  }

  fail(key: string): number {
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n); this.leases.delete(key);
    this.save();
    return n;
  }

  /** ドライブから消してほしいファイルIDの一覧を渡す（渡したら台帳から外す）。 */
  takeDeletes(max = 50): string[] {
    const out = [...this.deletes].slice(0, max);
    for (const id of out) this.deletes.delete(id);
    if (out.length) this.save();
    return out;
  }

  /** 期限切れ・数の超過・元のリプレイが無くなったものを、台帳から外し、ドライブから消す対象に回す。validKeys を渡すと、持ち主のいない動画も外す。外した数を返す。 */
  prune(validKeys: Set<string> | undefined): number {
    const t = this.now(); const doomed = new Set<string>(); const live: Item[] = [];
    for (const it of this.items.values()) {
      if (validKeys && !validKeys.has(it.key)) doomed.add(it.key);
      else if (this.retention > 0 && t - it.createdAt > this.retention) doomed.add(it.key);
      else live.push(it);
    }
    if (this.maxCount > 0 && live.length > this.maxCount) {
      live.sort((a, b) => a.createdAt - b.createdAt);
      for (const it of live.slice(0, live.length - this.maxCount)) doomed.add(it.key);
    }
    for (const k of doomed) { const it = this.items.get(k); if (it) this.deletes.add(it.fileId); this.items.delete(k); }
    if (doomed.size) this.save();
    return doomed.size;
  }
}
