// UDPサーバー: 自分のグローバルアドレスの観測(STUN相当)と、直結できない組み合わせ向けの中継。
//
// 制御パケット = MAGIC(4) + type(1) + payload。MAGICで始まらないパケットはゲームデータで、
// 登録済みアドレスから来たものだけを相手へそのまま転送する。
import dgram from 'node:dgram';

export const MAGIC = Buffer.from([0xef, 0x5a, 0x50, 0x01]);
const T_WHO = 0x57; // 'W'
const T_INFO = 0x49; // 'I'
const T_REG = 0x52; // 'R'
const T_OK = 0x4b; // 'K'
const T_READY = 0x59; // 'Y' ホストのRevivalが待ち受け開始した合図(相手へ転送)
const SESSION_TTL_MS = 2 * 3600_000;

interface Session {
  keys: [string, string];
  addrs: [dgram.RemoteInfo | undefined, dgram.RemoteInfo | undefined];
  expires: number;
  id: string;                        // 試合ID（ログ用。先頭8文字だけ出す）
  readySeen: [boolean, boolean];     // 「準備完了」の合図を、どちら側から受けたか
  readyDropped: number;              // 相手が未登録で、転送できなかった合図の数
  packets: [number, number];         // 中継したゲームデータの数（ホスト→ゲスト、ゲスト→ホスト）
}
const ROLE = ['host', 'guest'] as const;

const ctrl = (type: number, payload: Buffer | string = '') => Buffer.concat([MAGIC, Buffer.from([type]), Buffer.from(payload)]);
const addrKey = (r: { address: string; port: number }) => `${r.address}:${r.port}`;

export class UdpRelay {
  sock = dgram.createSocket('udp4');
  private byKey = new Map<string, { s: Session; i: 0 | 1 }>();
  private byAddr = new Map<string, { s: Session; i: 0 | 1 }>();
  private now: () => number;
  private log: (line: string) => void;
  private rejected = 0;
  private rejectedLoggedAt = 0;

  /** log には、IP・ポートは、渡さない（試合IDの先頭8文字と、役割だけ） */
  constructor(now: () => number = Date.now, log: (line: string) => void = () => {}) {
    this.now = now;
    this.log = log;
    this.sock.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((res) => this.sock.bind(port, host, () => res(this.sock.address().port)));
  }

  /** マッチ成立時に呼ぶ。2人分の中継キーを許可する。 */
  allow(keyA: string, keyB: string, matchId = '') {
    const s: Session = { keys: [keyA, keyB], addrs: [undefined, undefined], expires: this.now() + SESSION_TTL_MS,
      id: matchId.slice(0, 8), readySeen: [false, false], readyDropped: 0, packets: [0, 0] };
    this.byKey.set(keyA, { s, i: 0 });
    this.byKey.set(keyB, { s, i: 1 });
  }

  /** 期限切れの掃除（定期的に呼ぶ） */
  sweep() {
    const t = this.now();
    for (const [k, v] of this.byKey) {
      if (v.s.expires > t) continue;
      this.byKey.delete(k);
      for (const a of v.s.addrs) if (a) this.byAddr.delete(addrKey(a));
    }
  }

  private onMessage(msg: Buffer, rinfo: dgram.RemoteInfo) {
    if (msg.length >= 5 && msg.subarray(0, 4).equals(MAGIC)) {
      const type = msg[4];
      if (type === T_WHO) {
        this.sock.send(ctrl(T_INFO, JSON.stringify({ host: rinfo.address, port: rinfo.port })), rinfo.port, rinfo.address);
      } else if (type === T_READY) {
        // 対戦準備完了の合図。登録済みの相手へそのまま転送する
        const me = this.byAddr.get(addrKey(rinfo));
        const peer = me?.s.addrs[me.i === 0 ? 1 : 0];
        if (peer) this.sock.send(msg, peer.port, peer.address);
        if (me) {                                   // 中継経由で、合図が来た（直結のときは、ここへは来ない）
          const s = me.s;
          if (peer && !s.readySeen[me.i]) { s.readySeen[me.i] = true; this.log(`udp ready id=${s.id} from=${ROLE[me.i]} relayed=yes`); }
          if (!peer && s.readyDropped++ < 3) this.log(`udp ready id=${s.id} from=${ROLE[me.i]} relayed=no (peer_not_registered)`);
        }
      } else if (type === T_REG) {
        const hit = this.byKey.get(msg.subarray(5).toString());
        if (!hit) { this.noteRejected(); return; }
        const prev = hit.s.addrs[hit.i];
        hit.s.addrs[hit.i] = rinfo;
        this.byAddr.set(addrKey(rinfo), hit);
        this.sock.send(ctrl(T_OK), rinfo.port, rinfo.address);
        if (!prev) this.log(`udp reg id=${hit.s.id} role=${ROLE[hit.i]} peer_registered=${hit.s.addrs[hit.i === 0 ? 1 : 0] ? 'yes' : 'no'}`);
        else if (addrKey(prev) !== addrKey(rinfo)) { this.byAddr.delete(addrKey(prev)); this.log(`udp reg id=${hit.s.id} role=${ROLE[hit.i]} moved`); }
      }
      return;
    }
    const me = this.byAddr.get(addrKey(rinfo));
    const peer = me?.s.addrs[me.i === 0 ? 1 : 0];
    if (peer) this.sock.send(msg, peer.port, peer.address);
    if (me) {                                       // 中継したデータの数。1, 10, 100, 1000… 個目で、記録する（記録が増えすぎないように）
      const n = ++me.s.packets[me.i];
      if (peer && /^10*$/.test(String(n))) this.log(`udp data id=${me.s.id} dir=${ROLE[me.i]}>${ROLE[me.i === 0 ? 1 : 0]} packets=${n}`);
    }
  }

  /** 許可されていない登録（キー違い・期限切れ）。10秒に1回だけ、まとめて記録する */
  private noteRejected() {
    this.rejected++;
    const t = this.now();
    if (t - this.rejectedLoggedAt < 10_000) return;
    this.rejectedLoggedAt = t;
    this.log(`udp reg_rejected count=${this.rejected}`);
  }

  close() { this.sock.close(); }
}
