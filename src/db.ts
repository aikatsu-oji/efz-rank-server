// PostgreSQL永続化。サービスは同期のままメモリ上で動かし、変更を書き込みキューに積む（write-behind）。
// 1回の変更（例: 試合確定のレート・段位・履歴）は1トランザクションで書く。
import type { GameRow, HistoryRow, Match, Penalty, Player } from './service.ts';
import type { Role } from './reconcile.ts';
import type { ReplayMeta } from './replays.ts';
import { ChatCatalog, DEFAULT_CATS, DEFAULT_PHRASES, setChatCatalog, type ChatCatRow, type ChatPhraseRow } from './chat.ts';
import { Catalog, DEFAULT_CHARS, DEFAULT_ROWS, normalize, newlyEarned, setCatalog, validImageId, type CharRow, type TitleRow } from './titles.ts';

export type Q = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
/** pg.Pool と PGlite を同じ形で扱うための薄い口 */
export interface Db {
  query: Q;
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  id text PRIMARY KEY,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  region text NOT NULL,
  created_at bigint NOT NULL,
  banned_until bigint NOT NULL DEFAULT 0
);
ALTER TABLE players ADD COLUMN IF NOT EXISTS last_seen_at bigint;
ALTER TABLE players ADD COLUMN IF NOT EXISTS disabled_at bigint;
CREATE TABLE IF NOT EXISTS ratings (
  player_id text PRIMARY KEY REFERENCES players(id),
  mu double precision NOT NULL,
  rd double precision NOT NULL,
  volatility double precision NOT NULL,
  rank_tier integer,            -- 認定戦中はNULL
  rank_points integer,
  games integer NOT NULL DEFAULT 0,
  last_played_at bigint NOT NULL,
  recent_opponents jsonb NOT NULL DEFAULT '[]'
);
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS free_games integer NOT NULL DEFAULT 0;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS free_wins integer NOT NULL DEFAULT 0;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS wins integer;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS streak integer NOT NULL DEFAULT 0;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS titles jsonb;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS title_sel text;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS title_char text;
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS title_years integer;
CREATE INDEX IF NOT EXISTS ratings_rank ON ratings (rank_tier DESC, rank_points DESC, mu DESC);
CREATE TABLE IF NOT EXISTS matches (
  id text PRIMARY KEY,
  host_id text NOT NULL REFERENCES players(id),
  guest_id text NOT NULL REFERENCES players(id),
  state text NOT NULL,
  winner_id text,
  found_at bigint NOT NULL,
  started_at bigint,
  ended_at bigint,
  disputed_games jsonb NOT NULL DEFAULT '[]'
);
ALTER TABLE matches ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'ranked';
ALTER TABLE matches ADD COLUMN IF NOT EXISTS end_reason text;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS host_src text;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS host_ver text;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS guest_src text;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS guest_ver text;
CREATE TABLE IF NOT EXISTS stats_samples (
  t bigint PRIMARY KEY,
  online integer NOT NULL,
  ranked integer NOT NULL,
  free integer NOT NULL,
  playing integer NOT NULL
);
-- 定型文チャットの記録（番号だけ。文面は持たない）。再起動しても、入った人に直近の分を見せるため。古いものは、積むたびに捨てる
CREATE TABLE IF NOT EXISTS chat_log (
  id bigint PRIMARY KEY,
  at bigint NOT NULL,
  player_id text NOT NULL,
  phrase integer NOT NULL,
  char_id integer
);
CREATE INDEX IF NOT EXISTS matches_host ON matches (host_id);
CREATE INDEX IF NOT EXISTS matches_guest ON matches (guest_id);
CREATE TABLE IF NOT EXISTS games (
  match_id text NOT NULL REFERENCES matches(id),
  game_no integer NOT NULL,
  winner_id text NOT NULL,
  host_char text,
  guest_char text,
  replay_hash text,
  PRIMARY KEY (match_id, game_no)
);
CREATE TABLE IF NOT EXISTS reports (
  match_id text NOT NULL REFERENCES matches(id),
  game_no integer NOT NULL,
  reporter_id text NOT NULL,
  winner_id text NOT NULL,
  payload jsonb NOT NULL,
  received_at bigint NOT NULL,
  PRIMARY KEY (match_id, game_no, reporter_id)
);
CREATE TABLE IF NOT EXISTS replays (
  id text PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  player_id text NOT NULL REFERENCES players(id),
  game_no integer,
  sha256 text NOT NULL,
  size integer NOT NULL,
  created_at bigint NOT NULL,
  data bytea NOT NULL,
  UNIQUE (match_id, player_id, sha256)
);
CREATE TABLE IF NOT EXISTS penalties (
  id bigserial PRIMARY KEY,
  player_id text NOT NULL REFERENCES players(id),
  kind text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS penalties_player ON penalties (player_id, created_at);
-- 称号（カタログと、本人の持ち物・選択）。ratings.titles / title_* は、移行のあと、使わない（残してある）
CREATE TABLE IF NOT EXISTS titles (
  id text PRIMARY KEY,
  sort integer NOT NULL,
  kind text NOT NULL DEFAULT 'achievement',     -- achievement | free
  param text,                                   -- char | years | NULL（〇〇に入れるもの）
  rule jsonb,                                   -- {"metric":"total_games","op":">=","value":50,"min_games":30}。NULL = いつでも付く
  name_ja text NOT NULL,
  name_en text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_at bigint NOT NULL DEFAULT 0
);
ALTER TABLE titles ADD COLUMN IF NOT EXISTS image text;      -- 称号の画像（透過 PNG）の、Google ドライブのファイルID。NULL = 文字のまま
ALTER TABLE titles ADD COLUMN IF NOT EXISTS image_en text;   -- 英語版の画像。NULL = 日本語版を使う
-- 〇〇のある称号（キャラ・年数）の画像。lang = ja | en。param = キャラの id（characters.id）か、年数の数字。file_id = Google ドライブのファイルID
CREATE TABLE IF NOT EXISTS title_images (
  title_id text NOT NULL,
  lang text NOT NULL DEFAULT 'ja',
  param text NOT NULL,
  file_id text NOT NULL,
  PRIMARY KEY (title_id, lang, param)
);
-- 段位そのものの画像。tier = 段位の番号（0 = 10級、10 = 初段、20 = 十段の 1 つ上）。無い段位は、文字で出す
CREATE TABLE IF NOT EXISTS rank_images (
  tier integer NOT NULL,
  lang text NOT NULL DEFAULT 'ja',
  file_id text NOT NULL,
  PRIMARY KEY (tier, lang)
);
CREATE TABLE IF NOT EXISTS characters (
  id text PRIMARY KEY,
  name_ja text NOT NULL,
  name_en text NOT NULL,
  sort integer NOT NULL
);
-- 定型文チャットの一覧（分類と、定型文）。番号（id）は、振り直さない
CREATE TABLE IF NOT EXISTS chat_categories (
  id text PRIMARY KEY,
  sort integer NOT NULL,
  name_ja text NOT NULL,
  name_en text NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_phrases (
  id integer PRIMARY KEY,
  category text NOT NULL,
  sort integer NOT NULL,
  text_ja text NOT NULL,
  text_en text NOT NULL,
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE IF NOT EXISTS player_titles (
  player_id text NOT NULL REFERENCES players(id),
  title_id text NOT NULL,
  earned_at bigint NOT NULL,
  PRIMARY KEY (player_id, title_id)
);
CREATE TABLE IF NOT EXISTS player_title_choice (
  player_id text PRIMARY KEY REFERENCES players(id),
  title_id text,
  param_char text,
  param_years integer
);
CREATE TABLE IF NOT EXISTS claim_codes (
  code_hash text PRIMARY KEY,
  player_id text NOT NULL REFERENCES players(id),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  used_at bigint,
  issued_by text NOT NULL
);
CREATE TABLE IF NOT EXISTS rating_history (
  id bigserial PRIMARY KEY,
  player_id text NOT NULL REFERENCES players(id),
  match_id text NOT NULL REFERENCES matches(id),
  mu_before double precision NOT NULL,
  mu_after double precision NOT NULL,
  points_before text NOT NULL,
  points_after text NOT NULL
);
`;

export interface ReportRow {
  matchId: string;
  gameNo: number;
  reporterId: string;
  winnerId: string;
  payload: unknown;
  receivedAt: number;
}

/** 数分ごとの人数の記録（接続者数のグラフ用） */
export interface StatsSample { t: number; online: number; ranked: number; free: number; playing: number }
export const CHAT_KEEP = 1000;                 // チャットの記録は、直近この件数まで
export const CHAT_KEEP_MS = 24 * 3_600_000;    // かつ、直近24時間まで（それより古いものは、積むたびに消す。読むときも、見せない）
export const SAMPLE_KEEP_MS = 90 * 24 * 3_600_000;   // 90日より古い記録は、書くついでに消す

/** 引き継ぎコード（トークンの再発行）。コードそのものは保存せず、ハッシュだけを持つ */
export interface ClaimRow { codeHash: string; playerId: string; createdAt: number; expiresAt: number; usedAt: number | null; by: string }

export interface Batch {
  sample?: StatsSample;
  claims?: ClaimRow[];
  /** 空のアカウントを消す（対戦・ペナルティ・リプレイ・履歴のどれかがあれば、DB側でも消さない） */
  removePlayers?: string[];
  /** 最後につないだ時刻（つないだとき・切れたとき） */
  seen?: Array<{ id: string; at: number }>;
  players?: Player[];
  match?: Match;
  reports?: ReportRow[];
  penalties?: Penalty[];
  history?: HistoryRow[];
}

export interface Loaded {
  players: Player[];
  matches: Match[];
  penalties: Penalty[];
  history: HistoryRow[];
  /** 使われていない引き継ぎコード（期限の判定は、サービスの時計で行う） */
  claims?: ClaimRow[];
}

const n = (v: unknown) => (v === null || v === undefined ? v : Number(v));

export class Persister {
  private chain: Promise<void> = Promise.resolve();
  private failed: unknown;
  private db: Db;
  onError: (e: unknown) => void = (e) => console.error('persist failed', e);

  constructor(db: Db) {
    this.db = db;
  }

  async migrate() {
    await this.db.query(SCHEMA);
    await this.seedTitles();
    await this.seedChat();
  }

  /** 書き込みをキューに積む。順序は保たれ、1バッチ=1トランザクション。 */
  save(b: Batch) {
    this.chain = this.chain.then(() => this.write(b)).catch((e) => { this.failed = e; this.onError(e); });
  }

  /** リプレイを保存する（試合の保存より後に積まれるので、外部キーは満たされる）。 */
  saveReplay(m: ReplayMeta, data: Buffer) {
    this.chain = this.chain.then(() => this.db.query(
      `INSERT INTO replays (id,match_id,player_id,game_no,sha256,size,created_at,data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT DO NOTHING`,
      [m.id, m.matchId, m.playerId, m.gameNo, m.sha256, m.size, m.createdAt, data]).then(() => undefined))
      .catch((e) => { this.failed = e; this.onError(e); });
  }

  /** リプレイを消す（容量の上限・保管期限）。試合の記録（勝敗）は残る。 */
  deleteReplays(ids: string[]) {
    if (!ids.length) return;
    this.chain = this.chain.then(() => this.db.query(`DELETE FROM replays WHERE id = ANY($1::text[])`, [ids]).then(() => undefined))
      .catch((e) => { this.failed = e; this.onError(e); });
  }

  /** 定型文の種を入れる（無い行だけ。運営が直した行は、上書きしない） */
  private async seedChat() {
    const q = this.db.query;
    for (const c of DEFAULT_CATS) {
      await q(`INSERT INTO chat_categories (id,sort,name_ja,name_en) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [c.id, c.sort, c.nameJa, c.nameEn]);
    }
    for (const p of DEFAULT_PHRASES) {
      await q(`INSERT INTO chat_phrases (id,category,sort,text_ja,text_en,enabled) VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT (id) DO NOTHING`, [p.id, p.category, p.sort, p.textJa, p.textEn]);
    }
  }

  /** 定型文の一覧を読む */
  async loadChatCatalog(): Promise<ChatCatalog> {
    const q = this.db.query;
    const cats: ChatCatRow[] = (await q(`SELECT * FROM chat_categories`)).rows.map((r) => ({ id: r.id, sort: Number(r.sort), nameJa: r.name_ja, nameEn: r.name_en }));
    const phrases: ChatPhraseRow[] = (await q(`SELECT * FROM chat_phrases`)).rows.map((r) => ({ id: Number(r.id), category: r.category, sort: Number(r.sort), textJa: r.text_ja, textEn: r.text_en, enabled: r.enabled !== false }));
    return new ChatCatalog(cats.length ? cats : DEFAULT_CATS, phrases.length ? phrases : DEFAULT_PHRASES);
  }

  /** 称号の種を入れる（無い行だけ。運営が直した行は、上書きしない）。初回は、ratings の古い列から、持ち物と選択を移す */
  private async seedTitles() {
    const q = this.db.query;
    for (const t of DEFAULT_ROWS) {
      await q(`INSERT INTO titles (id,sort,kind,param,rule,name_ja,name_en,enabled,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,true,0) ON CONFLICT (id) DO NOTHING`,
        [t.id, t.sort, t.kind, t.param, t.rule ? JSON.stringify(t.rule) : null, t.nameJa, t.nameEn]);
    }
    for (const c of DEFAULT_CHARS) {
      await q(`INSERT INTO characters (id,name_ja,name_en,sort) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [c.id, c.nameJa, c.nameEn, c.sort]);
    }
    const empty = Number((await q(`SELECT count(*) AS n FROM player_titles`)).rows[0].n) === 0;
    if (empty) {
      await q(`INSERT INTO player_titles (player_id,title_id,earned_at)
               SELECT r.player_id, t.v, 0 FROM ratings r, jsonb_array_elements_text(r.titles) AS t(v)
               WHERE r.titles IS NOT NULL ON CONFLICT DO NOTHING`);
      await q(`INSERT INTO player_title_choice (player_id,title_id,param_char,param_years)
               SELECT player_id, title_sel, title_char, title_years FROM ratings
               WHERE title_sel IS NOT NULL OR title_char IS NOT NULL OR title_years IS NOT NULL ON CONFLICT DO NOTHING`);
    }
  }

  /** カタログを読む（titles / characters） */
  async loadCatalog(): Promise<Catalog> {
    const q = this.db.query;
    const byParam = new Map<string, Record<string, Record<string, string>>>();
    for (const v of (await q(`SELECT title_id, lang, param, file_id FROM title_images`)).rows) {
      const t = byParam.get(v.title_id) ?? byParam.set(v.title_id, {}).get(v.title_id)!;
      (t[v.lang] ??= {})[v.param] = v.file_id;
    }
    const rows: TitleRow[] = (await q(`SELECT * FROM titles`)).rows.map((r) => ({
      id: r.id, sort: Number(r.sort), kind: r.kind === 'free' ? 'free' : 'achievement',
      param: r.param === 'char' || r.param === 'years' ? r.param : null,
      rule: r.rule == null ? null : typeof r.rule === 'string' ? JSON.parse(r.rule) : r.rule,
      nameJa: r.name_ja, nameEn: r.name_en, enabled: r.enabled !== false,
      image: validImageId(r.image) ? r.image : null, imageEn: validImageId(r.image_en) ? r.image_en : null, imageByParam: byParam.get(r.id) ?? null,
    }));
    const chars: CharRow[] = (await q(`SELECT * FROM characters`)).rows.map((r) => ({ id: r.id, nameJa: r.name_ja, nameEn: r.name_en, sort: Number(r.sort) }));
    const rankImages = (await q(`SELECT tier, lang, file_id FROM rank_images`)).rows.map((r) => ({ tier: Number(r.tier), lang: r.lang, fileId: r.file_id }));
    return new Catalog(rows.length ? rows : DEFAULT_ROWS, chars.length ? chars : DEFAULT_CHARS, rankImages);
  }

  /** チャットの1件を、記録する（書き込みの順序は保たれる）。件数が上限を超えた古い分は、同じ書き込みで捨てる。 */
  saveChat(e: { id: number; at: number; fromId: string; phrase: number; charId: number | null }) {
    this.chain = this.chain.then(async () => {
      await this.db.query(`INSERT INTO chat_log (id,at,player_id,phrase,char_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [e.id, e.at, e.fromId, e.phrase, e.charId]);
      await this.db.query(`DELETE FROM chat_log WHERE id <= $1 OR at < $2`, [e.id - CHAT_KEEP, e.at - CHAT_KEEP_MS]);
    }).catch((err) => { this.failed = err; this.onError(err); });
  }

  /** 直近のチャットを、古い順に読む */
  async loadChatRecent(limit: number, nowMs: number = Date.now()): Promise<Array<{ id: number; at: number; fromId: string; phrase: number; charId: number | null }>> {
    await this.db.query(`DELETE FROM chat_log WHERE at < $1`, [nowMs - CHAT_KEEP_MS]);   // 起動のたびに、古いものを消す（積まれない間も、溜め込まない）
    const r = await this.db.query(`SELECT id,at,player_id,phrase,char_id FROM chat_log ORDER BY id DESC LIMIT $1`, [limit]);
    return r.rows.map((x: any) => ({ id: n(x.id) as number, at: n(x.at) as number, fromId: x.player_id, phrase: x.phrase, charId: x.char_id ?? null })).reverse();
  }

  async loadSamples(sinceMs: number): Promise<StatsSample[]> {
    const r = await this.db.query(`SELECT t,online,ranked,free,playing FROM stats_samples WHERE t >= $1 ORDER BY t`, [sinceMs]);
    return r.rows.map((x: any) => ({ t: n(x.t) as number, online: x.online, ranked: x.ranked, free: x.free, playing: x.playing }));
  }

  async loadReplayMetas(): Promise<ReplayMeta[]> {
    const r = await this.db.query(`SELECT id,match_id,player_id,game_no,sha256,size,created_at FROM replays`);
    return r.rows.map((x: any) => ({ id: x.id, matchId: x.match_id, playerId: x.player_id, gameNo: x.game_no,
      sha256: x.sha256, size: x.size, createdAt: n(x.created_at) as number }));
  }

  async loadReplayData(id: string): Promise<Buffer | undefined> {
    const r = await this.db.query(`SELECT data FROM replays WHERE id=$1`, [id]);
    const d = r.rows[0]?.data;
    return d ? Buffer.from(d) : undefined;   // pg は Buffer、PGlite は Uint8Array を返す
  }

  /** 積まれた書き込みの完了を待つ（終了時・テスト用） */
  async flush() {
    await this.chain;
    if (this.failed) { const e = this.failed; this.failed = undefined; throw e; }
  }

  private async write(b: Batch) {
    await this.db.tx(async (q) => {
      for (const s of b.seen ?? []) await q(`UPDATE players SET last_seen_at=$2 WHERE id=$1`, [s.id, s.at]);
      for (const id of b.removePlayers ?? []) {
        const busy = (await q(
          `SELECT 1 FROM matches WHERE host_id=$1 OR guest_id=$1 UNION ALL SELECT 1 FROM penalties WHERE player_id=$1
           UNION ALL SELECT 1 FROM replays WHERE player_id=$1 UNION ALL SELECT 1 FROM rating_history WHERE player_id=$1 LIMIT 1`, [id])).rows.length;
        if (busy) continue;
        await q(`DELETE FROM claim_codes WHERE player_id=$1`, [id]);
        await q(`DELETE FROM player_title_choice WHERE player_id=$1`, [id]);
        await q(`DELETE FROM player_titles WHERE player_id=$1`, [id]);
        await q(`DELETE FROM ratings WHERE player_id=$1`, [id]);
        await q(`DELETE FROM players WHERE id=$1`, [id]);
      }
      for (const c of b.claims ?? []) {
        await q(`INSERT INTO claim_codes (code_hash,player_id,created_at,expires_at,used_at,issued_by) VALUES ($1,$2,$3,$4,$5,$6)
                 ON CONFLICT (code_hash) DO UPDATE SET used_at=$5`,
          [c.codeHash, c.playerId, c.createdAt, c.expiresAt, c.usedAt, c.by]);
      }
      for (const p of b.players ?? []) {
        await q(
          `INSERT INTO players (id,name,token_hash,region,created_at,banned_until,disabled_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (id) DO UPDATE SET name=$2, token_hash=$3, banned_until=$6, disabled_at=$7`,
          [p.id, p.name, p.tokenHash, p.region, p.createdAt, p.bannedUntil, p.disabledAt ?? null]);
        await q(
          `INSERT INTO ratings (player_id,mu,rd,volatility,rank_tier,rank_points,games,last_played_at,recent_opponents,free_games,free_wins,wins,streak)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (player_id) DO UPDATE SET mu=$2, rd=$3, volatility=$4, rank_tier=$5, rank_points=$6,
             games=$7, last_played_at=$8, recent_opponents=$9, free_games=$10, free_wins=$11, wins=$12, streak=$13`,
          [p.id, p.glicko.mu, p.glicko.rd, p.glicko.vol, p.rank?.tier ?? null, p.rank?.points ?? null,
            p.games, p.lastPlayedAt, JSON.stringify(p.recentOpponents), p.freeGames, p.freeWins,
            p.wins, p.streak]);
        // 称号: 持ち物は、増えたものだけ入る。選択は、そのまま書き換える
        await q(`INSERT INTO player_titles (player_id,title_id,earned_at) SELECT $1, t.v, $3 FROM jsonb_array_elements_text($2::jsonb) AS t(v) ON CONFLICT DO NOTHING`,
          [p.id, JSON.stringify(p.titles), Date.now()]);
        await q(`INSERT INTO player_title_choice (player_id,title_id,param_char,param_years) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (player_id) DO UPDATE SET title_id=$2, param_char=$3, param_years=$4`,
          [p.id, p.titleSel, p.titleChar, p.titleYears]);
      }
      const m = b.match;
      if (m) {
        await q(
          `INSERT INTO matches (id,host_id,guest_id,state,winner_id,found_at,started_at,ended_at,disputed_games,mode,end_reason,host_src,host_ver,guest_src,guest_ver)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (id) DO UPDATE SET state=$4, winner_id=$5, started_at=$7, ended_at=$8, disputed_games=$9, end_reason=$11`,
          [m.id, m.hostId, m.guestId, m.state, m.winnerId ?? null, m.foundAt, m.startedAt ?? null, m.endedAt ?? null,
            JSON.stringify(m.disputedGames), m.mode, m.endReason ?? null,
            m.client?.host?.src ?? null, m.client?.host?.ver ?? null, m.client?.guest?.src ?? null, m.client?.guest?.ver ?? null]);
        for (const g of m.games) {
          await q(
            `INSERT INTO games (match_id,game_no,winner_id,host_char,guest_char,replay_hash) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT DO NOTHING`,
            [m.id, g.gameNo, g.winner === 'host' ? m.hostId : m.guestId, g.hostChar ?? null, g.guestChar ?? null, g.replayHash ?? null]);
        }
      }
      for (const r of b.reports ?? []) {
        await q(
          `INSERT INTO reports (match_id,game_no,reporter_id,winner_id,payload,received_at) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT DO NOTHING`,
          [r.matchId, r.gameNo, r.reporterId, r.winnerId, JSON.stringify(r.payload), r.receivedAt]);
      }
      if (b.sample) {
        const s = b.sample;
        await q(`INSERT INTO stats_samples (t,online,ranked,free,playing) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (t) DO NOTHING`, [s.t, s.online, s.ranked, s.free, s.playing]);
        await q(`DELETE FROM stats_samples WHERE t < $1`, [s.t - SAMPLE_KEEP_MS]);
      }
      for (const x of b.penalties ?? []) {
        await q(`INSERT INTO penalties (player_id,kind,created_at) VALUES ($1,$2,$3)`, [x.playerId, x.kind, x.createdAt]);
      }
      for (const h of b.history ?? []) {
        await q(
          `INSERT INTO rating_history (player_id,match_id,mu_before,mu_after,points_before,points_after) VALUES ($1,$2,$3,$4,$5,$6)`,
          [h.playerId, h.matchId, h.muBefore, h.muAfter, h.pointsBefore, h.pointsAfter]);
      }
    });
  }

  /** 起動時の復元。途中だった試合は中止扱いにする（接続はすべて切れているため）。 */
  async load(): Promise<Loaded> {
    const q = this.db.query;
    setChatCatalog(await this.loadChatCatalog());
    setCatalog(await this.loadCatalog());                 // 称号の一覧を、先に読む（持ち物の整理と、実績での補いに使う）
    const prow = (await q(`SELECT p.*, r.mu, r.rd, r.volatility, r.rank_tier, r.rank_points, r.games, r.last_played_at, r.recent_opponents, r.free_games, r.free_wins, r.wins, r.streak
                           FROM players p JOIN ratings r ON r.player_id = p.id`)).rows;
    // 称号の導入前からいる人: ランク戦の勝ち数を、記録（games）から数え直し、いまの実績で付く称号を付ける
    const winRows = (await q(`SELECT g.winner_id AS id, count(*) AS n FROM games g JOIN matches m ON m.id = g.match_id
                              WHERE m.mode = 'ranked' GROUP BY g.winner_id`)).rows;
    const winsOf = new Map<string, number>(winRows.map((r) => [r.id as string, Number(r.n)]));
    const ownedBy = new Map<string, string[]>();
    for (const t of (await q(`SELECT player_id, title_id FROM player_titles`)).rows) (ownedBy.get(t.player_id) ?? ownedBy.set(t.player_id, []).get(t.player_id)!).push(t.title_id);
    const choiceOf = new Map<string, any>((await q(`SELECT * FROM player_title_choice`)).rows.map((c) => [c.player_id, c]));
    const players: Player[] = prow.map((r) => {
      const wins = r.wins ?? Math.min(winsOf.get(r.id) ?? 0, r.games);
      const have: string[] = ownedBy.get(r.id) ?? [];
      const ch = choiceOf.get(r.id);
      const rank = r.rank_tier === null ? null : { tier: r.rank_tier, points: r.rank_points };
      const titles = normalize([...have, 'rookie', ...newlyEarned(have, {
        rankedGames: r.games, rankedWins: wins, freeGames: r.free_games ?? 0, freeWins: r.free_wins ?? 0, streak: r.streak ?? 0, rank })]);
      return { wins, streak: r.streak ?? 0, titles, titleSel: ch?.title_id ?? null, titleChar: ch?.param_char ?? null, titleYears: ch?.param_years ?? null, ...base(r) };
    });
    function base(r: any) { return {
      id: r.id, name: r.name, tokenHash: r.token_hash, region: r.region, createdAt: n(r.created_at) as number,
      lastSeenAt: r.last_seen_at === null || r.last_seen_at === undefined ? undefined : (n(r.last_seen_at) as number),
      disabledAt: r.disabled_at === null || r.disabled_at === undefined ? undefined : (n(r.disabled_at) as number),
      bannedUntil: n(r.banned_until) as number,
      glicko: { mu: r.mu, rd: r.rd, vol: r.volatility },
      rank: r.rank_tier === null ? null : { tier: r.rank_tier, points: r.rank_points },
      games: r.games, lastPlayedAt: n(r.last_played_at) as number,
      freeGames: r.free_games ?? 0, freeWins: r.free_wins ?? 0,
      recentOpponents: typeof r.recent_opponents === 'string' ? JSON.parse(r.recent_opponents) : r.recent_opponents,
    }; }
    const gameRows = (await q(`SELECT * FROM games ORDER BY match_id, game_no`)).rows;
    const byMatch = new Map<string, any[]>();
    for (const g of gameRows) (byMatch.get(g.match_id) ?? byMatch.set(g.match_id, []).get(g.match_id)!).push(g);
    const matches: Match[] = (await q(`SELECT * FROM matches`)).rows.map((r) => {
      const active = ['found', 'connecting', 'playing'].includes(r.state);
      const games: GameRow[] = (byMatch.get(r.id) ?? []).map((g) => ({
        gameNo: g.game_no, winner: (g.winner_id === r.host_id ? 'host' : 'guest') as Role,
        hostChar: g.host_char ?? undefined, guestChar: g.guest_char ?? undefined, replayHash: g.replay_hash ?? undefined,
      }));
      return {
        id: r.id, mode: (r.mode === 'free' ? 'free' : 'ranked') as 'ranked' | 'free', hostId: r.host_id, guestId: r.guest_id, state: active ? 'aborted' : r.state,
        accepted: new Set<Role>(), foundAt: n(r.found_at) as number,
        startedAt: (n(r.started_at) ?? undefined) as number | undefined, endedAt: (n(r.ended_at) ?? undefined) as number | undefined,
        winnerId: r.winner_id ?? undefined, endReason: r.end_reason ?? undefined, games, reports: new Map(),
        disputedGames: typeof r.disputed_games === 'string' ? JSON.parse(r.disputed_games) : r.disputed_games,
        muStart: { host: 0, guest: 0 },
        client: {
          ...(r.host_src || r.host_ver ? { host: { src: r.host_src ?? null, ver: r.host_ver ?? null } } : {}),
          ...(r.guest_src || r.guest_ver ? { guest: { src: r.guest_src ?? null, ver: r.guest_ver ?? null } } : {}),
        },
      } as Match;
    });
    const penalties: Penalty[] = (await q(`SELECT player_id, kind, created_at FROM penalties ORDER BY id`)).rows
      .map((r) => ({ playerId: r.player_id, kind: r.kind, createdAt: n(r.created_at) as number }));
    const history: HistoryRow[] = (await q(`SELECT * FROM rating_history ORDER BY id`)).rows.map((r) => ({
      playerId: r.player_id, matchId: r.match_id, muBefore: r.mu_before, muAfter: r.mu_after,
      pointsBefore: r.points_before, pointsAfter: r.points_after,
    }));
    // 中断した試合を保存し直す（stateをabortedに）
    for (const m of matches) {
      if (m.state === 'aborted') await q(`UPDATE matches SET state='aborted' WHERE id=$1 AND state IN ('found','connecting','playing')`, [m.id]);
    }
    const claims: ClaimRow[] = (await q(`SELECT * FROM claim_codes WHERE used_at IS NULL`)).rows
      .map((r) => ({ codeHash: r.code_hash, playerId: r.player_id, createdAt: n(r.created_at) as number, expiresAt: n(r.expires_at) as number, usedAt: null, by: r.issued_by }));
    return { players, matches, penalties, history, claims };
  }

  async close() { await this.flush().catch(() => {}); await this.db.close(); }
}

// ---- 実装 ----
export async function pgDb(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  // bigintは数値で受ける（エポックmsはNumber.MAX_SAFE_INTEGERに収まる）
  pg.types.setTypeParser(20, (v: string) => Number(v));
  const pool = new pg.Pool({ connectionString: url, max: 5 });
  return {
    query: (sql, params) => pool.query(sql, params as any[]),
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn((sql, params) => c.query(sql, params as any[]));
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { c.release(); }
    },
    close: () => pool.end(),
  };
}

export async function pgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite(dataDir);
  await db.waitReady;
  return {
    query: (sql, params) => (params?.length ? db.query(sql, params as any[]) : db.exec(sql).then((r) => ({ rows: r.at(-1)?.rows ?? [] }))),
    tx: (fn) => db.transaction((t) => fn((sql, params) => t.query(sql, params as any[]))),
    close: () => db.close(),
  };
}
