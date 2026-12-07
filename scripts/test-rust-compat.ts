import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import request from 'supertest';
import { createApp } from '../server/src/app.js';

const HELP = `Usage: tsx scripts/test-rust-compat.ts [workbench-core-cli.exe] [options]

  --exe PATH       CLI executable (or WORKBENCH_CORE_CLI)
  --node-only      Validate the entire fixture against a NEW isolated Node app;
                   no Rust process is launched and no parity result is claimed.
  --artifacts DIR  Evidence parent (default: test-results/rust-compat)
  --help           Show help without creating ledgers or starting the Rust CLI.

Default mode compares every complete response, including errors and nested rows.
Only created_at/updated_at values are normalized. Each run retains its fresh
Node/Rust databases, upload fixture, CLI stderr, and a unique JSON report.
`;
interface Options { exe?: string; nodeOnly: boolean; artifacts: string; help: boolean }
function options(args: string[]): Options {
  const result: Options = { exe: process.env.WORKBENCH_CORE_CLI, nodeOnly: false, artifacts: resolve('test-results/rust-compat'), help: false };
  let positional = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') { result.help = true; return result; }
    if (argument === '--node-only') result.nodeOnly = true;
    else if (argument === '--exe' || argument === '--artifacts') {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + argument);
      if (argument === '--exe') result.exe = value;
      else result.artifacts = resolve(value);
    } else if (!argument.startsWith('-') && !positional) { result.exe = argument; positional = true; }
    else throw new Error('Unknown argument: ' + argument);
  }
  if (!result.nodeOnly && !result.exe) throw new Error('Provide the CLI executable, WORKBENCH_CORE_CLI, or --node-only.\n' + HELP);
  if (result.exe) result.exe = resolve(result.exe);
  return result;
}
function errorJSON(error: unknown) {
  return error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) };
}
function normalized(value: any): any {
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, ['created_at', 'updated_at'].includes(key) ? '<timestamp>' : normalized(val)]));
  return value;
}
async function bounded<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

