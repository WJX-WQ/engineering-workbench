import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const target = new URL('../server/dist/src/', import.meta.url);
await mkdir(target, { recursive: true });
await copyFile(new URL('../server/src/schema.sql', import.meta.url), new URL('schema.sql', target));
console.log(`已复制数据库 schema → ${fileURLToPath(target)}`);
