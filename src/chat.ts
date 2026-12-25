// 定型文チャット（ロビー全体）。送るのは、文章ではなく、定型文の番号（とキャラクター番号）だけ。
// 文面は、受け取った側が、自分の言語で組み立てる。自由入力は、まだ無い。
// 定型文の一覧（カタログ）は、データベース（chat_categories / chat_phrases）にある。ここにあるのは、
//  - 一覧が無いとき（試験・DB 未設定）と、最初に DB へ入れる種（DEFAULT_CATS / DEFAULT_PHRASES）
//  - 検証・頻度制限・短い履歴（送る先の接続は、server.ts が持つ）
// 番号（id）は、決して振り直さない。増やすときは、新しい番号を足す（古いアプリは、知らない番号を出さないだけ）。

export const MAX_PHRASE_ID = 255;     // 定型文の番号の上限（文面の一覧は、アプリ側にある）
export const MAX_CHAR_ID = 63;        // キャラクター番号の上限
export const MIN_INTERVAL_MS = 1500;  // 同じ人が続けて送れる間隔
export const HISTORY_SIZE = 30;       // 入った人に見せる、直近の件数

export interface ChatCatRow { id: string; sort: number; nameJa: string; nameEn: string }
export interface ChatPhraseRow { id: number; category: string; sort: number; textJa: string; textEn: string; enabled: boolean }

const c = (id: string, sort: number, nameJa: string, nameEn: string): ChatCatRow => ({ id, sort, nameJa, nameEn });
const p = (id: number, category: string, sort: number, textJa: string, textEn: string): ChatPhraseRow => ({ id, category, sort, textJa, textEn, enabled: true });

/** 最初に DB へ入れる種。DB に行があれば、そちらが優先（上書きしない） */
export const DEFAULT_CATS: readonly ChatCatRow[] = [
  c('greeting', 10, 'あいさつ', 'Greetings'), c('match', 20, '対戦', 'Matches'),
  c('reaction', 30, 'リアクション', 'Reactions'), c('request', 40, 'おねがい', 'Requests'),
];
export const DEFAULT_PHRASES: readonly ChatPhraseRow[] = [
  p(1, 'greeting', 10, 'こんにちは！', 'Hello!'), p(2, 'greeting', 20, 'はじめまして。', 'Nice to meet you.'),
  p(3, 'greeting', 30, '対戦ありがとうございました！', 'Thanks for the match!'), p(4, 'greeting', 40, 'いい試合でした！', 'Good game!'),
  p(5, 'greeting', 50, 'またよろしくお願いします！', 'See you again!'),
  p(11, 'match', 10, '誰か対戦しませんか？', 'Anyone up for a match?'), p(12, 'match', 20, 'もう一戦どうですか？', 'One more match?'),
  p(13, 'match', 30, '次もお願いします。', 'Please play the next one too.'), p(14, 'match', 40, '対戦相手を探しています。', 'Looking for an opponent.'),
  p(15, 'match', 50, 'ランクマッチ、誰かいませんか？', 'Ranked match, anyone?'),
  p(21, 'reaction', 10, 'ナイスプレイ！', 'Nice play!'), p(22, 'reaction', 20, '惜しかった！', 'That was close!'),
  p(23, 'reaction', 30, 'うーん、負けました…', 'Oops, I lost.'), p(24, 'reaction', 40, '強いですね！', "You're strong!"),
  p(25, 'reaction', 50, '次はがんばります。', "I'll do better next time."),
  p(31, 'request', 10, '手加減してください。', 'Please go easy on me.'), p(32, 'request', 20, 'まだ初心者です。', "I'm still a beginner."),
  p(33, 'request', 30, 'コツを教えてください。', 'Please teach me some tips.'), p(34, 'request', 40, '気軽に遊びたいです。', 'Just a casual game, please.'),
  p(35, 'request', 50, 'すみません、そろそろ失礼します。', 'Sorry, I have to leave.'),
];

export class ChatCatalog {
  cats: readonly ChatCatRow[];
  phrases: readonly ChatPhraseRow[];
  private ids: Set<number>;
  constructor(cats: readonly ChatCatRow[], phrases: readonly ChatPhraseRow[]) {
    this.cats = cats;
    this.phrases = phrases;
    this.ids = new Set(phrases.filter((r) => r.enabled).map((r) => r.id));
  }
  has(id: number): boolean { return this.ids.has(id); }
  /** GET /chat/phrases の中身。version は、中身が変わると変わる */
  toPublic() {
    const catIds = new Set(this.cats.map((x) => x.id));
    const categories = [...this.cats].sort((a, b) => a.sort - b.sort).map((x) => ({ id: x.id, name: { ja: x.nameJa, en: x.nameEn } }));
    const phrases = this.phrases.filter((r) => r.enabled && catIds.has(r.category)).sort((a, b) => a.sort - b.sort)
      .map((r) => ({ id: r.id, category: r.category, text: { ja: r.textJa, en: r.textEn } }));
    const body = { categories, phrases };
    let h = 2166136261; const j = JSON.stringify(body);
    for (let i = 0; i < j.length; i++) { h ^= j.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return { version: h.toString(16).padStart(8, '0'), ...body };
  }
}

let current = new ChatCatalog(DEFAULT_CATS, DEFAULT_PHRASES);
export const chatCatalog = (): ChatCatalog => current;
export const setChatCatalog = (cat: ChatCatalog) => { current = cat; };

export interface ChatEntry {
  id: number;
  at: number;
  fromId: string;                     // 内部用（外へは出さない）
  phrase: number;
  charId: number | null;
}

export class ChatRoom {
  private seq = 0;
  private last = new Map<string, number>();
  private history: ChatEntry[] = [];

  /** 検証して、履歴に積む。不正なら、理由を返す（エラーにせず、静かに捨てる呼び出し側もある）。 */
  say(fromId: string, phrase: unknown, charId: unknown, now: number): ChatEntry | { error: 'bad_phrase' | 'too_fast' } {
    if (!Number.isInteger(phrase) || (phrase as number) < 1 || (phrase as number) > MAX_PHRASE_ID || !chatCatalog().has(phrase as number)) return { error: 'bad_phrase' };
    let c: number | null = null;
    if (charId !== undefined && charId !== null) {
      if (!Number.isInteger(charId) || (charId as number) < 0 || (charId as number) > MAX_CHAR_ID) return { error: 'bad_phrase' };
      c = charId as number;
    }
    const prev = this.last.get(fromId);
    if (prev !== undefined && now - prev < MIN_INTERVAL_MS) return { error: 'too_fast' };
    this.last.set(fromId, now);
    const e: ChatEntry = { id: ++this.seq, at: now, fromId, phrase: phrase as number, charId: c };
    this.history.push(e);
    if (this.history.length > HISTORY_SIZE) this.history.shift();
    return e;
  }

  recent(): ChatEntry[] { return this.history.slice(); }

  /** 起動時に、記録から戻す（古い順）。番号は、続きから振る（記録の番号と、ぶつけない） */
  restore(entries: ChatEntry[]) {
    for (const e of entries) { if (e.id > this.seq) this.seq = e.id; }
    this.history = entries.slice(-HISTORY_SIZE);
  }

  /** 切れた人の、頻度の記録を捨てる（メモリを増やさない） */
  forget(playerId: string) { this.last.delete(playerId); }
}