/** One directly spawned CLI; no process-name scans or unrelated process cleanup. */
function startRust(executable: string, root: string, uploads: string, today: string, stderrPath: string) {
  const stderr = openSync(stderrPath, 'wx');
  let child: ChildProcessWithoutNullStreams;
  try { child = spawn(executable, ['--db', join(root, 'rust', 'workbench.sqlite'), '--uploads', uploads, '--today', today], { stdio: ['pipe', 'pipe', stderr], windowsHide: true }) as ChildProcessWithoutNullStreams; }
  catch (error) { closeSync(stderr); throw error; }
  let sequence = 0;
  let fatal: Error | undefined;
  let closing = false;
  let exited = false;
  let started = false;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const fail = (error: Error) => {
    fatal ??= error;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
    pending.clear();
  };
  // 'close' guarantees stdout has drained, including a final response before exit.
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => child.once('close', (code, signal) => done({ code, signal })));
  child.on('spawn', () => { started = true; });
  child.on('error', fail);
  child.on('exit', (code, signal) => { exited = true; if (!closing || pending.size) fail(new Error(`Rust CLI exited unexpectedly: code=${code} signal=${signal}`)); });
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  const lines = createInterface({ input: child.stdout });
  lines.on('error', fail);
  lines.on('line', line => {
    try {
      const result = JSON.parse(line);
      assert.ok(result && Number.isSafeInteger(result.id) && typeof result.ok === 'boolean', 'Malformed CLI response envelope');
      assert.deepEqual(Object.keys(result).sort(), result.ok ? ['data', 'id', 'ok'] : ['error', 'id', 'ok'], 'Unexpected CLI envelope fields');
      if (!result.ok) assert.ok(result.error && Number.isInteger(result.error.status) && result.error.status >= 400 && result.error.status <= 599 && typeof result.error.error === 'string', 'Malformed CLI error');
      const item = pending.get(result.id);
      assert.ok(item, 'Unexpected CLI response id: ' + result.id);
      clearTimeout(item.timer); pending.delete(result.id); item.resolve(result);
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  return {
    pid: child.pid,
    get started() { return started; },
    abort: fail,
    call(method: string, path: string, body?: unknown): Promise<any> {
      if (fatal) return Promise.reject(fatal);
      if (closing || exited || child.stdin.destroyed || !child.stdin.writable) return Promise.reject(new Error('Rust CLI is unavailable'));
      const id = ++sequence;
      const line = JSON.stringify({ id, method, path, ...(body === undefined ? {} : { body }) }) + '\n';
      return new Promise((resolveResponse, reject) => {
        const timer = setTimeout(() => fail(new Error('Rust CLI timeout: ' + method + ' ' + path)), 20_000);
        pending.set(id, { resolve: resolveResponse, reject, timer });
        child.stdin.write(line, error => { if (error) fail(error); });
      });
    },
    async close() {
      closing = true;
      if (pending.size) fail(new Error('Stopping CLI with outstanding requests'));
      let forced = false;
      try {
        if (!exited && !child.stdin.destroyed) child.stdin.end();
        let result;
        try { result = await bounded(closed, 5000, 'Graceful Rust CLI exit'); }
        catch {
          forced = true;
          // ChildProcess holds the handle for this original process, not a name.
          child.kill('SIGKILL');
          result = await bounded(closed, 5000, 'Owned Rust CLI termination');
        }
        if (fatal) throw fatal;
        assert.equal(forced, false, 'Rust CLI required forced termination');
        assert.equal(result.code, 0, 'Rust CLI must exit cleanly');
        assert.equal(result.signal, null, 'Rust CLI must exit without a signal');
        return { pid: child.pid, ...result, forced, pendingRequests: pending.size };
      } finally {
        lines.close(); child.stdin.destroy(); child.stdout.destroy();
        closeSync(stderr);
      }
    },
  };
}

async function run(config: Options) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-rust-parity-'));
  await mkdir(config.artifacts, { recursive: true });
  const artifactDirectory = await mkdtemp(join(config.artifacts, 'run-'));
  const reportPath = join(artifactDirectory, 'report.json');
  const today = '2026-12-05';
  const nodeUploads = join(root, 'node', 'uploads');
  const rustUploads = join(root, 'rust', 'uploads');
  let node: ReturnType<typeof createApp> | undefined;
  let rust: ReturnType<typeof startRust> | undefined;
  let failure: unknown;
  let interrupted = false;
  const report: any = { reportVersion: 1, mode: config.nodeOnly ? 'node-only' : 'node-rust-parity', status: 'running', startedAt: new Date().toISOString(), today, fixtureDirectory: root, artifactDirectory, executable: config.nodeOnly ? null : config.exe, rustExecuted: false, parityCompared: false, checkedResponses: 0, comparedResponses: 0, normalization: ['created_at', 'updated_at'], checks: [], assertions: [], cleanup: [] };
  const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  const interrupt = () => { interrupted = true; rust?.abort(new Error('Interrupted; stopping the owned CLI')); };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);

  async function both(method: string, path: string, body?: any, expectedStatus = method === 'DELETE' ? 204 : method === 'POST' ? 201 : 200): Promise<any> {
    if (interrupted) throw new Error('Interrupted; cleaning up fixture');
    const began = Date.now();
    const check: any = { sequence: report.checks.length + 1, request: { method, path, ...(body === undefined ? {} : { body }) }, expectedStatus, comparison: config.nodeOnly ? 'not-run' : 'pending' };
    report.checks.push(check);
    try {
      assert.ok(node, 'Node fixture app must be open');
      const server = (request(node.app) as any)[method.toLowerCase()]('/api' + path).timeout({ response: 10000, deadline: 15000 });
      const [oldResult, nextResult] = await Promise.allSettled([body === undefined ? server : server.send(body), rust ? rust.call(method, path, body) : Promise.resolve(null)]);
      if (oldResult.status === 'fulfilled') check.node = { status: oldResult.value.status, body: oldResult.value.status === 204 ? null : oldResult.value.body };
      else check.nodeTransportError = errorJSON(oldResult.reason);
      if (rust) report.rustExecuted = rust.started;
      if (nextResult.status === 'fulfilled' && rust) check.rust = nextResult.value;
      else if (nextResult.status === 'rejected') check.rustTransportError = errorJSON(nextResult.reason);
      if (oldResult.status === 'rejected') throw oldResult.reason;
      if (nextResult.status === 'rejected') throw nextResult.reason;
      assert.equal(check.node.status, expectedStatus, `${method} ${path} Node fixture status: ${JSON.stringify(check.node.body)}`);
      if (rust) {
        const next = nextResult.value;
        const status = next.ok ? (method === 'DELETE' ? 204 : method === 'POST' ? 201 : 200) : next.error.status;
        // Status is transport metadata. Preserve every other error field for comparison.
        const actual = next.ok ? next.data : Object.fromEntries(Object.entries(next.error).filter(([key]) => key !== 'status'));
        check.rustStatus = status;
        assert.equal(status, check.node.status, `${method} ${path} response status`);
        assert.deepEqual(normalized(actual), normalized(check.node.body), `${method} ${path} complete response`);
        check.comparison = 'equal'; report.comparedResponses++;
      }
      check.fixtureStatusPassed = true; report.checkedResponses++;
      return check.node.body;
    } catch (error) { check.error = errorJSON(error); if (rust) check.comparison = 'failed'; throw error; }
    finally { check.durationMs = Date.now() - began; await save(); }
  }
  function payment(detail: any, id: number, expected: { settled: number; remaining: number; status: string }) {
    const item = detail.payments.find((entry: any) => entry.id === id);
    assert.ok(item, 'Expected payment must exist');
    assert.deepEqual({ settled: item.settled_amount, remaining: item.remaining_amount, status: item.status }, expected);
    report.assertions.push({ kind: 'payment-balance', paymentId: id, expected });
  }
  const project = (name: string) => ({ name, location: '', status: 'active', note: '' });
  const expense = (project_id: number, amount: number, extra: object = {}) => ({ date: today, type: 'expense', amount, category: '材料款', project_id, counterparty: '材料商甲', note: '', ...extra });
  try {
    node = createApp({ dbPath: join(root, 'node', 'workbench.sqlite'), uploadDir: nodeUploads, today, clientDist: join(root, 'no-client') });
    if (!config.nodeOnly) {
      assert.ok(config.exe);
      assert.ok((await stat(config.exe)).isFile(), 'CLI path must be a regular file');
      report.executableSha256 = createHash('sha256').update(await readFile(config.exe)).digest('hex');
      await mkdir(rustUploads, { recursive: true });
      report.stderr = join(artifactDirectory, 'rust-stderr.log');
      rust = startRust(config.exe, root, rustUploads, today, report.stderr);
      report.rustLaunchAttempted = true; report.rustPid = rust.pid;
    }
    await both('GET', '/health');
    const p = await both('POST', '/projects', project('中文工程甲'), 201);
    const p2 = await both('POST', '/projects', project('工程乙'), 201);
    const supplier = { name: '材料商甲', category: '钢材,钢材,五金', is_favorite: 1 };
    const s = await both('POST', '/suppliers', supplier, 201);
    assert.equal(s.category, '钢材,五金'); assert.equal(s.is_favorite, 1);
    await both('POST', '/projects', project('中文工程甲'), 409);
    const contract = { number: 'HT-RUST-001', name: '采购合同', type: 'procurement', counterparty: '材料商甲', amount: 100000, sign_date: today, start_date: today, end_date: '2027-03-31', project_id: p.id, supplier_id: s.id };
    const c = await both('POST', '/contracts', contract, 201);
    const a = await both('POST', `/contracts/${c.id}/payments`, { name: '首付款', direction: 'payable', amount: 1000, planned_date: '2026-12-04' }, 201);
    const b = await both('POST', `/contracts/${c.id}/payments`, { name: '尾款', direction: 'payable', amount: 500, planned_date: '2026-12-31' }, 201);
    // payment_id alone must infer contract_id and supplier_id.
    const t1 = await both('POST', '/transactions', expense(p.id, 400, { payment_id: a.id }), 201);
    assert.equal(t1.contract_id, c.id); assert.equal(t1.supplier_id, s.id);
    const t2 = await both('POST', '/transactions', expense(p.id, 600, { contract_id: c.id, payment_id: a.id }), 201);
    const settled = await both('GET', `/contracts/${c.id}`);
    payment(settled, a.id, { settled: 1000, remaining: 0, status: 'paid' });
    assert.equal(settled.summary.paid, 1000); assert.equal(settled.summary.payable_balance, 500);
    await both('POST', '/transactions', expense(p.id, 1, { contract_id: c.id, payment_id: a.id }), 400);
    await both('PUT', `/payments/${a.id}`, { name: '首付款', direction: 'payable', amount: 999, planned_date: '2026-12-04' }, 400);
    await both('PUT', `/payments/${a.id}`, { name: '首付款', direction: 'receivable', amount: 1000, planned_date: '2026-12-04' }, 400);
    await both('PUT', `/transactions/${t1.id}`, expense(p.id, 450, { contract_id: c.id, payment_id: b.id }), 200);
    const moved = await both('GET', `/contracts/${c.id}`);
    payment(moved, a.id, { settled: 600, remaining: 400, status: 'overdue' });
    payment(moved, b.id, { settled: 450, remaining: 50, status: 'pending' });
    assert.equal(moved.summary.paid, 1050);
    await both('DELETE', `/payments/${a.id}`, undefined, 409);
    await both('DELETE', `/transactions/${t2.id}`, undefined, 204);
    const deleted = await both('GET', `/contracts/${c.id}`);
    payment(deleted, a.id, { settled: 0, remaining: 1000, status: 'overdue' });
    payment(deleted, b.id, { settled: 450, remaining: 50, status: 'pending' });
    assert.equal(deleted.summary.paid, 450);
    const income = await both('POST', '/transactions', { date: today, type: 'income', amount: 10000, category: '工程款', project_id: p.id, counterparty: '建设单位', note: '回款' }, 201);
    const direct = await both('POST', '/transactions', expense(p.id, 101, { supplier_id: s.id }), 201);
    for (const path of ['/projects', '/contracts', `/contracts/${c.id}`, '/suppliers', `/suppliers/${s.id}`, '/dashboard', '/transactions', '/transactions?page=1&page_size=1', `/projects/${p.id}/ledger`, `/projects/${p.id}/ledger?month=2026-12&category=${encodeURIComponent('材料款')}`, `/transactions?project_id=${p.id}&supplier_id=${s.id}`, `/transactions?payment_id=${b.id}`, '/contracts?q=HT-RUST', '/suppliers?favorite=1']) await both('GET', path);
    await both('PUT', `/projects/${p2.id}`, { ...project('工程乙'), location: '中文地址', status: 'completed' }, 200);
    await both('PUT', `/suppliers/${s.id}`, { ...supplier, is_favorite: 0, category: '钢材,五金' }, 200);
    assert.equal((await both('GET', '/suppliers?favorite=1')).total, 0);
    assert.equal((await both('GET', '/suppliers?favorite=0')).total, 1);
    await both('PUT', `/suppliers/${s.id}`, supplier, 200);
    await both('PUT', `/contracts/${c.id}`, { ...contract, project_id: p2.id }, 400);
    await both('PUT', `/contracts/${c.id}`, { ...contract, note: '可修改非归属字段' }, 200);
    const beforeAnalysis = await both('GET', `/projects/${p.id}/analysis`);
    assert.deepEqual(beforeAnalysis.summary, { income: 10000, expense: 551, balance: 9449 });
    assert.deepEqual(beforeAnalysis.pending, { receivable: 0, payable: 1050, overdue_receivable: 0, overdue_payable: 1000, receivable_count: 0, payable_count: 2, unscheduled_contracts: 0, unallocated_transactions: 0 });
    assert.equal(beforeAnalysis.transaction_count, 3);
    assert.equal((await both('GET', `/projects/${p2.id}/analysis`)).transaction_count, 0);
    await both('GET', `/projects/${p.id}/analysis?month=2026-12`, undefined, 400);
    await both('GET', '/projects/99999/analysis', undefined, 404);
    report.assertions.push({ kind: 'project-analysis-independent-of-filters-and-precise-node-pending', passed: true });
    const beforeQuotes = await both('GET', '/dashboard');
    const quote = (price: number, date: string, extra: object = {}) => ({ supplier_id: s.id, material_name: '镀锌钢管', category: '钢材', specification: 'DN25', brand: '品牌甲', unit: '米', unit_price: price, quote_date: date, tax_status: 'included', notes: '中文报价', ...extra });
    const q1 = await both('POST', '/material-prices', quote(1200, '2026-11-01'), 201);
    const q2 = await both('POST', '/material-prices', quote(1300, '2026-12-01'), 201);
    const q3 = await both('POST', '/material-prices', quote(1250, '2026-12-01'), 201);
    const q4 = await both('POST', '/material-prices', quote(800, '2026-12-02', { brand: '品牌乙', tax_status: 'excluded' }), 201);
    for (const query of ['', '?latest=1', '?latest=1&price_max=1220', '?latest=1&date_to=2026-11-30', '?sort=price_asc&limit=2&offset=1', '?q='+encodeURIComponent('钢管'), '?category='+encodeURIComponent('钢材')+'&specification=DN25&brand='+encodeURIComponent('品牌甲')+'&unit='+encodeURIComponent('米')+'&tax_status=included', '?supplier_id='+s.id+'&date_from=2026-11-01&date_to=2026-12-31&price_min=1000&price_max=2000']) await both('GET', '/material-prices'+query);
    assert.equal((await both('GET', '/material-prices?latest=1&price_max=1220')).total, 1, 'Latest selection precedes price filtering');
    assert.equal((await both('GET', '/material-prices?latest=1&date_to=2026-11-30')).total, 0, 'Latest selection precedes date filtering');
    const history = await both('GET', `/material-prices/${q2.id}/history`);
    assert.deepEqual(history.items.map((item: any) => item.id), [q3.id, q2.id, q1.id], 'History uses the full material signature and descending ID tie-break');
    await both('PUT', `/material-prices/${q1.id}`, quote(1100, '2026-11-01'), 200);
    await both('DELETE', `/material-prices/${q3.id}`, undefined, 204);
    assert.deepEqual(normalized(await both('GET', '/dashboard')), normalized(beforeQuotes), 'Quotations must not affect finances');
    assert.deepEqual(normalized(await both('GET', `/projects/${p.id}/analysis`)), normalized(beforeAnalysis), 'Quotations must not affect project analysis');
    report.assertions.push({ kind: 'material-prices-do-not-change-finances', passed: true });
    const filename = '12345678-1234-4234-8234-123456789abc.png';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhWQAAAAASUVORK5CYII=', 'base64');
    await writeFile(join(nodeUploads, filename), png, { flag: 'wx' });
    if (rust) await writeFile(join(rustUploads, filename), png, { flag: 'wx' });
    report.uploadFixture = { filename, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), scope: 'Existing-file reference validation; binary upload transport is covered by native desktop acceptance.' };
    const uploaded = await both('POST', '/transactions', expense(p2.id, 100, { voucher_url: '/uploads/'+filename }), 201);
    await both('GET', '/transactions/'+uploaded.id);
    for (const [method,path,body,status] of [
      ['GET','/dashboard?today=2026-02-30',undefined,400], ['GET','/projects?unknown=1',undefined,400], ['GET','/transactions?page=0',undefined,400],
      ['GET','/transactions?page_size=101',undefined,400], ['GET','/transactions?project_id=01',undefined,400], ['GET','/transactions?project_id=1&project_id=2',undefined,400],
      ['GET','/material-prices?latest=0',undefined,400], ['GET','/material-prices?date_from=2026-12-31&date_to=2026-01-01',undefined,400],
      ['GET','/material-prices?price_min=20&price_max=10',undefined,400], ['GET','/material-prices?limit=201',undefined,400],
      ['POST','/projects',{name:'bad',unknown:true},400], ['POST','/suppliers',{name:'bad',favorite:true},400], ['POST','/transactions',expense(p.id,0),400], ['POST','/transactions',expense(p.id,9000000000001),400],
      ['POST','/transactions',expense(p.id,1.5),400], ['POST','/transactions',expense(p.id,1,{voucher_url:'/uploads/../bad.png'}),400],
      ['POST','/transactions',expense(p.id,1,{payment_id:b.id,type:'income'}),400], ['POST','/transactions',expense(p2.id,1,{payment_id:b.id}),400],
      ['DELETE',`/projects/${p.id}`,undefined,409], ['DELETE',`/contracts/${c.id}`,undefined,409], ['DELETE',`/suppliers/${s.id}`,undefined,409],
      ['GET','/transactions/99999',undefined,404], ['GET','/contracts/99999',undefined,404], ['GET','/no-route',undefined,404],
    ] as [string,string,any,number][]) await both(method,path,body,status);
    await both('DELETE', `/transactions/${t1.id}`, undefined, 204);
    await both('PUT', `/payments/${a.id}`, { name: '首付款', direction: 'receivable', amount: 1100, planned_date: '2026-12-06' }, 200);
    const empty = await both('GET', `/contracts/${c.id}`);
    payment(empty, a.id, { settled: 0, remaining: 1100, status: 'pending' });
    payment(empty, b.id, { settled: 0, remaining: 500, status: 'pending' });
    await both('DELETE', `/payments/${a.id}`, undefined, 204);
    await both('DELETE', `/payments/${b.id}`, undefined, 204);
    await both('DELETE', `/contracts/${c.id}`, undefined, 204);
    await both('GET', `/contracts/${c.id}`, undefined, 404);
    for (const path of ['/dashboard','/projects','/contracts','/suppliers','/transactions']) await both('GET',path);
    // Complete successful deletion paths after proving references block deletion.
    for (const quote of [q1, q2, q4]) await both('DELETE', `/material-prices/${quote.id}`, undefined, 204);
    await both('DELETE', `/transactions/${direct.id}`, undefined, 204);
    await both('DELETE', `/suppliers/${s.id}`, undefined, 204);
    await both('DELETE', `/transactions/${income.id}`, undefined, 204);
    await both('DELETE', `/projects/${p.id}`, undefined, 204);
    await both('DELETE', `/transactions/${uploaded.id}`, undefined, 204);
    await both('DELETE', `/projects/${p2.id}`, undefined, 204);
    for (const path of ['/projects', '/contracts', '/suppliers', '/transactions', '/material-prices']) assert.equal((await both('GET', path)).total, 0, 'Fixture must delete every created business row');
    const finalDashboard = await both('GET', '/dashboard');
    assert.deepEqual(finalDashboard.summary, { income: 0, expense: 0, balance: 0 });
    assert.deepEqual(finalDashboard.reminders, { expiring: [], payable: [], receivable: [] });
    report.assertions.push({ kind: 'all-business-fixtures-deleted', passed: true });
    report.schemaVersion = node.db.pragma('user_version', { simple: true });
    if (interrupted) throw new Error('Interrupted');
  } catch (error) { failure = error; report.error = errorJSON(error); }
  finally {
    if (rust) {
      try { report.cleanup.push({ runtime: 'rust', ...(await rust.close()) }); }
      catch (error) { report.cleanup.push({ runtime: 'rust', error: errorJSON(error) }); failure ??= error; }
      finally { report.rustExecuted = rust.started; }
    }
    if (node) {
      try { node.db.close(); report.cleanup.push({ runtime: 'node', databaseClosed: true }); }
      catch (error) { report.cleanup.push({ runtime: 'node', error: errorJSON(error) }); failure ??= error; }
    }
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    if (failure) report.error ??= errorJSON(failure);
    report.ok = !failure;
    report.status = failure ? 'failed' : config.nodeOnly ? 'node-fixture-passed' : 'parity-passed';
    report.parityCompared = !config.nodeOnly && !failure && report.comparedResponses === report.checkedResponses;
    report.finishedAt = new Date().toISOString();
    await save();
    console.log(JSON.stringify({ status: report.status, mode: report.mode, checkedResponses: report.checkedResponses, comparedResponses: report.comparedResponses, parityCompared: report.parityCompared, rustExecuted: report.rustExecuted, report: reportPath, fixtures: root }));
  }
  if (failure) throw failure;
}

try {
  const config = options(process.argv.slice(2));
  if (config.help) console.log(HELP);
  else await run(config);
} catch (error) { console.error(error instanceof Error ? error.stack : error); process.exitCode = 1; }
