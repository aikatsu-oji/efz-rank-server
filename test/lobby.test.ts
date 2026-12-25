import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';

test('ロビー: アプリの申告で、Concerto のロビーにいる人を数える（切れたら外す・名前は出さない）', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const stats = async () => (await (await fetch(`http://${base}/stats`)).json()) as { lobby: { users: number; global: number } };
  const reg = async (name: string) => (await fetch(`http://${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
  const connect = (tok: string) => new Promise<WebSocket>((res) => { const ws = new WebSocket(`ws://${base}/ws?token=${tok}`); ws.on('open', () => res(ws)); });
  const wait = async (f: () => Promise<boolean>) => { for (let i = 0; i < 40; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } };
  const [a, b] = [await reg('SecretNameA'), await reg('SecretNameB')];
  const [wa, wb] = [await connect(a.token), await connect(b.token)];
  assert.deepEqual((await stats()).lobby, { users: 0, global: 0 });            // 最初は、0
  wa.send(JSON.stringify({ type: 'presence.lobby', on: true, kind: 'global' }));
  wb.send(JSON.stringify({ type: 'presence.lobby', on: true, kind: 'room' }));
  await wait(async () => (await stats()).lobby.users === 2);
  assert.deepEqual((await stats()).lobby, { users: 2, global: 1 });            // 共通ロビー1・部屋1
  assert.ok(!JSON.stringify(await stats()).includes('SecretName'));            // 名前は出ない
  wa.send(JSON.stringify({ type: 'presence.lobby', on: false }));              // 出た
  await wait(async () => (await stats()).lobby.users === 1);
  assert.deepEqual((await stats()).lobby, { users: 1, global: 0 });
  wb.close();                                                                  // 切れたら、数えない
  await wait(async () => (await stats()).lobby.users === 0);
  assert.deepEqual((await stats()).lobby, { users: 0, global: 0 });
  wa.close(); app.close();
});
