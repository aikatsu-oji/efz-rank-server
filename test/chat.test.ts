import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.ts';
import { ChatRoom, MAX_PHRASE_ID, MIN_INTERVAL_MS } from '../src/chat.ts';

test('chat: 番号の検証・頻度制限・履歴の上限', () => {
  const room = new ChatRoom();
  assert.deepEqual(room.say('a', 0, null, 1000), { error: 'bad_phrase' });
  assert.deepEqual(room.say('a', MAX_PHRASE_ID + 1, null, 1000), { error: 'bad_phrase' });
  assert.deepEqual(room.say('a', 'x', null, 1000), { error: 'bad_phrase' });
  assert.deepEqual(room.say('a', 1, 999, 1000), { error: 'bad_phrase' });
  const ok = room.say('a', 5, 3, 1000);
  assert.ok(!('error' in ok) && ok.phrase === 5 && ok.charId === 3);
  assert.deepEqual(room.say('z', 6, null, 1000), { error: 'bad_phrase' });          // 一覧に無い番号
  assert.deepEqual(room.say('a', 4, null, 1000 + MIN_INTERVAL_MS - 1), { error: 'too_fast' });   // 続けて送れない
  assert.ok(!('error' in room.say('b', 4, null, 1001)));                                          // 別の人は、送れる
  assert.ok(!('error' in room.say('a', 4, null, 1000 + MIN_INTERVAL_MS)));
  for (let i = 0; i < 50; i++) room.say(`u${i}`, 1, null, 5000 + i);
  assert.equal(room.recent().length, 30);
});

test('chat: 定型文を、つないでいる全員へ中継する（名前・称号つき、自由入力は通さない）', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const reg = async (name: string) => (await fetch(`http://${base}/auth/register`, { method: 'POST', body: JSON.stringify({ name }) })).json() as Promise<{ token: string }>;
  const connect = (tok: string) => new Promise<WebSocket>((res) => { const ws = new WebSocket(`ws://${base}/ws?token=${tok}`); ws.on('open', () => res(ws)); });
  const inbox = new Map<WebSocket, Array<Record<string, unknown>>>();
  const track = (ws: WebSocket) => { inbox.set(ws, []); ws.on('message', (raw) => inbox.get(ws)!.push(JSON.parse(String(raw)))); return ws; };
  const wait = async (f: () => boolean) => { for (let i = 0; i < 40; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 50)); } };
  const [a, b] = [await reg('ChatA'), await reg('ChatB')];
  const [wa, wb] = [track(await connect(a.token)), track(await connect(b.token))];
  wa.send(JSON.stringify({ type: 'chat.say', phrase: 4, charId: 2 }));
  await wait(() => inbox.get(wb)!.some((m) => m.type === 'chat.msg'));
  const got = inbox.get(wb)!.find((m) => m.type === 'chat.msg')!;
  assert.equal(got.phrase, 4);
  assert.equal(got.charId, 2);
  assert.equal((got.from as { name: string }).name, 'ChatA');
  assert.equal(got.mine, false);
  assert.equal(inbox.get(wa)!.find((m) => m.type === 'chat.msg')!.mine, true);      // 自分にも返る（記録に出すため）
  wa.send(JSON.stringify({ type: 'chat.say', text: 'free text', phrase: 'x' }));     // 文章は通さない
  await wait(() => inbox.get(wa)!.some((m) => m.type === 'error'));
  assert.ok(inbox.get(wa)!.some((m) => m.type === 'error'));
  wb.send(JSON.stringify({ type: 'chat.history' }));
  await wait(() => inbox.get(wb)!.some((m) => m.type === 'chat.history'));
  const hist = inbox.get(wb)!.find((m) => m.type === 'chat.history')! as { items: Array<{ phrase: number }> };
  assert.equal(hist.items.length, 1);
  assert.equal(hist.items[0].phrase, 4);
  wa.close(); wb.close(); app.close();
});

test('chat: GET /chat/phrases は、分類と文面（日英）を返す。version は、中身が同じなら同じ', async () => {
  const app = createApp({ tickMs: 50 });
  await new Promise<void>((r) => app.http.listen(0, r));
  const base = `127.0.0.1:${(app.http.address() as AddressInfo).port}`;
  const get = async () => (await (await fetch(`http://${base}/chat/phrases`)).json()) as { version: string; categories: Array<{ id: string; name: { ja: string; en: string } }>; phrases: Array<{ id: number; category: string; text: { ja: string; en: string } }> };
  const a = await get();
  assert.ok(a.categories.length >= 4 && a.phrases.length >= 20);
  assert.ok(a.phrases.every((x) => x.text.ja && x.text.en && a.categories.some((c) => c.id === x.category)));
  assert.equal(new Set(a.phrases.map((x) => x.id)).size, a.phrases.length);       // 番号は、重ならない
  assert.equal((await get()).version, a.version);
  app.close();
});
