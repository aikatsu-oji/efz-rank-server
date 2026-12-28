// ランクマッチの中核ロジック。通信とは切り離し、通知はnotifyコールバックで出す。
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { INITIAL, inflateRd, update, type Glicko } from './glicko2.ts';
import { MAX_YEARS, catalog, effectiveTitle, newlyEarned, normalize } from './titles.ts';
import { PLACEMENT_GAMES, applyMatchResult, placementRank, tierName, type RankState } from './rank.ts';
import { envMs, findPairs, type QueueEntry } from './matchmaker.ts';
import type { Batch, ClaimRow, Loaded, Persister } from './db.ts';
import { reconcile, type GameReport, type Role } from './reconcile.ts';

export const ACCEPT_TIMEOUT_MS = 20_000;     // 承諾の待ち時間。探している間に、ほかの作業をしていても、気づいて押せるように、10秒から伸ばした
/** 辞退・承諾の期限切れで終わった2人を、続けて組み合わせない時間。人が少ないと、同じ2人が、辞退のあとも何度も組まれるため */
export const PAIR_COOLDOWN_MS = envMs('PAIR_COOLDOWN_MS', 60_000);
/** 運営者のボット（名前を LOW_PRIORITY_NAMES にカンマ区切りで指定）は、人どうしの対戦を優先する。人が、これだけ待ったときだけ、ボットと組む */
export const BOT_MATCH_DELAY_MS = envMs('BOT_MATCH_DELAY_MS', 45_000);
const envBotNames = () => new Set((process.env.LOW_PRIORITY_NAMES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
export const CONTINUE_TIMEOUT_MS = envMs('CONTINUE_TIMEOUT_MS', 120_000);   // 1本ごとに EFZ を閉じる方式で、「続ける」を押すまでの猶予（結果を見る・やめるか決める時間）
const DAY = 86_400_000;
// 先に何勝で試合が決まるか。既定は 2（2本先取）。開発サーバーだけ、環境変数 WINS_NEEDED=1 で、1本先取にできる（動作確認を早く回すため）。
const WINS_NEEDED = (() => { const v = Number(process.env.WINS_NEEDED); return Number.isInteger(v) && v >= 1 && v <= 2 ? v : 2; })();
const PENALTY_WINDOW_MS = DAY;
const PENALTY_THRESHOLD = 3;
const PENALTY_BASE_MS = 15 * 60_000;

export interface Player {
  id: string;
  name: string;
  tokenHash: string;
  region: string;
  createdAt: number;
  bannedUntil: number;
  glicko: Glicko;
  rank: RankState | null; // 認定戦中はnull
  games: number; // BO3の試合数（認定戦カウント用）
  lastPlayedAt: number;
  /** 最後につないだ時刻（つないだとき・切れたとき。記録を始める前の人は、未設定） */
  lastSeenAt?: number;
  /** 無効化した時刻（運営が止めたアカウント。未設定 = 有効）。消さずに、認証を断り、一覧・ランキングから外す。元に戻せる */
  disabledAt?: number;
  recentOpponents: string[];
  natScore?: number;
  /** フリーマッチの戦績（レート・段位には影響しない） */
  freeGames: number;
  freeWins: number;
  /** ランク戦の勝ち数（1本ごと）と、いまの連勝 */
  wins: number;
  streak: number;
  /** 称号: 持っているもの（一度付いたら、消えない）と、本人が選んだ表示 */
  titles: string[];
  titleSel: string | null;
  /** 「歴戦の〇〇使い」の〇〇（キャラクター） */
  titleChar: string | null;
  /** 「〇〇年戦士」の〇〇（年数） */
  titleYears: number | null;
  /** 相手に渡す接続先。ipはサーバーが観測したもの、portはランチャーの申告（ホールパンチング用UDPポート） */
  endpoint?: { host: string; port: number };
}

export type MatchState = 'found' | 'connecting' | 'playing' | 'done' | 'disputed' | 'aborted';

export interface GameRow {
  gameNo: number;
  winner: Role;
  hostChar?: string;
  guestChar?: string;
  replayHash?: string;
}

export type Mode = 'ranked' | 'free';

/** 接続の経路と版（運用の調査用） */
export interface ClientInfo { src: string | null; ver: string | null }

export interface Match {
  id: string;
  mode: Mode;
  hostId: string;
  guestId: string;
  state: MatchState;
  accepted: Set<Role>;
  foundAt: number;
  /** 受諾の確認で、どちらかが辞退した（次のtickで、すぐに期限切れとして処理する）。foundAt は、実際の発見時刻のまま残す（DBに入れるため、有限の数でなければならない） */
  declined?: boolean;
  /** 辞退した側（受諾の期限切れのときは、未設定）。辞退の記録・ペナルティは、この側だけに付ける */
  declinedBy?: Role;
  /** 試合が最後まで行かずに終わった理由（例: declined:host / accept_timeout:guest / quit:host）。調査用に、DBとログへ残す */
  endReason?: string;
  startedAt?: number;
  endedAt?: number;
  winnerId?: string;
  games: GameRow[];
  reports: Map<number, { host?: GameReport; guest?: GameReport }>;
  disputedGames: number[];
  muStart: Record<Role, number>;
  /** 成立したときの、各側の接続の経路（launcher / mod）と版（接続URLの ?src= ?ver=）。分からなければ、未設定。調査用に DB へ残す */
  client?: Partial<Record<Role, ClientInfo>>;
  /** 直前の1本が終わった時点のレート（1本ごとの増減の計算用。保存はしない） */
  lastMu?: Record<Role, number>;
  /** 直前の1本の増減（「対戦をやめる」で終わるときの、最終結果に添える。保存はしない） */
  lastChanges?: Map<Role, Record<string, unknown> | null>;
  /** 1本ごとの、ポイント・レートの増減（勝ち負けは1本ずつ数える）。最終結果に、1本ずつ並べて添える */
  gameChanges?: Array<Map<Role, Record<string, unknown> | null>>;
  /** 中断・切断で、勝敗がつかなかった1本の番号（その本は「中断」として結果に載せる） */
  abortedGameNo?: number;
  /** 「1本ごとに EFZ を閉じる」に対応した側（match.connected で perGame を名乗った側）。両方そろったときだけ、1本ごとの「続ける」の同期を使う（古いクライアントとの互換のため） */
  perGame?: Set<Role>;
  /** 1本終わって、次の1本を始める前（EFZ は閉じている）。保存しない */
  between?: boolean;
  /** 「続ける」を押した側 */
  cont?: Set<Role>;
  contDeadline?: number;
}

export interface Penalty {
  playerId: string;
  kind: 'disconnect' | 'no_report' | 'decline';
  createdAt: number;
}

export interface HistoryRow {
  playerId: string;
  matchId: string;
  muBefore: number;
  muAfter: number;
  pointsBefore: string;
  pointsAfter: string;
}

export interface Hooks {
  /** 指定すると状態の変更をDBへ保存する */
  persist?: Persister;
  /** マッチ成立（両者受諾）時。UDP中継の許可に使う */
  onMatchStart?: (matchId: string, relayKeys: [string, string]) => void;
  /** その人が、いま接続中か（カスタムマッチの招待に使う） */
  isOnline?: (playerId: string) => boolean;
  /** 運用ログ（試合が最後まで行かずに終わった理由など）。省略時は出さない */
  log?: (line: string) => void;
  /** 組まれにくくするアカウントの名前（省略時は、環境変数 LOW_PRIORITY_NAMES） */
  lowPriorityNames?: string[];
}

export type Message = { type: string; [k: string]: unknown };
export type Notify = (playerId: string, msg: Message) => void;

export class RankService {
  players = new Map<string, Player>();
  private byToken = new Map<string, string>();
  queue = new Map<string, QueueEntry>();
  matches = new Map<string, Match>();
  penalties: Penalty[] = [];
  history: HistoryRow[] = [];

  private notify: Notify;
  private now: () => number;
  private hooks: Hooks;
  constructor(notify: Notify, now: () => number = Date.now, hooks: Hooks = {}) {
    this.notify = notify;
    this.now = now;
    this.hooks = hooks;
  }

  private save(b: Batch) {
    this.hooks.persist?.save(b);
  }

  /** 試合の状態・両者のレート段位・新しい履歴を1トランザクションで保存する */
  private saveMatch(m: Match, historyFrom = this.history.length) {
    this.save({
      match: m,
      players: [this.players.get(m.hostId)!, this.players.get(m.guestId)!],
      history: this.history.slice(historyFrom),
    });
  }

  /** 起動時にDBから復元する */
  restore(d: Loaded) {
    for (const p of d.players) { this.players.set(p.id, p); this.byToken.set(p.tokenHash, p.id); }
    for (const m of d.matches) this.matches.set(m.id, m);
    this.penalties = d.penalties;
    this.history = d.history;
    for (const c of d.claims ?? []) if (c.expiresAt > this.now()) this.claims.set(c.codeHash, c);
  }

  // ---- 引き継ぎコード（トークンの再発行）----
  // トークンは、ハッシュで保存していて、元には戻せない。なくした人・PCを替える人には、一度きりのコード（10文字・24時間）を出し、
  // アプリでコードと交換すると、新しいトークンに替わる（古いトークンは、その場で使えなくなる）。運営にも、トークンは見えない。
  static readonly CLAIM_TTL_MS = 24 * 3_600_000;
  private static readonly CLAIM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // 紛らわしい I O 0 1 は使わない（32字）
  private claims = new Map<string, ClaimRow>();             // コードのハッシュ → 行（使われていない・期限内のものだけ）
  private claimIssued = new Map<string, number[]>();         // 本人が出した時刻（回数の制限用）

  /** コードを出す。by='self' は本人（1時間に5回まで）、'admin' は運営。前の未使用のコードは、無効になる（有効なのは、いつも1つ） */
  issueClaimCode(p: Player, by: 'self' | 'admin'): { code: string; expiresAt: number } {
    const t = this.now();
    if (by === 'self') {
      const recent = (this.claimIssued.get(p.id) ?? []).filter((x) => t - x < 3_600_000);
      if (recent.length >= 5) throw new ServiceError('rate_limited', '引き継ぎコードの発行が多すぎます。しばらくしてからやり直してください');
      recent.push(t); this.claimIssued.set(p.id, recent);
    }
    const rows: ClaimRow[] = [];
    for (const [h, c] of this.claims) if (c.playerId === p.id) { rows.push({ ...c, usedAt: t }); this.claims.delete(h); }
    const A = RankService.CLAIM_ALPHABET;
    const raw = Array.from({ length: 10 }, () => A[randomInt(A.length)]).join('');
    const row: ClaimRow = { codeHash: hash(raw), playerId: p.id, createdAt: t, expiresAt: t + RankService.CLAIM_TTL_MS, usedAt: null, by };
    this.claims.set(row.codeHash, row);
    this.save({ claims: [...rows, row] });
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt: row.expiresAt };
  }

  /** コードを、新しいトークンと交換する。コードは1回きり。古いトークンは、その場で使えなくなる */
  redeemClaimCode(input: string): { id: string; name: string; token: string } {
    const bad = () => new ServiceError('invalid_code', '引き継ぎコードが正しくないか、期限が切れています');
    const raw = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (raw.length !== 10) throw bad();
    const h = hash(raw), c = this.claims.get(h);
    if (!c || c.expiresAt <= this.now()) throw bad();
    const p = this.players.get(c.playerId);
    if (!p || p.disabledAt) throw bad();
    const token = randomBytes(24).toString('hex');
    this.byToken.delete(p.tokenHash);
    p.tokenHash = hash(token);
    this.byToken.set(p.tokenHash, p.id);
    this.claims.delete(h);
    this.save({ players: [p], claims: [{ ...c, usedAt: this.now() }] });
    return { id: p.id, name: p.name, token };
  }

  // ---- 認証 ----
  /** 表示名の検査。前後の空白は除く。1〜20文字で、制御文字は使えない。 */
  static cleanName(name: string): string {
    const n = String(name ?? '').trim();
    if (n.length < 1 || n.length > 20) throw new ServiceError('invalid_name', '表示名は1〜20文字');
    if (/[\u0000-\u001f\u007f]/.test(n)) throw new ServiceError('invalid_name', '表示名に使えない文字が含まれています');
    return n;
  }

  /** 表示名の変更。対戦中は変えない（相手の画面やログの名前が途中で変わらないように）。 */
  rename(p: Player, name: string): Player {
    const n = RankService.cleanName(name);
    if (this.activeMatchOf(p.id)) throw new ServiceError('in_match', '対戦中は名前を変えられません');
    if (this.queue.has(p.id)) throw new ServiceError('in_queue', '対戦相手を探している間は名前を変えられません');
    p.name = n;
    this.save({ players: [p] });
    return p;
  }

  register(name: string, region = 'jp'): { id: string; token: string } {
    const n = RankService.cleanName(name);
    const token = randomBytes(24).toString('hex');
    const id = randomUUID();
    const p: Player = {
      id, name: n, tokenHash: hash(token), region, createdAt: this.now(), bannedUntil: 0, freeGames: 0, freeWins: 0, wins: 0, streak: 0, titles: newlyEarned([], { rankedGames: 0, rankedWins: 0, freeGames: 0, freeWins: 0, streak: 0, rank: null }), titleSel: null, titleChar: null, titleYears: null,
      glicko: { ...INITIAL }, rank: null, games: 0, lastPlayedAt: this.now(), recentOpponents: [],
    };
    this.players.set(id, p);
    this.byToken.set(p.tokenHash, id);
    this.save({ players: [p] });
    return { id, token };
  }

  authenticate(token: string | undefined): Player | undefined {
    if (!token) return undefined;
    const id = this.byToken.get(hash(token));
    const p = id ? this.players.get(id) : undefined;
    return p && !p.disabledAt ? p : undefined;       // 無効化したアカウントは、認証を断る
  }

  /** そのトークンが、無効化したアカウントのものか（認証を断ったときに、理由を伝えるため） */
  isDisabledToken(token: string | undefined): boolean {
    if (!token) return false;
    const id = this.byToken.get(hash(token));
    return !!(id && this.players.get(id)?.disabledAt);
  }

  /** 運営用: アカウントを無効化する・有効に戻す。対戦中は無効化しない。待機は、外す */
  setDisabled(p: Player, on: boolean): void {
    if (on) {
      if (this.activeMatchOf(p.id)) throw new ServiceError('in_match', '対戦中のアカウントは、無効化できません');
      this.queue.delete(p.id);
      p.disabledAt = this.now();
    } else {
      p.disabledAt = undefined;
    }
    this.save({ players: [p] });
  }

  // ---- 表示用 ----
  profile(p: Player) {
    return {
      id: p.id, name: p.name,
      placement: p.rank === null,
      placementGamesLeft: Math.max(0, PLACEMENT_GAMES - p.games),
      rank: p.rank ? { tier: p.rank.tier, name: tierName(p.rank.tier), points: p.rank.points } : null,
      games: p.games,
      free: { games: p.freeGames, wins: p.freeWins },
      ...this.titleView(p),
      titles: normalize(p.titles),
      bannedUntil: p.bannedUntil > this.now() ? p.bannedUntil : null,
    };
  }

  /** 公開用の人数。名前などの個人情報は含めない。online は呼び出し側（WebSocket の数）から渡す。 */
  /** メンテナンス中の表示。null = 通常。中は、新しい対戦を組まない（待機は、そのまま残す）。メモリだけ（サーバーを作り直すと、自然に解除される） */
  maintenance: { message: string; since: number; etaAt: number | null } | null = null;

  /** メンテナンスの予告（これから行う予定）。メモリだけ。メンテナンスに入ると消え、入らなかったときも、予定の30分後に消える。 */
  notice: { message: string; startAt: number; etaMinutes: number | null } | null = null;
  static readonly NOTICE_GRACE_MS = 30 * 60_000;

  setNotice(startAt: number | null, message = '', etaMinutes?: number) {
    if (!startAt || !Number.isFinite(startAt)) { this.notice = null; return null; }
    this.notice = {
      message: message.slice(0, 200),
      startAt: Math.floor(startAt),
      etaMinutes: etaMinutes && etaMinutes > 0 ? Math.min(etaMinutes, 24 * 60) : null,
    };
    return this.notice;
  }

  /** 見せてよい予告（メンテナンス中・予定から30分たったら、見せない） */
  activeNotice() {
    const n = this.notice;
    if (!n || this.maintenance) return null;
    if (this.now() > n.startAt + Math.max(RankService.NOTICE_GRACE_MS, (n.etaMinutes ?? 0) * 60_000)) { this.notice = null; return null; }
    return n;
  }

  setMaintenance(on: boolean, message = '', etaMinutes?: number) {
    if (on) this.notice = null;            // 予告していたメンテナンスが始まった。予告は、役目を終える
    this.maintenance = on ? {
      message: (message || 'サーバーの更新中です。しばらくお待ちください。').slice(0, 200),
      since: this.maintenance?.since ?? this.now(),
      etaAt: etaMinutes && etaMinutes > 0 ? this.now() + Math.min(etaMinutes, 24 * 60) * 60_000 : null,
    } : null;
    return this.maintenance;
  }

  private refuseInMaintenance() {
    if (this.maintenance) throw new ServiceError('maintenance', `メンテナンス中です。${this.maintenance.message}`);
  }

  stats(online: number) {
    let ranked = 0, free = 0;
    for (const q of this.queue.values()) {
      if (q.mode === 'free' || q.mode === 'both') free++;
      if (q.mode !== 'free') ranked++;          // ranked / both / 省略
    }
    let playing = 0;
    for (const m of this.matches.values()) if (['found', 'connecting', 'playing'].includes(m.state)) playing++;
    let inGlobal = 0; for (const k of this.inLobby.values()) if (k === 'global') inGlobal++;
    return { online, queue: { ranked, free }, matches: playing, lobby: { users: this.inLobby.size, global: inGlobal }, maintenance: this.maintenance, notice: this.activeNotice() };
  }

  /** これまでの合計（名前は含まない）。外部のWEBサイトの表示用 */
  /** 1時間ごとの、成立して最後まで進んだ試合の数（ランク・フリー別）。辞退・中断・判定の食い違いは、含めない。外部の WEB ページ向け。 */
  matchCounts(hours: number) {
    const H = 3_600_000;
    const n = Math.min(168, Math.max(1, Math.floor(Number.isFinite(hours) ? hours : 48)));
    const end = Math.floor(this.now() / H) * H + H;            // いまの時間帯の終わり
    const start = end - n * H;
    const ranked = new Array<number>(n).fill(0), free = new Array<number>(n).fill(0);
    for (const m of this.matches.values()) {
      if (m.state !== 'done' || m.foundAt < start || m.foundAt >= end) continue;
      (m.mode === 'ranked' ? ranked : free)[Math.floor((m.foundAt - start) / H)]++;
    }
    return { bucketMs: H, start, ranked, free };
  }

  totals() {
    const day = this.now() - 86_400_000;
    let matches = 0, played = 0, games = 0, done24h = 0;
    for (const m of this.matches.values()) {
      matches++;
      if (m.games.length > 0) { played++; games += m.games.length; }
      if (m.foundAt >= day && m.state === 'done') done24h++;     // 辞退・中断・判定の食い違いは、含めない
    }
    return { players: this.players.size, matches, played, games, done24h };
  }

  /** 外部の WEB ページ向け。ID や処分の情報は含めない（順位・名前・段位・ポイント・試合数だけ）。 */
  publicRanking(limit = 100) {
    const active = [...this.players.values()].filter((p) => !p.disabledAt);
    const ranked = active.filter((p) => p.rank)
      .sort((a, b) => b.rank!.tier - a.rank!.tier || b.rank!.points - a.rank!.points || b.glicko.mu - a.glicko.mu);
    return {
      total: ranked.length,
      placement: active.length - ranked.length,        // まだ認定戦の途中（順位がつく前）の人数
      players: ranked.slice(0, Math.max(1, Math.min(limit, 200))).map((p, i) => ({
        position: i + 1, name: p.name, tier: p.rank!.tier, tierName: tierName(p.rank!.tier), points: p.rank!.points, games: p.games,
      })),
    };
  }

  leaderboard(page = 0, size = 50) {
    const ranked = this.rankedOrder();
    return ranked.slice(page * size, page * size + size).map((p, i) => ({
      position: page * size + i + 1, ...this.profile(p),
    }));
  }

  /** 登録済みの全プレイヤー（ランク待機中のプレイスメント期間の人も含む）。アクティブ順: オンラインの人が先、その次に、最後につないだ時刻の新しい順（同じなら、ランク上位、試合数、名前の順）。名前とランクと状態だけ（個人情報は含めない）。 */
  playerList(page = 0, size = 50) {
    const presenceOrder = { in_match: 0, searching: 0, online: 0, offline: 1 } as const;
    const rows = [...this.players.values()].filter((p) => !p.disabledAt).map((p) => ({ p, presence: this.presenceOf(p.id) }));
    const active = (p: Player) => p.lastSeenAt ?? p.createdAt;      // 記録が無い人（記録を始める前から来ていない人）は、登録した時刻
    rows.sort((a, b) => presenceOrder[a.presence] - presenceOrder[b.presence]
      || active(b.p) - active(a.p)
      || (b.p.rank?.tier ?? -1) - (a.p.rank?.tier ?? -1) || (b.p.rank?.points ?? 0) - (a.p.rank?.points ?? 0)
      || b.p.games - a.p.games || a.p.name.localeCompare(b.p.name, 'ja'));
    return rows.slice(page * size, page * size + size).map((r, i) => ({
      position: page * size + i + 1, ...this.profile(r.p), presence: r.presence,
    }));
  }

  /** プロフィール画面用の詳細: 戦績（ランク・フリー別）、使用キャラクター、直近の対戦。決着した試合だけを数える。 */
  /** 相手のいまの状態。offline=つながっていない / online=つながっている（待機中） / searching=探している / in_match=対戦の準備中か対戦中 */
  presenceOf(playerId: string): 'offline' | 'online' | 'searching' | 'in_match' {
    if (this.activeMatchOf(playerId)) return 'in_match';
    if (!(this.hooks.isOnline?.(playerId) ?? true)) return 'offline';
    return this.queue.has(playerId) ? 'searching' : 'online';
  }

  /** 最後につないだ時刻を記録する。つないだときは、前の記録から1分以内なら書かない（切れたときは、必ず書く） */
  markSeen(id: string, force = false) {
    const p = this.players.get(id), t = this.now();
    if (!p || (!force && p.lastSeenAt !== undefined && t - p.lastSeenAt < 60_000)) return;
    p.lastSeenAt = t;
    this.save({ seen: [{ id, at: t }] });
  }

  // ---- 空のアカウントの掃除（運営用）----
  /** 空 = ランク戦・フリーの試合数が0、勝ち数0、どの対戦にも出ていない、ペナルティが無い */
  private isEmptyAccount(p: Player): boolean {
    if (p.games || p.freeGames || p.wins) return false;
    if (this.penalties.some((x) => x.playerId === p.id)) return false;
    for (const m of this.matches.values()) if (m.hostId === p.id || m.guestId === p.id) return false;
    return true;
  }
  private isOnlineNow(id: string): boolean { return this.hooks.isOnline?.(id) === true; }

  /** 候補の一覧（読み取りだけ）。最後につないでから（記録が無い人は、登録から）minAgeMs 以上たった空のアカウント。つながっている人と、有効な引き継ぎコードがある人は除く */
  emptyAccounts(minAgeMs: number): Player[] {
    const t = this.now();
    const claimed = new Set([...this.claims.values()].map((c) => c.playerId));
    return [...this.players.values()]
      .filter((p) => t - (p.lastSeenAt ?? p.createdAt) >= minAgeMs && this.isEmptyAccount(p) && !this.isOnlineNow(p.id) && !claimed.has(p.id))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 指定されたアカウントを消す。いまも空・つながっていない・待機していない・引き継ぎコードが無い、ものだけ（ほかは、理由つきで飛ばす） */
  removeEmptyAccounts(ids: string[]): { deleted: string[]; skipped: Array<{ id: string; reason: string }> } {
    const deleted: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
    const claimed = new Set([...this.claims.values()].map((c) => c.playerId));
    for (const raw of ids) {
      const f = this.findPlayer(raw);
      if (f.status !== 'ok') { skipped.push({ id: raw, reason: f.status }); continue; }
      const p = f.player;
      if (!this.isEmptyAccount(p)) { skipped.push({ id: p.id, reason: 'not_empty' }); continue; }
      if (this.isOnlineNow(p.id) || this.queue.has(p.id)) { skipped.push({ id: p.id, reason: 'online' }); continue; }
      if (claimed.has(p.id)) { skipped.push({ id: p.id, reason: 'claim_code' }); continue; }
      this.players.delete(p.id); this.byToken.delete(p.tokenHash); this.claimIssued.delete(p.id);
      deleted.push(p.id);
    }
    if (deleted.length) this.save({ removePlayers: deleted });
    return { deleted, skipped };
  }

  /** 指定されたアカウントを無効化する（削除より軽い。元に戻せる）。条件は、消すときと同じ（いまも空・つながっていない・待機していない・引き継ぎコードが無い）。無効化済みは、飛ばす */
  disableEmptyAccounts(ids: string[]): { disabled: string[]; skipped: Array<{ id: string; reason: string }> } {
    const disabled: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
    const claimed = new Set([...this.claims.values()].map((c) => c.playerId));
    for (const raw of ids) {
      const f = this.findPlayer(raw);
      if (f.status !== 'ok') { skipped.push({ id: raw, reason: f.status }); continue; }
      const p = f.player;
      if (p.disabledAt) { skipped.push({ id: p.id, reason: 'already_disabled' }); continue; }
      if (!this.isEmptyAccount(p)) { skipped.push({ id: p.id, reason: 'not_empty' }); continue; }
      if (this.isOnlineNow(p.id) || this.queue.has(p.id)) { skipped.push({ id: p.id, reason: 'online' }); continue; }
      if (claimed.has(p.id)) { skipped.push({ id: p.id, reason: 'claim_code' }); continue; }
      p.disabledAt = this.now(); disabled.push(p.id);
    }
    if (disabled.length) this.save({ players: disabled.map((id) => this.players.get(id)!) });
    return { disabled, skipped };
  }

  /** 運営用: IDの全体、または先頭8文字以上の前方一致で、プレイヤーを一人に決める */
  findPlayer(idOrPrefix: string): { status: 'ok'; player: Player } | { status: 'not_found' | 'ambiguous' } {
    const key = String(idOrPrefix).trim().toLowerCase();
    if (key.length < 8) return { status: 'not_found' };
    const hits = [...this.players.values()].filter((x) => x.id.toLowerCase() === key || x.id.toLowerCase().startsWith(key));
    const exact = hits.find((x) => x.id.toLowerCase() === key);
    const p = exact ?? (hits.length === 1 ? hits[0] : undefined);
    return p ? { status: 'ok', player: p } : { status: hits.length > 1 ? 'ambiguous' : 'not_found' };
  }

  /**
   * 運営用: 問い合わせの調査（読み取りだけ）。ID は、全体でも、先頭8文字以上の前方一致（ログに出る形）でもよい。
   * 一意に決まらなければ、null を返す（複数あるときは、名前を出さず、ambiguous を知らせる）。
   * 接続先（IP）・トークンは含めない。
   */
  adminLookup(idOrPrefix: string, recentLimit = 30): { status: 'ok'; data: Record<string, unknown> } | { status: 'not_found' | 'ambiguous' } {
    const f = this.findPlayer(idOrPrefix);
    if (f.status !== 'ok') return { status: f.status };
    const p = f.player;
    const now = this.now();
    const mine = [...this.matches.values()].filter((m) => m.hostId === p.id || m.guestId === p.id)
      .sort((a, b) => b.foundAt - a.foundAt);
    const reasons: Record<string, number> = {};
    for (const m of mine) {
      if (!m.endReason) continue;
      const k = m.endReason.split(':')[0];       // declined / accept_timeout / disconnect_connecting など（誰が、は別に見る）
      reasons[k] = (reasons[k] ?? 0) + 1;
    }
    const recent = mine.slice(0, recentLimit).map((m) => {
      const role: Role = m.hostId === p.id ? 'host' : 'guest';
      const oppRole: Role = role === 'host' ? 'guest' : 'host';
      const opp = this.players.get(role === 'host' ? m.guestId : m.hostId);
      return {
        matchId: m.id, mode: m.mode, state: m.state, role,
        foundAt: m.foundAt, endedAt: m.endedAt ?? null, endReason: m.endReason ?? null,
        games: m.games.length, won: m.winnerId ? m.winnerId === p.id : null,
        opponent: opp ? { id: opp.id, name: opp.name } : null,
        client: { self: m.client?.[role] ?? null, opponent: m.client?.[oppRole] ?? null },
      };
    });
    return { status: 'ok', data: {
      player: {
        id: p.id, name: p.name, region: p.region, createdAt: p.createdAt, lastSeenAt: p.lastSeenAt ?? null, disabledAt: p.disabledAt ?? null,
        banned: p.bannedUntil > now, bannedUntil: p.bannedUntil > now ? p.bannedUntil : null,
        presence: this.presenceOf(p.id), lastPlayedAt: p.lastPlayedAt,
        rating: { mu: Math.round(p.glicko.mu), rd: Math.round(p.glicko.rd) },
        rank: p.rank ? { tier: p.rank.tier, name: tierName(p.rank.tier), points: p.rank.points } : null,
        games: p.games, wins: p.wins, streak: p.streak, free: { games: p.freeGames, wins: p.freeWins },
        titles: normalize(p.titles), titleSel: p.titleSel,
      },
      endReasons: reasons, matchCount: mine.length, recent,
    } };
  }

  profileDetail(p: Player, recentLimit = 20) {
    const mine = [...this.matches.values()].filter((m) => (m.hostId === p.id || m.guestId === p.id) && m.state === 'done')
      .sort((a, b) => (b.endedAt ?? b.foundAt) - (a.endedAt ?? a.foundAt));
    const rec = { ranked: { wins: 0, losses: 0, draws: 0 }, free: { wins: 0, losses: 0, draws: 0 }, custom: { wins: 0, losses: 0, draws: 0 } };
    const chars = new Map<string, { games: number; wins: number }>();
    const recent: Array<Record<string, unknown>> = [];
    const delta = new Map<string, number>();
    for (const h of this.history) if (h.playerId === p.id) delta.set(h.matchId, (delta.get(h.matchId) ?? 0) + (h.muAfter - h.muBefore));
    for (const m of mine) {
      const role: Role = m.hostId === p.id ? 'host' : 'guest';
      const oppId = role === 'host' ? m.guestId : m.hostId;
      const result = m.winnerId == null ? 'draw' : m.winnerId === p.id ? 'win' : 'lose';
      const kind: 'ranked' | 'free' | 'custom' = this.customMatches.has(m.id) ? 'custom' : m.mode;
      const r = rec[kind];
      if (result === 'win') r.wins++; else if (result === 'lose') r.losses++; else r.draws++;
      let w = 0, l = 0;
      for (const g of m.games) {
        const won = g.winner === role;
        if (won) w++; else l++;
        const c = role === 'host' ? g.hostChar : g.guestChar;
        if (c) { const e = chars.get(c) ?? { games: 0, wins: 0 }; e.games++; if (won) e.wins++; chars.set(c, e); }
      }
      if (recent.length < recentLimit) {
        recent.push({ matchId: m.id, at: m.endedAt ?? m.foundAt, mode: kind, opponent: this.players.get(oppId)?.name ?? '?', opponentId: oppId, result, score: { me: w, opp: l },
          ratingDelta: m.mode === 'ranked' ? Math.round(delta.get(m.id) ?? 0) : null });
      }
    }
    return {
      ...this.profile(p),
      rating: p.rank === null ? null : Math.round(p.glicko.mu),
      presence: this.presenceOf(p.id),
      record: rec,
      characters: [...chars.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.games - a.games || b.wins - a.wins).slice(0, 12),
      recent,
    };
  }

  playerById(id: string): Player | undefined { return this.players.get(id); }

  matchesOf(playerId: string) {
    return [...this.matches.values()].filter((m) => m.hostId === playerId || m.guestId === playerId)
      .map((m) => ({ id: m.id, mode: m.mode, state: m.state, hostId: m.hostId, guestId: m.guestId, winnerId: m.winnerId ?? null, games: m.games }));
  }

  /** 自分の試合のうち、リプレイがあるものを新しい順に。replaysOf は、試合ごとのリプレイ一覧を返す関数。 */
  myReplays(p: Player, replaysOf: (matchId: string) => { id: string; playerId: string; gameNo: number | null; size: number; video?: boolean }[], limit = 30) {
    const mine = [...this.matches.values()].filter((m) => (m.hostId === p.id || m.guestId === p.id) && m.state === 'done')
      .sort((a, b) => (b.endedAt ?? b.foundAt) - (a.endedAt ?? a.foundAt));
    const out = [];
    for (const m of mine) {
      const reps = replaysOf(m.id);
      if (!reps.length) continue;
      const role: Role = m.hostId === p.id ? 'host' : 'guest';
      const oppId = role === 'host' ? m.guestId : m.hostId;
      const games = m.games.map((g) => {
        // 自分が上げたものを優先し、なければ相手が上げたもの（同じ試合の同じ本は、中身が同じ）
        const cand = reps.filter((r) => r.gameNo === g.gameNo);
        const pick = cand.find((r) => r.playerId === p.id) ?? cand[0];
        return { gameNo: g.gameNo, winner: g.winner, hostChar: g.hostChar ?? null, guestChar: g.guestChar ?? null,
          replayId: pick?.id ?? null, size: pick?.size ?? null, video: pick?.video ?? false };
      });
      out.push({ matchId: m.id, mode: m.mode, at: m.endedAt ?? m.foundAt, role, opponent: this.players.get(oppId)?.name ?? '?',
        won: m.winnerId ? m.winnerId === p.id : null, games });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * サーバーにあるリプレイを、試合ごとにまとめて検索する（新しい順）。
   * filter: player=名前（どちらかの対戦者、部分一致・大文字小文字は区別しない）、char=キャラクター（どちらかの側、部分一致）、
   *         mode=ranked|free、from/to=日時（ミリ秒）、mine=自分の試合だけ、video=動画になったゲームが1本でもある試合だけ。
   */
  searchReplays(
    me: Player,
    f: { player?: string; char?: string; mode?: string; from?: number; to?: number; mine?: boolean; video?: boolean; limit?: number; offset?: number },
    replaysOf: (matchId: string) => { id: string; playerId: string; gameNo: number | null; size: number; video?: boolean }[],
  ) {
    const lc = (x?: string) => (x ?? '').trim().toLowerCase();
    const player = lc(f.player), ch = lc(f.char);
    const limit = Math.max(1, Math.min(100, Math.floor(f.limit ?? 30) || 30));
    const offset = Math.max(0, Math.floor(f.offset ?? 0) || 0);
    const hits = [];
    const all = [...this.matches.values()].filter((m) => m.state === 'done')
      .sort((a, b) => (b.endedAt ?? b.foundAt) - (a.endedAt ?? a.foundAt));
    for (const m of all) {
      const at = m.endedAt ?? m.foundAt;
      if (f.mode && m.mode !== f.mode) continue;
      if (f.from !== undefined && at < f.from) continue;
      if (f.to !== undefined && at > f.to) continue;
      if (f.mine && m.hostId !== me.id && m.guestId !== me.id) continue;
      const hp = this.players.get(m.hostId), gp = this.players.get(m.guestId);
      const host = hp?.name ?? '?', guest = gp?.name ?? '?';
      if (player && !host.toLowerCase().includes(player) && !guest.toLowerCase().includes(player)) continue;
      if (ch && !m.games.some((g) => (g.hostChar ?? '').toLowerCase().includes(ch) || (g.guestChar ?? '').toLowerCase().includes(ch))) continue;
      const reps = replaysOf(m.id);
      if (!reps.length) continue;
      const games = m.games.map((g) => {
        const cand = reps.filter((r) => r.gameNo === g.gameNo);
        const pick = cand.find((r) => r.playerId === m.hostId) ?? cand[0];   // 同じ本の中身は、どの人が上げても同じ
        return { gameNo: g.gameNo, winner: g.winner, hostChar: g.hostChar ?? null, guestChar: g.guestChar ?? null,
          replayId: pick?.id ?? null, size: pick?.size ?? null, video: pick?.video ?? false };
      });
      if (f.video && !games.some((g) => g.video)) continue;
      const role = m.hostId === me.id ? 'host' : m.guestId === me.id ? 'guest' : null;
      hits.push({ matchId: m.id, mode: m.mode, at, host, guest, role,
        hostTitle: hp ? this.titleView(hp) : null, guestTitle: gp ? this.titleView(gp) : null,      // いまの称号（対戦した時点のものではない）
        winner: m.winnerId ? (m.winnerId === m.hostId ? 'host' : 'guest') : null, games });
    }
    return { total: hits.length, offset, items: hits.slice(offset, offset + limit) };
  }

  // ---- キュー ----
  /** リプレイの送信を許可している人（探し始めるときに、本人が申告する。保存しない。申告が無ければ、許可していない扱い） */
  replayConsent = new Map<string, boolean>();
  /** 両者が許可していた試合（組まれた時点で決める。両者が許可しているときだけ、リプレイを預かる） */
  private replayBothMatches = new Set<string>();
  replayBoth(matchId: string): boolean { return this.replayBothMatches.has(matchId); }

  joinQueue(p: Player, natScore?: number, endpoint?: { host: string; port: number }, mode: Mode | 'both' = 'ranked', replayConsent = false) {
    if (mode !== 'ranked' && mode !== 'free' && mode !== 'both') throw new ServiceError('invalid', 'modeはranked/free/both');
    // ペナルティで入れないのはランクのみ（フリーは罰しない）。同時に探す場合は、フリーだけで探す
    if (p.bannedUntil > this.now()) {
      if (mode === 'ranked') throw new ServiceError('banned', 'ペナルティ中のためキューに入れません');
      if (mode === 'both') mode = 'free';
    }
    if (this.activeMatchOf(p.id)) throw new ServiceError('in_match', '対戦中です');
    if (natScore !== undefined) p.natScore = natScore;
    p.endpoint = endpoint;
    this.replayConsent.set(p.id, replayConsent === true);
    // 対戦間隔が空いていればRDを戻してから使う
    if (mode === 'ranked' || mode === 'both') {
      const idleDays = (this.now() - p.lastPlayedAt) / DAY;
      p.glicko = inflateRd(p.glicko, idleDays);
      p.lastPlayedAt = this.now();
    }
    this.save({ players: [p] });
    this.queue.set(p.id, {
      playerId: p.id, mu: p.glicko.mu, joinedAt: this.now(), natScore: p.natScore, recentOpponents: p.recentOpponents, mode,
    });
  }

  leaveQueue(playerId: string) {
    this.queue.delete(playerId);
  }

  private activeMatchOf(playerId: string): Match | undefined {
    for (const m of this.matches.values()) {
      if ((m.hostId === playerId || m.guestId === playerId) && ['found', 'connecting', 'playing'].includes(m.state)) return m;
    }
    return undefined;
  }

  /** 定期実行（1秒ごと程度）。組み合わせ、受諾期限、片側報告の確定を進める。 */
  tick() {
    const now = this.now();
    const all = this.maintenance ? [] : [...this.queue.values()];       // メンテナンス中は、新しい対戦を組まない（待機は、そのまま残す）。成立ずみの試合の期限の処理などは、下で、これまでどおり
    // ランクを先に組む。ランクで組まれた人は、同時に探していても、フリーには組まない
    for (const [k, until] of this.pairCooldown) if (until <= now) this.pairCooldown.delete(k);
    const botNames = this.hooks.lowPriorityNames ? new Set(this.hooks.lowPriorityNames) : envBotNames();
    const isBot = (e: QueueEntry) => botNames.has(this.players.get(e.playerId)?.name ?? '\0');
    const waited = (e: QueueEntry) => now - e.joinedAt;
    // ボットを含む組は、人（ボット同士なら両方）が BOT_MATCH_DELAY_MS 待ったときだけ
    const botBlocked = (a: QueueEntry, b: QueueEntry) => {
      const ba = isBot(a), bb = isBot(b);
      if (!ba && !bb) return false;
      if (ba && bb) return Math.min(waited(a), waited(b)) < BOT_MATCH_DELAY_MS;
      return waited(ba ? b : a) < BOT_MATCH_DELAY_MS;
    };
    const blocked = (a: QueueEntry, b: QueueEntry) => (this.pairCooldown.get(RankService.pairKey(a.playerId, b.playerId)) ?? 0) > now || botBlocked(a, b);
    const rankedPairs = findPairs(all.filter((e) => (e.mode ?? 'ranked') !== 'free'), now, Math.random, { blocked });
    const taken = new Set<string>();
    for (const x of rankedPairs) { taken.add(x.host.playerId); taken.add(x.guest.playerId); }
    const freePairs = findPairs(all.filter((e) => (e.mode === 'free' || e.mode === 'both') && !taken.has(e.playerId)), now, Math.random, { ignoreRating: true, ignoreRecent: true, blocked });
    const pairs: Array<[Mode, ReturnType<typeof findPairs>[number]]> = [
      ...rankedPairs.map((x) => ['ranked', x] as [Mode, typeof x]),
      ...freePairs.map((x) => ['free', x] as [Mode, typeof x]),
    ];
    for (const [mode, pair0] of pairs) {
      // ホストの待ち受けに失敗した人（noHostUntil）は、ゲスト側に回す。両方ともそうなら、そのまま
      const swap = this.cannotHost(pair0.host.playerId, now) && !this.cannotHost(pair0.guest.playerId, now);
      const pair = swap ? { host: pair0.guest, guest: pair0.host } : pair0;
      if (swap) this.hooks.log?.(`match roles swapped: host=${pair.host.playerId.slice(0, 8)} (other side cannot host)`);
      this.searchModes.set(`${pair.host.playerId}|${pair.guest.playerId}`, [pair.host.mode ?? 'ranked', pair.guest.mode ?? 'ranked']);
      this.queue.delete(pair.host.playerId);
      this.queue.delete(pair.guest.playerId);
      const m: Match = {
        id: randomUUID(), mode, hostId: pair.host.playerId, guestId: pair.guest.playerId, state: 'found',
        accepted: new Set(), foundAt: now, games: [], reports: new Map(), disputedGames: [],
        muStart: { host: pair.host.mu, guest: pair.guest.mu },
        client: this.clientsOf(pair.host.playerId, pair.guest.playerId),
      };
      this.matches.set(m.id, m);
      const replayBoth = this.replayConsent.get(m.hostId) === true && this.replayConsent.get(m.guestId) === true;
      if (replayBoth) this.replayBothMatches.add(m.id);
      this.save({ match: m });
      for (const role of ['host', 'guest'] as Role[]) {
        const me = role === 'host' ? m.hostId : m.guestId;
        const other = this.players.get(role === 'host' ? m.guestId : m.hostId)!;
        this.notify(me, {
          type: 'match.found', matchId: m.id, role, mode: m.mode, replayBoth,
          opponent: { name: other.name, rank: other.rank ? tierName(other.rank.tier) : '認定戦中', rankTier: other.rank ? other.rank.tier : null, ...this.titleView(other) },
          acceptWithinMs: ACCEPT_TIMEOUT_MS,
        });
      }
    }
    this.expireRematches(now);
    this.expireInvites(now);
    for (const m of this.matches.values()) {
      if (m.state === 'found' && (m.declined || now - m.foundAt >= ACCEPT_TIMEOUT_MS)) this.expireAccept(m);
      if (m.state === 'playing' && m.between && m.contDeadline && now >= m.contDeadline) { this.expireContinue(m); continue; }
      if (m.state === 'playing') for (const no of m.reports.keys()) this.settleGame(m, no);
    }
  }

  private searchModes = new Map<string, Array<'ranked' | 'free' | 'both'>>();   // 組まれたときの、各自の探し方（受諾の期限切れで、元のモードで戻すため）

  /** 辞退・期限切れで終わった2人の、再び組むまでの冷却（キーは、2人のIDを並べ替えたもの） */
  private pairCooldown = new Map<string, number>();
  /** ホストの待ち受けに失敗した（host_listener_port_mismatch_*）と申告した人 → その期限。期限までは、ゲスト側に回す。メモリだけ（再起動で消える） */
  private noHostUntil = new Map<string, number>();
  static readonly NO_HOST_MS = 24 * 60 * 60_000;
  private cannotHost(playerId: string, now: number): boolean {
    const until = this.noHostUntil.get(playerId);
    if (until === undefined) return false;
    if (until <= now) { this.noHostUntil.delete(playerId); return false; }
    return true;
  }
  static pairKey(a: string, b: string): string { return a < b ? `${a}|${b}` : `${b}|${a}`; }

  private expireAccept(m: Match) {
    const sm = this.searchModes.get(`${m.hostId}|${m.guestId}`);
    this.searchModes.delete(`${m.hostId}|${m.guestId}`);
    const now = this.now();
    // 辞退したなら、その側だけが「辞退」。もう一方は、まだ受諾していなくても、何も悪くないので、待ち時間を保ったままキューに戻す。
    // 辞退ではなく、期限切れなら、受諾していない側が「応答なし」（ランクは辞退の記録、キューから外す）。受諾した側は、キューに戻す。
    const culprits: Role[] = [];
    for (const role of ['host', 'guest'] as Role[]) {
      const id = role === 'host' ? m.hostId : m.guestId;
      const at_fault = m.declinedBy ? role === m.declinedBy : !m.accepted.has(role);
      if (!at_fault) {
        const p = this.players.get(id)!;
        this.queue.set(id, { playerId: id, mu: p.glicko.mu, joinedAt: m.foundAt - ACCEPT_TIMEOUT_MS, natScore: p.natScore, recentOpponents: p.recentOpponents, mode: (sm?.[role === 'host' ? 0 : 1]) ?? m.mode });
        this.notify(id, { type: 'match.cancelled', matchId: m.id, reason: m.declinedBy ? 'opponent_declined' : 'opponent_timeout' });
      } else {
        culprits.push(role);
        if (m.mode === 'ranked') this.addPenalty(id, 'decline');
        this.notify(id, { type: 'match.cancelled', matchId: m.id, reason: 'declined' });   // 期限切れも、これまでどおり 'declined'（クライアントの動きを変えない。区別は endReason に残す）
      }
    }
    this.pairCooldown.set(RankService.pairKey(m.hostId, m.guestId), now + PAIR_COOLDOWN_MS);
    this.endMatch(m, 'aborted', m.declinedBy ? `declined:${m.declinedBy}` : `accept_timeout:${culprits.length === 2 ? 'both' : culprits[0]}`);
  }

  /** 試合が最後まで行かずに終わったとき: 状態と理由を残す（DB と運用ログ） */
  private endMatch(m: Match, state: MatchState, reason: string) {
    m.state = state;
    m.endReason = reason;
    if (state === 'aborted') m.endedAt ??= this.now();       // 中断した時刻も残す（これまでは空で、何秒で中断したか、後から分からなかった）
    this.hooks.log?.(`match ${state} id=${m.id.slice(0, 8)} mode=${m.mode} host=${m.hostId.slice(0, 8)} guest=${m.guestId.slice(0, 8)} reason=${reason} waited_ms=${Math.max(0, this.now() - m.foundAt)}`);
    this.save({ match: m });
  }

  private roleOf(m: Match, playerId: string): Role {
    if (m.hostId === playerId) return 'host';
    if (m.guestId === playerId) return 'guest';
    throw new ServiceError('forbidden', 'このマッチの参加者ではありません');
  }

  /** 参加者だけが触れる試合を返す（リプレイの保存用）。 */
  participantMatch(p: Player, id: string): { match: Match; role: Role } {
    const match = this.getMatch(id);
    return { match, role: this.roleOf(match, p.id) };
  }

  /** 動画に焼き込む情報（録画役用）。試合が見つからなければ undefined。名前と日時と本数だけ。 */
  recordingInfo(matchId: string, gameNo: number | null): { at: number; mode: Mode; host: string; guest: string; gameNo: number | null; hostChar: string | null; guestChar: string | null } | undefined {
    const m = this.matches.get(matchId);
    if (!m) return undefined;
    const g = gameNo === null ? undefined : m.games.find((x) => x.gameNo === gameNo);
    return { at: m.startedAt ?? m.foundAt, mode: m.mode, host: this.players.get(m.hostId)?.name ?? '?', guest: this.players.get(m.guestId)?.name ?? '?',
      gameNo, hostChar: g?.hostChar ?? null, guestChar: g?.guestChar ?? null };
  }

  getMatch(id: string): Match {
    const m = this.matches.get(id);
    if (!m) throw new ServiceError('not_found', 'マッチがありません');
    return m;
  }

  accept(p: Player, matchId: string) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    if (m.state === 'aborted') { this.notify(p.id, { type: 'match.cancelled', matchId: m.id, reason: 'expired' }); return; } // 遅れた受諾にも返事をする（画面が「接続中」で止まらないように）
    if (m.state !== 'found') return;
    m.accepted.add(role);
    if (m.accepted.size === 2) this.beginConnecting(m);
  }

  /** 両者がそろったので、接続フェーズへ進める（match.start を両者へ送る） */
  private beginConnecting(m: Match) {
    m.state = 'connecting';
    this.save({ match: m });
    const keys: [string, string] = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')];
    this.hooks.onMatchStart?.(m.id, keys);
    const sides: Array<[string, string, string, Role]> = [[m.hostId, m.guestId, keys[0], 'host'], [m.guestId, m.hostId, keys[1], 'guest']];
    for (const [id, other, key, role] of sides) {
      this.notify(id, { type: 'match.start', matchId: m.id, role, mode: m.mode, replayBoth: this.replayBothMatches.has(m.id), custom: this.customMatches.has(m.id), peer: this.peerFor(id, other), relayKey: key });
    }
  }

  // ---- 再戦（カスタムルーム: 同じ相手と、レート・段位に影響しない BO3 をもう一度） ----
  private customMatches = new Set<string>();                            // 再戦（カスタムルーム）の試合。リプレイは受け付けない
  isCustom(matchId: string) { return this.customMatches.has(matchId); }
  private rematches = new Map<string, { by: string; at: number }>();   // 直前の試合ID → 先に申し込んだ人
  private rematchClosed = new Set<string>();                           // 「対戦をやめる」で閉じた試合ID
  static readonly REMATCH_WAIT_MS = 30_000;

  requestRematch(p: Player, prevId: string, endpoint?: { host: string; port: number }) {
    this.refuseInMaintenance();
    const prev = this.getMatch(prevId);
    const role = this.roleOf(prev, p.id);
    if (prev.state !== 'done') throw new ServiceError('bad_state', '終わった試合にだけ、再戦を申し込めます');
    const otherId = role === 'host' ? prev.guestId : prev.hostId;
    if (this.rematchClosed.has(prevId)) { this.notify(p.id, { type: 'rematch.declined', matchId: prevId, reason: 'left' }); return; }
    if (this.activeMatchOf(p.id) || this.activeMatchOf(otherId)) {
      this.notify(p.id, { type: 'rematch.declined', matchId: prevId, reason: 'busy' }); return;
    }
    const pending = this.rematches.get(prevId);
    if (pending && pending.by === otherId) {     // 相手が先に申し込んでいた → 成立
      this.rematches.delete(prevId);
      p.endpoint = endpoint;
      this.queue.delete(p.id); this.queue.delete(otherId);
      this.startCustom(prev.hostId, prev.guestId);
      return;
    }
    p.endpoint = endpoint;           // 前の試合の後始末で、通信の口を作り直しているので、新しい住所に更新する
    this.queue.delete(p.id);                      // 探している途中なら、やめる
    this.rematches.set(prevId, { by: p.id, at: this.now() });
    this.notify(otherId, { type: 'rematch.offered', matchId: prevId, from: p.name });
  }

  /** 「対戦をやめる」: 再戦を閉じ、申し込んでいた相手へ知らせる */
  leaveRematch(p: Player, prevId: string) {
    const prev = this.matches.get(prevId);
    if (!prev || (prev.hostId !== p.id && prev.guestId !== p.id)) return;
    this.rematchClosed.add(prevId);
    const pending = this.rematches.get(prevId);
    this.rematches.delete(prevId);
    const otherId = prev.hostId === p.id ? prev.guestId : prev.hostId;
    if (pending && pending.by !== p.id) this.notify(pending.by, { type: 'rematch.declined', matchId: prevId, reason: 'left' });
    else this.notify(otherId, { type: 'rematch.left', matchId: prevId });    // 申し込んでいない側にも、相手が抜けたことを知らせる（結果画面の選択状況に出す）
  }

  /** カスタムマッチを始める（受諾ずみ）。レート・段位は変わらず、本数制限がない（どちらかが「やめる」まで）。リプレイは受け付けない。 */
  private startCustom(hostId: string, guestId: string) {
    this.queue.delete(hostId); this.queue.delete(guestId);
    const m: Match = {
      id: randomUUID(), mode: 'free', hostId, guestId, state: 'connecting',
      accepted: new Set<Role>(['host', 'guest']), foundAt: this.now(), games: [], reports: new Map(), disputedGames: [],
      muStart: { host: this.players.get(hostId)!.glicko.mu, guest: this.players.get(guestId)!.glicko.mu },
      client: this.clientsOf(hostId, guestId),
    };
    this.matches.set(m.id, m);
    this.customMatches.add(m.id);
    this.beginConnecting(m);
  }

  // ---- 招待（プロフィール画面から、特定の相手へ、カスタムマッチを申し込む） ----
  static readonly INVITE_WAIT_MS = 30_000;
  private invites = new Map<string, { fromId: string; at: number }>();       // 招待された人 → 誰から

  invite(p: Player, targetId: string, endpoint?: { host: string; port: number }) {
    this.refuseInMaintenance();
    if (targetId === p.id) throw new ServiceError('invalid', '自分には申し込めません');
    const t = this.players.get(targetId);
    if (!t) throw new ServiceError('not_found', '相手が見つかりません');
    if (this.activeMatchOf(p.id)) throw new ServiceError('in_match', '対戦中です');
    if (!(this.hooks.isOnline?.(targetId) ?? true)) throw new ServiceError('offline', `${t.name} は、いまオンラインではありません`);
    if (this.activeMatchOf(targetId)) throw new ServiceError('busy', `${t.name} は、いま対戦中です`);
    for (const [to, inv] of this.invites) if (inv.fromId === p.id && to !== targetId) { this.invites.delete(to); this.notify(to, { type: 'custom.cancelled', fromId: p.id }); }   // 申し込みは、同時に1人まで
    p.endpoint = endpoint;
    this.queue.delete(p.id);                      // 探している途中なら、やめる
    this.invites.set(targetId, { fromId: p.id, at: this.now() });
    this.notify(targetId, { type: 'custom.invited', fromId: p.id, from: p.name, withinMs: RankService.INVITE_WAIT_MS });
  }

  respondInvite(p: Player, fromId: string, accept: boolean, endpoint?: { host: string; port: number }) {
    const inv = this.invites.get(p.id);
    if (!inv || inv.fromId !== fromId) return;         // 期限切れ・取り消し済み
    this.invites.delete(p.id);
    if (!accept) { this.notify(fromId, { type: 'custom.declined', reason: 'declined', name: p.name }); return; }
    if (this.maintenance) {       // 招待のあとで、メンテナンスに入った。新しい対戦は始めない
      this.notify(fromId, { type: 'custom.declined', reason: 'maintenance', name: p.name });
      this.notify(p.id, { type: 'custom.cancelled', fromId });
      return;
    }
    if (this.activeMatchOf(p.id) || this.activeMatchOf(fromId) || !(this.hooks.isOnline?.(fromId) ?? true)) {
      this.notify(fromId, { type: 'custom.declined', reason: 'busy', name: p.name });
      this.notify(p.id, { type: 'custom.cancelled', fromId });
      return;
    }
    p.endpoint = endpoint;
    this.startCustom(fromId, p.id);                   // 申し込んだ人が、ホスト
  }

  cancelInvite(p: Player) {
    for (const [to, inv] of this.invites) {
      if (inv.fromId === p.id) { this.invites.delete(to); this.notify(to, { type: 'custom.cancelled', fromId: p.id }); }
    }
  }

  private dropInvitesOf(playerId: string) {
    for (const [to, inv] of this.invites) {
      if (inv.fromId === playerId) { this.invites.delete(to); this.notify(to, { type: 'custom.cancelled', fromId: playerId }); }
      else if (to === playerId) { this.invites.delete(to); this.notify(inv.fromId, { type: 'custom.declined', reason: 'offline' }); }
    }
  }

  private expireInvites(now: number) {
    for (const [to, inv] of this.invites) {
      if (now - inv.at >= RankService.INVITE_WAIT_MS) {
        this.invites.delete(to);
        this.notify(inv.fromId, { type: 'custom.declined', reason: 'timeout', name: this.players.get(to)?.name });
        this.notify(to, { type: 'custom.cancelled', fromId: inv.fromId });
      }
    }
  }

  private expireRematches(now: number) {
    for (const [id, r] of this.rematches) {
      if (now - r.at >= RankService.REMATCH_WAIT_MS) {
        this.rematches.delete(id);
        this.rematchClosed.add(id);
        this.notify(r.by, { type: 'rematch.declined', matchId: id, reason: 'timeout' });
      }
    }
  }

  decline(p: Player, matchId: string) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    if (m.state !== 'found') return;
    m.accepted.delete(role);
    m.declined = true;
    m.declinedBy = role;   // 次のtickで即時に期限切れとして処理する（foundAt は触らない: -Infinity はDBに保存できず、待ち時間の計算も壊れる）
    this.tick();
  }

  connected(p: Player, matchId: string, perGame = false) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    if (perGame) (m.perGame ??= new Set<Role>()).add(role);
    this.hooks.log?.(`match connected id=${m.id.slice(0, 8)} role=${role} after_ms=${Math.max(0, this.now() - m.foundAt)}`);
    if (m.state === 'connecting') {
      m.state = 'playing';
      m.startedAt = this.now();
      this.save({ match: m });
    }
  }

  // ---- 結果 ----
  reportGame(p: Player, matchId: string, input: { gameNo: number; winner: Role; hostChar?: string; guestChar?: string; replayHash?: string }) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    if (!['playing', 'connecting'].includes(m.state)) throw new ServiceError('bad_state', '報告を受け付けられない状態です');
    if (m.state === 'connecting') { m.state = 'playing'; m.startedAt ??= this.now(); this.save({ match: m }); }
    if (input.winner !== 'host' && input.winner !== 'guest') throw new ServiceError('invalid', 'winnerはhost/guest');
    const maxGameNo = this.isUnlimited(m) ? 999 : 3;                                  // カスタムマッチ（本数制限なし）は、3本を超えてよい
    if (!Number.isInteger(input.gameNo) || input.gameNo < 1 || input.gameNo > maxGameNo) throw new ServiceError('invalid', `gameNoは1〜${maxGameNo}`);
    if (m.games.some((g) => g.gameNo === input.gameNo)) return; // 確定済み
    if (m.between) { m.between = false; m.cont = undefined; m.contDeadline = undefined; }   // 次の本が始まっている
    const slot = m.reports.get(input.gameNo) ?? {};
    slot[role] = { winner: input.winner, hostChar: input.hostChar, guestChar: input.guestChar, replayHash: input.replayHash, receivedAt: this.now() };
    m.reports.set(input.gameNo, slot);
    this.save({ reports: [{ matchId: m.id, gameNo: input.gameNo, reporterId: p.id,
      winnerId: input.winner === 'host' ? m.hostId : m.guestId, payload: input, receivedAt: this.now() }] });
    this.settleGame(m, input.gameNo);
  }

  private settleGame(m: Match, gameNo: number) {
    if (m.state !== 'playing' || m.games.some((g) => g.gameNo === gameNo)) return;
    const slot = m.reports.get(gameNo)!;
    // 本は順番に確定させる
    if (gameNo !== m.games.length + 1) return;
    const v = reconcile(slot.host, slot.guest, this.now());
    if (v.kind === 'waiting') return;
    if (v.kind === 'disputed') {
      m.disputedGames.push(gameNo);
      m.state = 'disputed';
      this.save({ match: m });
      for (const id of [m.hostId, m.guestId]) this.notify(id, { type: 'match.disputed', matchId: m.id, gameNo });
      return;
    }
    if (v.kind === 'confirmed_single') {
      if (m.mode === 'ranked') this.addPenalty(v.missing === 'host' ? m.hostId : m.guestId, 'no_report');
    }
    const src = slot[v.winner === 'host' ? 'host' : 'guest'] ?? slot.host ?? slot.guest;
    m.games.push({ gameNo, winner: v.winner, hostChar: src?.hostChar, guestChar: src?.guestChar, replayHash: src?.replayHash });
    const hist = this.history.length;
    if (m.mode === 'ranked') this.applyGameRating(m, v.winner);
    const changes = this.applyGamePoints(m, v.winner);       // 1本ごとに、ポイント・戦績を反映する
    m.lastChanges = changes;
    (m.gameChanges ??= []).push(changes);
    if (!this.maybeFinish(m, changes)) {
      if (m.perGame?.size === 2 && !this.customMatches.has(m.id)) {       // カスタムマッチは、EFZ を閉じない（1本ごとの「続ける」待ちはしない）。やめるまで、そのまま続く
              // 両方が「1本ごとに EFZ を閉じる」に対応 → 「続ける」を待つ
        m.between = true; m.cont = new Set<Role>(); m.contDeadline = this.now() + CONTINUE_TIMEOUT_MS;
      }
      this.notifyGame(m, v.winner, changes);   // 決着していなければ、この1本の結果を知らせる（between: EFZ を閉じてよい）
    }
    this.saveMatch(m, hist);
  }

  /** 新しく付いた称号（知らせ用。次の通知で、本人に渡して、空にする） */
  private newTitles = new Map<string, string[]>();
  private awardTitles(p: Player) {
    const add = newlyEarned(p.titles, {
      rankedGames: p.games, rankedWins: p.wins, freeGames: p.freeGames, freeWins: p.freeWins, streak: p.streak, rank: p.rank,
      position: this.rankedOrder().findIndex((x) => x.id === p.id) + 1,
    });
    if (!add.length) return;
    p.titles = normalize([...p.titles, ...add]);
    this.newTitles.set(p.id, [...(this.newTitles.get(p.id) ?? []), ...add]);
    this.save({ players: [p] });
  }
  /** ランキングの並び（leaderboard と同じ。認定戦中・停止中の人は、数えない） */
  private rankedOrder(): Player[] {
    return [...this.players.values()].filter((p) => p.rank && !p.disabledAt)
      .sort((a, b) => b.rank!.tier - a.rank!.tier || b.rank!.points - a.rank!.points || b.glicko.mu - a.glicko.mu);
  }
  private takeNewTitles(id: string): string[] {
    const v = this.newTitles.get(id) ?? [];
    this.newTitles.delete(id);
    return v;
  }

  /** 表示する称号を選ぶ（持っているものだけ。null で、おまかせ） */
  /** カタログが入れ替わったとき: 消された（無効になった）称号を選んでいた人は、選択を外す（表示は、「初心者」に戻る） */
  onCatalogChanged() {
    const changed: Player[] = [];
    for (const p of this.players.values()) {
      p.titles = normalize(p.titles);
      if (p.titleSel && !catalog().has(p.titleSel)) { p.titleSel = null; changed.push(p); }
    }
    if (changed.length) this.save({ players: changed });
  }

  /** 表示する称号と、その〇〇（キャラ・年数）。プロフィール・ランキング・対戦相手で、共通 */
  titleView(p: Player): { title: string; titleChar: string | null; titleYears: number | null } {
    const title = effectiveTitle(p.titles, p.titleSel);
    const param = catalog().param(title);
    return { title, titleChar: param === 'char' ? p.titleChar : null, titleYears: param === 'years' ? p.titleYears : null };
  }

  setTitle(p: Player, id: string | null, char?: string | null, years?: number | null) {
    if (id !== null && (!catalog().has(id) || !p.titles.includes(id))) throw new ServiceError('bad_title', '持っていない称号は選べません');
    const param = id === null ? null : catalog().param(id);
    if (param === 'char') {
      if (!char || !catalog().isChar(char)) throw new ServiceError('bad_title_char', 'キャラクターを一覧から選んでください');
      p.titleChar = char;
    } else if (param === 'years') {
      if (!Number.isInteger(years) || years! < 1 || years! > MAX_YEARS) throw new ServiceError('bad_title_years', `年数は1〜${MAX_YEARS}から選んでください`);
      p.titleYears = years!;
    }
    p.titleSel = id;
    this.save({ players: [p] });
  }

  /** 1本ごとの、ポイント・段位・戦績の反映。ランクは段位ポイント、フリーはフリーの戦績。増減（change）を返す。 */
  private applyGamePoints(m: Match, winner: Role): Map<Role, Record<string, unknown> | null> {
    const out = new Map<Role, Record<string, unknown> | null>();
    for (const role of ['host', 'guest'] as Role[]) {
      const p = this.players.get(role === 'host' ? m.hostId : m.guestId)!;
      const won = role === winner;
      if (m.mode === 'free') {
        if (!this.customMatches.has(m.id)) { p.freeGames++; if (won) p.freeWins++; }     // カスタムマッチは、フリーの戦績にも数えない
        this.awardTitles(p);
        out.set(role, null);
        continue;
      }
      const opp = role === 'host' ? m.guestId : m.hostId;
      const ratingBefore = m.lastMu?.[role] ?? m.muStart[role];
      const before = p.rank ? tierName(p.rank.tier) + p.rank.points : '認定戦';
      const rankBefore = p.rank ? { ...p.rank } : null;
      p.games++;
      if (won) { p.wins++; p.streak++; } else { p.streak = 0; }
      p.lastPlayedAt = this.now();
      if (p.recentOpponents[0] !== opp) p.recentOpponents = [opp, ...p.recentOpponents].slice(0, 3);     // 同じ対戦の2本目以降は、重ねない
      if (p.rank) p.rank = applyMatchResult(p.rank, p.glicko.mu, won);
      else if (p.games >= PLACEMENT_GAMES) p.rank = placementRank(p.glicko.mu);
      this.awardTitles(p);
      const after = p.rank ? tierName(p.rank.tier) + p.rank.points : '認定戦';
      this.history.push({ playerId: p.id, matchId: m.id, muBefore: ratingBefore, muAfter: p.glicko.mu, pointsBefore: before, pointsAfter: after });
      const abs = (r: { tier: number; points: number } | null) => (r ? r.tier * 100 + r.points : null);
      out.set(role, {
        ratingBefore: Math.round(ratingBefore), ratingAfter: Math.round(p.glicko.mu),
        rankBefore: rankBefore ? tierName(rankBefore.tier) : null, rankAfter: p.rank ? tierName(p.rank.tier) : null,
        tierBefore: rankBefore ? rankBefore.tier : null, tierAfter: p.rank ? p.rank.tier : null,      // 段位の番号（画像で出すときに、GET /titles の ranks を引く）
        pointsBefore: rankBefore ? rankBefore.points : null, pointsAfter: p.rank ? p.rank.points : null,
        pointsDelta: abs(rankBefore) !== null && abs(p.rank) !== null ? abs(p.rank)! - abs(rankBefore)! : null,
        placementJustFinished: rankBefore === null && p.rank !== null,
      });
      m.lastMu = { ...(m.lastMu ?? m.muStart), [role]: p.glicko.mu };
    }
    if (m.mode !== 'free') {
      // 順位で付く称号（EFZ PRO）は、両者の段位・ポイントが決まってから、もう一度見る。ほかの人が下がったことで10位以内に入った人（対戦していない人も）にも、付ける
      for (const id of new Set([m.hostId, m.guestId, ...this.rankedOrder().slice(0, 10).map((x) => x.id)])) {
        const p = this.players.get(id);
        if (p) this.awardTitles(p);
      }
    }
    return out;
  }

  private scoreOf(m: Match) {
    return { host: m.games.filter((g) => g.winner === 'host').length, guest: m.games.filter((g) => g.winner === 'guest').length };
  }

  /** 決着していない1本の結果を、両者へ（自分の増減と、相手の増減）。ここで「対戦をやめる」を選べる。 */
  private notifyGame(m: Match, winner: Role, changes: Map<Role, Record<string, unknown> | null>) {
    for (const role of ['host', 'guest'] as Role[]) {
      const p = this.players.get(role === 'host' ? m.hostId : m.guestId)!;
      const other: Role = role === 'host' ? 'guest' : 'host';
      const oppP = this.players.get(other === 'host' ? m.hostId : m.guestId)!;
      const ch = changes.get(role) ?? undefined;
      const sc = this.scoreOf(m);
      this.notify(p.id, { type: 'game.result', matchId: m.id, mode: m.mode, gameNo: m.games.length, won: role === winner, score: sc,
        myWins: role === 'host' ? sc.host : sc.guest, oppWins: role === 'host' ? sc.guest : sc.host,
        profile: this.profile(p), newTitles: this.takeNewTitles(p.id), change: ch, opponent: { name: oppP.name, change: changes.get(other) ?? undefined }, canLeave: true, between: !!m.between });
    }
  }

  /** 1本終わったあとの「対戦をやめる」。罰なしで、そこで対戦を終える（ポイントは1本ごとに反映ずみ）。 */
  leaveMatch(p: Player, matchId: string) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    const custom = this.customMatches.has(m.id);      // カスタムマッチは、いつでも終えられる（1本も終わっていなくてもよい）
    if (m.state !== 'playing' || (m.games.length < 1 && !custom)) throw new ServiceError('bad_state', '1本終わってからでないと、対戦をやめられません');
    if (m.reports.has(m.games.length + 1)) throw new ServiceError('bad_state', '次の1本の結果が出ています。確定を待ってください');
    this.finishLeave(m, role);
  }

  /** 「対戦をやめる」で終える（罰なし）。1-0 でやめたら、リードしていた側の勝ち。1-1 は引き分け。 */
  private finishLeave(m: Match, role: Role, why = 'quit') {
    const sc = this.scoreOf(m);
    m.state = 'done';
    m.endedAt = this.now();
    m.endReason = `${why}:${role}`;
    this.hooks.log?.(`match done id=${m.id.slice(0, 8)} mode=${m.mode} games=${m.games.length} reason=${m.endReason}${m.abortedGameNo ? ` aborted_game=${m.abortedGameNo}` : ''}`);
    m.between = false; m.cont = undefined; m.contDeadline = undefined;
    if (sc.host !== sc.guest) m.winnerId = sc.host > sc.guest ? m.hostId : m.guestId;
    this.endNotify(m, m.lastChanges ?? new Map(), role);      // 最後の1本の増減を、最終結果に添える
    this.saveMatch(m);
  }

  /** 1本終わったあと、EFZ を閉じた状態から、「続ける」。両方が押したら、次の1本の接続情報を、両方へ送る。 */
  continueGame(p: Player, matchId: string, endpoint?: { host: string; port: number }) {
    const m = this.getMatch(matchId);
    const role = this.roleOf(m, p.id);
    if (m.state !== 'playing' || !m.between || !m.cont) throw new ServiceError('bad_state', '続けられる状態ではありません');
    p.endpoint = endpoint;      // EFZ を閉じて、通信の口を作り直しているので、新しい住所に更新する
    m.cont.add(role);
    if (m.cont.size < 2) return;               // 相手を待つ
    m.between = false; m.cont = undefined; m.contDeadline = undefined;
    const keys: [string, string] = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')];
    this.hooks.onMatchStart?.(m.id, keys);
    const sides: Array<[string, string, string, Role]> = [[m.hostId, m.guestId, keys[0], 'host'], [m.guestId, m.hostId, keys[1], 'guest']];
    for (const [id, other, key, r] of sides) {
      this.notify(id, { type: 'game.next', matchId: m.id, role: r, mode: m.mode, custom: this.customMatches.has(m.id), gameNo: m.games.length + 1,
        peer: this.peerFor(id, other), relayKey: key });
    }
  }

  private expireContinue(m: Match) {
    // 返事のなかった側が、やめたものとして終える（罰なし）。両方なら、ホスト側。
    const slow: Role = m.cont?.has('host') ? 'guest' : 'host';
    this.finishLeave(m, slow, 'continue_timeout');
  }

  /** 1本ごとにGlicko-2を更新する（両者の更新前の値を使う） */
  private applyGameRating(m: Match, winner: Role) {
    const h = this.players.get(m.hostId)!;
    const g = this.players.get(m.guestId)!;
    const hBefore = h.glicko, gBefore = g.glicko;
    h.glicko = update(hBefore, gBefore, winner === 'host' ? 1 : 0);
    g.glicko = update(gBefore, hBefore, winner === 'guest' ? 1 : 0);
  }

  /** 2本先取で決着したら、対戦を終えて最終結果を知らせる。決着したら true。 */
  /** カスタムマッチで、両方が「1本ごとに EFZ を閉じる」方式に対応している → 本数制限なし。古いクライアントがいるときは、従来の先取り（BO3）。 */
  isUnlimited(m: Match): boolean {
    return this.customMatches.has(m.id) && m.perGame?.size === 2;
  }

  private maybeFinish(m: Match, changes: Map<Role, Record<string, unknown> | null> = new Map()): boolean {
    const { host: hw, guest: gw } = this.scoreOf(m);
    if (this.isUnlimited(m)) return false;                         // カスタムマッチは、どちらかが「やめる」まで続く
    if (hw < WINS_NEEDED && gw < WINS_NEEDED) return false;
    m.winnerId = hw > gw ? m.hostId : m.guestId;
    m.state = 'done';
    m.endedAt = this.now();
    this.endNotify(m, changes);
    return true;
  }

  /** 対戦の終了を、両者へ知らせる。leftBy があれば、その人が「対戦をやめた」ので終わった。 */
  private endNotify(m: Match, changes: Map<Role, Record<string, unknown> | null>, leftBy?: Role) {
    for (const role of ['host', 'guest'] as Role[]) {
      const p = this.players.get(role === 'host' ? m.hostId : m.guestId)!;
      const other: Role = role === 'host' ? 'guest' : 'host';
      const oppP = this.players.get(other === 'host' ? m.hostId : m.guestId)!;
      const won = m.winnerId ? m.winnerId === p.id : null;       // 引き分けでやめたときは null
      const ch = changes.get(role) ?? undefined;
      const gameResults: Array<Record<string, unknown>> = m.games.map((g, i) => ({ gameNo: g.gameNo, won: g.winner === role, change: m.gameChanges?.[i]?.get(role) ?? undefined }));   // 勝ち負けは1本ずつ。増減も、1本ごとに添える
      if (m.abortedGameNo) gameResults.push({ gameNo: m.abortedGameNo, aborted: true });      // 中断された本は、勝ち負けではなく「中断」
      this.notify(p.id, { type: 'match.result', matchId: m.id, mode: m.mode, won, games: m.games, gameResults, profile: this.profile(p), newTitles: this.takeNewTitles(p.id), score: this.scoreOf(m),
        change: ch, opponent: { name: oppP.name, change: changes.get(other) ?? undefined },
        ...(leftBy ? { ended: 'left', leftBy: leftBy === role ? 'me' : 'opponent' } : {}) });
    }
  }

  /** 接続切れ（ランチャー終了）。対戦中なら切断した側の敗北。 */
  /** Concerto のロビーにいる人の数（アプリが知らせる。つながっている人だけ。切れたら、数えない） */
  private inLobby = new Map<string, 'global' | 'room'>();
  /** 各プレイヤーの、いまの接続の経路と版（WebSocket の接続ごとに、サーバーが知らせる）。試合の成立時に、試合へ写す */
  private clients = new Map<string, ClientInfo>();
  setClient(playerId: string, info: ClientInfo) { this.clients.set(playerId, info); }
  /** いまの接続の経路（launcher / mod）。知らせていなければ null */
  clientSrc(playerId: string): string | null { return this.clients.get(playerId)?.src ?? null; }
  /** 成立から終了までの対戦（受諾待ち・接続中・対戦中）が、あるか。この間は、別の経路からの割り込み接続を、受けない */
  hasActiveMatch(playerId: string): boolean { return !!this.activeMatchOf(playerId); }
  private clientsOf(hostId: string, guestId: string): Partial<Record<Role, ClientInfo>> {
    const c: Partial<Record<Role, ClientInfo>> = {};
    const h = this.clients.get(hostId), g = this.clients.get(guestId);
    if (h) c.host = h;
    if (g) c.guest = g;
    return c;
  }
  setLobby(playerId: string, on: boolean, kind: 'global' | 'room') {
    if (on) this.inLobby.set(playerId, kind); else this.inLobby.delete(playerId);
  }

  /** 切断のログ用。いま、どの試合の、どの段階にいるか（試合IDは先頭8文字だけ。個人の情報は含めない）。 */
  matchBrief(playerId: string): string {
    const m = this.activeMatchOf(playerId);
    if (!m) return '';
    return ` match=${m.id.slice(0, 8)} mstate=${m.state}${m.between ? '(between)' : ''} role=${m.hostId === playerId ? 'host' : 'guest'} since_found_ms=${Math.max(0, this.now() - m.foundAt)}`;
  }

  disconnected(playerId: string) {
    this.inLobby.delete(playerId);
    this.queue.delete(playerId);
    this.dropInvitesOf(playerId);
    this.forfeit(playerId, 'disconnect');
  }

  /** 直接通信（パンチ）に渡す相手の住所。どちらか一方でも住所が無いときは、両側とも空にして、両方を中継に回す。
   *  片側だけ住所があると、住所のある側が「直接通じた」と判断し、中継に回った側と食い違って、接続できない。 */
  private peerFor(selfId: string, otherId: string): { host: string; port: number } | null {
    const mine = this.players.get(selfId)?.endpoint;
    const theirs = this.players.get(otherId)?.endpoint;
    return mine && theirs ? theirs : null;
  }

  /** ランチャーからの中断申告（自分のRevivalが終了した）。接続切れと同じく、中断した側の敗北。 */
  abandon(playerId: string, matchId: string, _quit = false, detail?: string) {
    const m = this.activeMatchOf(playerId);
    if (!m || m.id !== matchId) return; // 既に確定・中止済みの試合への遅れた申告は無視
    // クライアントが送ってきた失敗の理由コード（英小文字・数字・_ のみ、40字まで）。ログにだけ残す（DB・個人情報には触れない）
    if (detail) this.hooks.log?.(`match abort id=${m.id.slice(0, 8)} role=${m.hostId === playerId ? 'host' : 'guest'} state=${m.state} detail=${detail}`);
    // ホストが「待ち受けのポートが合わない」と申告したら、しばらくホストにしない（相手を毎回待たせないため）
    if (detail && detail.startsWith('host_listener_port_mismatch') && m.hostId === playerId) this.noHostUntil.set(playerId, this.now() + RankService.NO_HOST_MS);
    this.forfeit(playerId, _quit ? 'quit' : 'abandon');   // 途中の切断・中断（quit も self も）は、ペナルティなし。ペナルティは、検討のうえ保留中（2026-12-15）
  }

  /** how: disconnect = 通信（WebSocket）が切れた／abandon = その人のランチャーが「EFZ が終わった」と申告した／quit = その人が Concerto の「中断」を押した。接続中の中断の理由に、区別して残す */
  private forfeit(playerId: string, how: 'disconnect' | 'abandon' | 'quit' = 'disconnect') {
    const m = this.activeMatchOf(playerId);
    if (!m) return;
    if (m.state === 'found') return; // 受諾期限の処理に任せる
    if (m.state === 'playing' && m.between) { this.finishLeave(m, m.hostId === playerId ? 'host' : 'guest'); return; }   // 1本の合間（EFZ は閉じている）の切断は、「やめた」として扱い、罰しない
    // 途中切断のペナルティは、いまはつけない（保留）。addPenalty(playerId, 'disconnect') を呼べば復活できる
    const loser: Role = m.hostId === playerId ? 'host' : 'guest';
    const winner: Role = loser === 'host' ? 'guest' : 'host';
    if (m.state === 'connecting') {
      const other = loser === 'host' ? m.guestId : m.hostId;
      this.endMatch(m, 'aborted', `${how}_connecting:${loser}`);
      this.notify(other, { type: 'match.cancelled', matchId: m.id, reason: 'opponent_disconnected' });
      return;
    }
    if (this.isUnlimited(m)) { this.finishLeave(m, loser); return; }            // 本数制限なし: 残りの本は無い。今の本は数えず、「やめた」として終える（罰なし）
    // 中断・切断は、勝ち負けではない。いま遊んでいた1本は「中断」として記録し、勝敗も、レート・ポイントの増減もつけない。
    // すでに終わった本の勝ち負けは、1本ごとに反映ずみ。そこで試合を終える（リードしていた側が勝ち、同点なら引き分け）。罰は、上で、切断のときだけつけている
    m.state = 'playing';
    m.abortedGameNo = m.games.length + 1;
    this.finishLeave(m, loser);
  }

  // ---- ペナルティ ----
  addPenalty(playerId: string, kind: Penalty['kind']) {
    const now = this.now();
    const pen: Penalty = { playerId, kind, createdAt: now };
    this.penalties.push(pen);
    if (kind !== 'disconnect') return this.save({ penalties: [pen] });
    const recent = this.penalties.filter((x) => x.playerId === playerId && x.kind === 'disconnect' && now - x.createdAt < PENALTY_WINDOW_MS).length;
    if (recent >= PENALTY_THRESHOLD) {
      // 3回で15分、以降1回ごとに15分ずつ延ばす
      const p = this.players.get(playerId)!;
      p.bannedUntil = now + PENALTY_BASE_MS * (recent - PENALTY_THRESHOLD + 1);
      return this.save({ penalties: [pen], players: [p] });
    }
    this.save({ penalties: [pen] });
  }
}

export class ServiceError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

function hash(s: string) {
  return createHash('sha256').update(s).digest('hex');
}
