import test from 'node:test';
import assert from 'node:assert/strict';
import { createResourceLoader } from '../client/src/lib/resources.ts';
import { withAbortSignal } from '../client/src/lib/abort.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

test('并发读取同一资料只发一次请求，一个消费者取消不会影响另一个', async () => {
  const response = deferred<unknown>();
  let starts = 0;
  let backendSignal!: AbortSignal;
  const loader = createResourceLoader((_path, signal) => { starts += 1; backendSignal = signal; return withAbortSignal(() => response.promise, signal); });
  const first = new AbortController();
  const second = new AbortController();
  const pendingFirst = loader.get('/suppliers', first.signal);
  const pendingSecond = loader.get('/suppliers', second.signal);
  first.abort();
  await assert.rejects(pendingFirst, { name: 'AbortError' });
  assert.equal(starts, 1);
  assert.equal(backendSignal.aborted, false);
  response.resolve({ items: [{ id: 1 }] });
  assert.deepEqual(await pendingSecond, { items: [{ id: 1 }] });
});

test('最后一个消费者退出后取消底层请求，过期结果不进入缓存', async () => {
  const response = deferred<unknown>();
  let backendSignal!: AbortSignal;
  let starts = 0;
  const loader = createResourceLoader((_path, signal) => { starts += 1; backendSignal = signal; return withAbortSignal(() => response.promise, signal); });
  const consumer = new AbortController();
  const pending = loader.get('/projects', consumer.signal);
  await Promise.resolve();
  consumer.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(backendSignal.aborted, true);
  response.resolve({ stale: true });
  assert.deepEqual(await loader.get('/projects', new AbortController().signal), { stale: true });
  assert.equal(starts, 2);
});

test('StrictMode同一轮清理后重订阅复用请求，不发送两次查询', async () => {
  const response = deferred<unknown>();
  let starts = 0;
  let backendSignal!: AbortSignal;
  const loader = createResourceLoader((_path, signal) => { starts += 1; backendSignal = signal; return withAbortSignal(() => response.promise, signal); });
  const first = new AbortController();
  const pendingFirst = loader.get('/dashboard', first.signal);
  first.abort();
  const pendingSecond = loader.get('/dashboard', new AbortController().signal);
  await assert.rejects(pendingFirst, { name: 'AbortError' });
  assert.equal(backendSignal.aborted, false);
  response.resolve({ current: true });
  assert.deepEqual(await pendingSecond, { current: true });
  assert.equal(starts, 1);
});

test('缓存按TTL过期，写入后的全局失效和单路径重试都会重新查询', async () => {
  let clock = 100;
  let starts = 0;
  const loader = createResourceLoader(async (path) => ({ path, sequence: ++starts }), { ttlMs: 30, now: () => clock });
  const read = (path = '/suppliers') => loader.get(path, new AbortController().signal);
  assert.deepEqual(await read(), { path: '/suppliers', sequence: 1 });
  assert.deepEqual(await read(), { path: '/suppliers', sequence: 1 });
  clock = 131;
  assert.deepEqual(await read(), { path: '/suppliers', sequence: 2 });
  await read('/projects');
  loader.invalidate('/suppliers');
  assert.deepEqual(await read('/projects'), { path: '/projects', sequence: 3 });
  assert.deepEqual(await read(), { path: '/suppliers', sequence: 4 });
  loader.invalidate();
  assert.deepEqual(await read('/projects'), { path: '/projects', sequence: 5 });
});

test('缓存容量有界，滚动不同筛选不会无限保留查询结果', async () => {
  let starts = 0;
  const loader = createResourceLoader(async (path) => ({ path, sequence: ++starts }), { maxEntries: 2 });
  const read = (path: string) => loader.get(path, new AbortController().signal);
  await read('/suppliers?q=a');
  await read('/suppliers?q=b');
  await read('/suppliers?q=c');
  assert.deepEqual(await read('/suppliers?q=c'), { path: '/suppliers?q=c', sequence: 3 });
  assert.deepEqual(await read('/suppliers?q=a'), { path: '/suppliers?q=a', sequence: 4 });
});

test('失败不缓存，重试能够取得正常数据', async () => {
  let starts = 0;
  const loader = createResourceLoader(async () => { if (++starts === 1) throw new Error('首次服务不可用'); return { items: [] }; });
  await assert.rejects(loader.get('/projects', new AbortController().signal), /首次服务不可用/);
  assert.deepEqual(await loader.get('/projects', new AbortController().signal), { items: [] });
  assert.equal(starts, 2);
});

test('局部重新加载不取消其他已订阅消费者，新读取独立发起', async () => {
  const first = deferred<unknown>();
  const second = deferred<unknown>();
  let starts = 0;
  const signals: AbortSignal[] = [];
  const loader = createResourceLoader((_path, signal) => { signals.push(signal); return ++starts === 1 ? first.promise : second.promise; });
  const oldRead = loader.get('/projects', new AbortController().signal);
  await Promise.resolve();
  loader.invalidate('/projects');
  const newRead = loader.get('/projects', new AbortController().signal);
  await Promise.resolve();
  assert.equal(signals[0].aborted, false);
  second.resolve({ version: 2 });
  first.resolve({ version: 1 });
  assert.deepEqual(await newRead, { version: 2 });
  assert.deepEqual(await oldRead, { version: 1 });
  assert.deepEqual(await loader.get('/projects', new AbortController().signal), { version: 2 });
});

test('按路径订阅即使尚无缓存项也能收到失效通知', async () => {
  let starts = 0;
  const loader = createResourceLoader(async () => ({ sequence: ++starts }));
  let invalidations = 0;
  const stop = loader.subscribe('/dashboard?view=summary', () => { invalidations += 1; });
  loader.invalidateWhere((path) => path.startsWith('/dashboard'));
  assert.equal(invalidations, 1);
  stop();
  await loader.get('/dashboard?view=summary', new AbortController().signal);
  loader.invalidate('/dashboard?view=summary');
  assert.equal(invalidations, 1);
});

test('预先取消的消费者不创建请求', async () => {
  let starts = 0;
  const loader = createResourceLoader(async () => { starts += 1; });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(loader.get('/projects', controller.signal), { name: 'AbortError' });
  assert.equal(starts, 0);
});
