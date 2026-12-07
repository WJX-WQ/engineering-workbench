import { resolve } from 'node:path';
import { createApp } from '../server/src/app.ts';

// 浏览器验收使用独立内存库，绝不读写正式账本。
const { app, db } = createApp({
  dbPath: ':memory:',
  uploadDir: resolve('test-results/e2e-uploads'),
  clientDist: resolve('client/dist'),
});
const server = app.listen(4317, '127.0.0.1', () => {
  console.log('E2E 独立工作台：http://127.0.0.1:4317');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => server.close(() => { db.close(); process.exit(0); }));
}
