import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error('Invalid release version');
const source = join(root, 'release', `工程工作台-${version}-x64.exe`);
const output = resolve(process.env.WORKBENCH_RELEASE_DIR || join(parse(root).root, 'EngineeringWorkbench-Releases', version));
const withinWorkspace = relative(root.toLowerCase(), output.toLowerCase());
if (!withinWorkspace || (!withinWorkspace.startsWith('..') && !isAbsolute(withinWorkspace))) {
  throw new Error('发布目录必须位于源码工作区之外，以避免继承工作区的低完整性标签。请设置 WORKBENCH_RELEASE_DIR。');
}
await stat(source);
await mkdir(output, { recursive: true });
const destination = join(output, basename(source));
const temporary = join(output, `${basename(source)}.${randomUUID()}.tmp`);
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest('hex').toUpperCase();
}
try {
  // Create a new file in the publication directory. Do not copy the source
  // security descriptor or alter any existing file/directory ACL or label.
  await pipeline(createReadStream(source), createWriteStream(temporary, { flags: 'wx' }));
  const [sourceHash, publishedHash] = await Promise.all([sha256(source), sha256(temporary)]);
  if (sourceHash !== publishedHash) throw new Error('Installer publication hash mismatch');
  await rename(temporary, destination);
  const manifest = { version, installer: destination, bytes: (await stat(destination)).size, sha256: publishedHash };
  await writeFile(join(output, `${basename(source)}.sha256`), `${publishedHash}  ${basename(source)}\n`, 'utf8');
  await writeFile(join(output, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(manifest, null, 2));
} catch (error) {
  if (dirname(temporary) === output) await rm(temporary, { force: true }).catch(() => {});
  throw error;
}
