import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { UdpRelay, MAGIC } from '../src/udp.ts';

const client = () => {
  const s = dgram.createSocket('udp4');
  const q: Buffer[] = [];
  const waiters: Array<(b: Buffer) => void> = [];
  s.on('message', (m) => (waiters.shift() ?? ((b: Buffer) => q.push(b)))(m));
  const next = () => new Promise<Buffer>((r) => (q.length ? r(q.shift()!) : waiters.push(r)));
  return { s, next, bind: () => new Promise<void>((r) => s.bind(0, '127.0.0.1', () => r())) };
};
const ctl = (t: string, p = '') => Buffer.concat([MAGIC, Buffer.from(t), Buffer.from(p)]);

test('UDP: WHOで観測アドレスを返す / 登録した2者間だけ転送する', async () => {
  const relay = new UdpRelay();
  const port = await relay.listen(0, '127.0.0.1');
  relay.allow('keyA', 'keyB');
  const a = client(), b = client(), x = client();
  await Promise.all([a.bind(), b.bind(), x.bind()]);

  a.s.send(ctl('W'), port, '127.0.0.1');
  const info = JSON.parse((await a.next()).subarray(5).toString());
  assert.equal(info.port, a.s.address().port);

  a.s.send(ctl('R', 'keyA'), port, '127.0.0.1');
  b.s.send(ctl('R', 'keyB'), port, '127.0.0.1');
  assert.equal((await a.next())[4], 0x4b);
  assert.equal((await b.next())[4], 0x4b);

  a.s.send(Buffer.from('hello'), port, '127.0.0.1');
  assert.equal((await b.next()).toString(), 'hello');
  b.s.send(Buffer.from('world'), port, '127.0.0.1');
  assert.equal((await a.next()).toString(), 'world');

  // 未登録の送信元・不正キーは無視される
  x.s.send(Buffer.from('evil'), port, '127.0.0.1');
  x.s.send(ctl('R', 'nope'), port, '127.0.0.1');
  a.s.send(Buffer.from('after'), port, '127.0.0.1');
  assert.equal((await b.next()).toString(), 'after');

  for (const c of [a, b, x]) c.s.close();
  relay.close();
});

test('UDP の記録: 登録・準備完了・データの数が出る。IP もポートも、鍵も、出ない。不正な登録は、まとめて出る', async () => {
  const lines: string[] = [];
  let now = 1_000_000;
  const relay = new UdpRelay(() => now, (l) => lines.push(l));
  const port = await relay.listen(0, '127.0.0.1');
  relay.allow('keyAAAA', 'keyBBBB', 'abcdef0123456789');
  const a = client(), b = client(), x = client();
  await Promise.all([a.bind(), b.bind(), x.bind()]);
  const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  a.s.send(ctl('R', 'keyAAAA'), port, '127.0.0.1'); await a.next();
  a.s.send(ctl('Y'), port, '127.0.0.1'); await wait();                  // 相手が、まだ登録していない
  b.s.send(ctl('R', 'keyBBBB'), port, '127.0.0.1'); await b.next();
  a.s.send(ctl('Y'), port, '127.0.0.1'); await b.next();                // 今度は、転送される
  for (let i = 0; i < 12; i++) { a.s.send(Buffer.from('d' + i), port, '127.0.0.1'); await b.next(); }
  b.s.send(Buffer.from('x'), port, '127.0.0.1'); await a.next();
  x.s.send(ctl('R', 'nope'), port, '127.0.0.1'); x.s.send(ctl('R', 'nope2'), port, '127.0.0.1'); await wait();
  now += 11_000;
  x.s.send(ctl('R', 'nope3'), port, '127.0.0.1'); await wait();

  const text = lines.join('\n');
  assert.ok(lines.includes('udp reg id=abcdef01 role=host peer_registered=no'));
  assert.ok(lines.includes('udp reg id=abcdef01 role=guest peer_registered=yes'));
  assert.ok(lines.includes('udp ready id=abcdef01 from=host relayed=no (peer_not_registered)'));
  assert.ok(lines.includes('udp ready id=abcdef01 from=host relayed=yes'));
  assert.ok(lines.includes('udp data id=abcdef01 dir=host>guest packets=1'));
  assert.ok(lines.includes('udp data id=abcdef01 dir=host>guest packets=10'));
  assert.ok(!text.includes('packets=11') && !text.includes('packets=2 '), '1, 10, 100… 個目だけ');
  assert.ok(lines.includes('udp data id=abcdef01 dir=guest>host packets=1'));
  assert.equal(lines.filter((l) => l.startsWith('udp reg_rejected')).length, 2, '10秒に1回だけ（最初の1回と、11秒後の1回）');
  assert.ok(lines.includes('udp reg_rejected count=1') && lines.includes('udp reg_rejected count=3'));
  assert.ok(!/127\.0\.0\.1|keyAAAA|keyBBBB|nope|\b\d{5}\b/.test(text), 'IP・ポート・鍵は、記録に出さない');
  for (const c of [a, b, x]) c.s.close();
  relay.close();
});
