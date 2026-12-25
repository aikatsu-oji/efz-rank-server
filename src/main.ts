import { createApp } from './server.ts';
import { Persister, pgDb } from './db.ts';
import { MAX_HOURS } from './history.ts';
import { HISTORY_SIZE } from './chat.ts';

const port = Number(process.env.PORT ?? 8080);
const udpPort = Number(process.env.UDP_PORT ?? 8081);

// DATABASE_URL があればPostgreSQLに保存・復元する。無ければメモリのみ（再起動で消える）。
let persist: Persister | undefined;
if (process.env.DATABASE_URL) {
  persist = new Persister(await pgDb(process.env.DATABASE_URL));
  await persist.migrate();
} else {
  console.warn('DATABASE_URL 未設定: データは保存されません');
}

const app = createApp({ persist, log: (line) => console.log(line) });
if (persist) {
  const d = await persist.load();
  app.svc.restore(d);
  const rm = await persist.loadReplayMetas();
  app.replays.restore(rm);
  app.history.restore(await persist.loadSamples(Date.now() - (MAX_HOURS + 24) * 3_600_000));
  app.chat.restore(await persist.loadChatRecent(HISTORY_SIZE));
  console.log(`restored: ${d.players.length} players, ${d.matches.length} matches, ${rm.length} replays`);
}
app.udp.listen(udpPort).then((p) => console.log(`udp relay/stun on :${p}`));
app.http.listen(port, () => console.log(`efz-rank-server listening on :${port}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    app.close();
    await persist?.close(); // 積まれた書き込みを流し切ってから終了
    process.exit(0);
  });
}
