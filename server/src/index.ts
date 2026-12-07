import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createApp } from './app.js';

export function startServer() {
  const portText = process.env.PORT ?? '3001';
  if (!/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) throw new Error('PORT 必须为 1–65535 的整数');
  const port = Number(portText);
  const host = process.env.HOST ?? '127.0.0.1';
  if (!host.trim()) throw new Error('HOST 不能为空');
  const { app, db } = createApp();
  const server = app.listen(port, host);
  let stopping = false;
  let databaseClosed = false;
  const closeDatabase = () => {
    if (!databaseClosed) { databaseClosed = true; db.close(); }
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      closeDatabase();
    }, 10_000);
    deadline.unref();
    server.close(error => {
      clearTimeout(deadline);
      closeDatabase();
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      if (error) { console.error('[server] 关闭失败', error); process.exitCode = 1; }
    });
    server.closeIdleConnections();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.once('listening', () => console.log(`[server] http://${host}:${port}`));
  server.once('error', error => {
    console.error('[server] 启动失败', error);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    closeDatabase();
    process.exitCode = 1;
  });
  return { app, db, server, stop };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { startServer(); }
  catch (error) { console.error('[server] 启动失败', error); process.exitCode = 1; }
}
