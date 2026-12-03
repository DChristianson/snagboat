import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NormalizedEvent } from '@snagboat/schema';
import { AuditLog } from '../../advisor/audit';
import { runCli } from '../../cli/main';
import { saveConfig } from '../../core/config';
import { EventLog } from '../../core/eventLog';
import { AggregateStore } from '../../core/retention';
import { CoreClient } from '../../core/service/client';
import { CoreInfo, coreRequest, readCoreFile } from '../../core/service/coreFile';
import { CoreService } from '../../core/service/server';
import { StoreWriter } from '../../core/service/storeWriter';
import { openWorkspaceStore, userDataDir } from '../../core/userStore';
import { ResponseLog } from '../../heuristics/responses';

// Rewrites of a workspace's days, done by the core for every front door (snagboat-79f.16).

const at = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const ev = (id: string, over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  eventId: id, sessionId: 's', agent: 'claude-code', ts: at(), kind: 'turn_stop', status: 'success', raw: { adapter: 'test', ref: id }, ...over,
});
const tool = (id: string, command: string): NormalizedEvent => ev(id, { kind: 'tool_call', toolName: 'Bash', toolCategory: 'shell', target: command });

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A home with two workspaces and a running core; a client on the first. */
async function setUp(events: NormalizedEvent[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snagboat-maintenance-')));
  const home = path.join(root, '.snagboat');
  const [a, b] = [path.join(root, 'a'), path.join(root, 'b')];
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const dirs: string[] = [];
  for (const w of [a, b]) {
    const dir = await openWorkspaceStore(home, { workspace: w, folder: w });
    dirs.push(dir);
    const log = new EventLog(dir, { workspace: w });
    await log.init();
    for (const e of events) log.append(e);
    await log.flush();
  }
  const core = await CoreService.start({ home, version: 'test', idleMs: 0, ingestEveryMs: 60_000, collect: false });
  const ensure = async (): Promise<CoreInfo> => readCoreFile(home)!;
  const client = await CoreClient.connect({ home, cliPath: '/nowhere', workspace: a, ensure });
  const other = await CoreClient.connect({ home, cliPath: '/nowhere', workspace: b, ensure });
  let rewritten = 0;
  let others = 0;
  let replays = 0;
  client.follow({ onEvents: () => undefined, onReplayed: () => (replays += 1), onRewritten: () => (rewritten += 1) }, at());
  other.follow({ onEvents: () => undefined, onReplayed: () => (replays += 1), onRewritten: () => (others += 1) }, at());
  await waitFor(() => replays === 2);
  const stop = async () => {
    client.close();
    other.close();
    await core.stop();
  };
  return { root, home, a, b, dirs, core, client, stop, rewritten: () => rewritten, others: () => others };
}

const read = (dir: string) => new EventLog(dir).readAll();
const info = (home: string) => readCoreFile(home)!;

async function main() {
  const tests: Array<[string, () => Promise<void>]> = [];
  const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

  test('clear: events, totals and responses go, for that workspace only; its windows hear of it; new events are kept', async () => {
    const s = await setUp([ev('one')]);
    try {
      const aggregates = path.join(s.dirs[0], 'aggregates');
      fs.mkdirSync(aggregates, { recursive: true });
      fs.writeFileSync(path.join(aggregates, '2026-01-01.json'), '{}');
      new ResponseLog(s.dirs[0]).append({ heuristicId: 'x', severity: 'info', startedAt: at() });
      await s.client.clear();
      assert.deepStrictEqual(await read(s.dirs[0]), []);
      assert.deepStrictEqual(await new AggregateStore(s.dirs[0]).listDays(), []);
      assert.deepStrictEqual(await new ResponseLog(s.dirs[0]).readAll(), []);
      assert.strictEqual((await read(s.dirs[1])).length, 1, 'the other workspace keeps its own');
      await waitFor(() => s.rewritten() === 1);
      assert.strictEqual(s.others(), 0, "another workspace's window isn't told");
      // The id was known before the clear: posting it again must store it.
      await s.client.post([ev('one'), ev('two')]);
      assert.deepStrictEqual((await read(s.dirs[0])).map((e) => e.eventId), ['one', 'two']);
    } finally {
      await s.stop();
    }
  });

  test('a rewrite and a write at the same time: neither is lost', async () => {
    const s = await setUp([ev('old', { kind: 'user_prompt', promptText: 'secret' })]);
    try {
      await Promise.all([s.client.removeCapturedText(), ...Array.from({ length: 20 }, (_, i) => s.client.post([ev(`n${i}`)]))]);
      const events = await read(s.dirs[0]);
      assert.strictEqual(events.length, 21);
      assert.ok(!events.some((e) => e.promptText));
      assert.ok((await read(s.dirs[1]))[0].promptText, 'the other workspace keeps its text');
    } finally {
      await s.stop();
    }
  });

  test('relabel: counts, then rewrites, with the categories in use', async () => {
    const s = await setUp([tool('t1', 'frobnicate all'), ev('t2')]);
    try {
      saveConfig(s.home, { version: 1, defaults: { toolCategories: [{ id: 'user:shell/frob', parent: 'shell', label: 'Frob', match: ['frobnicate'] }] }, projects: {} } as never);
      const dry = await s.client.relabel(false);
      assert.strictEqual(s.rewritten(), 0, 'a count changes nothing');
      const done = await s.client.relabel(true);
      assert.deepStrictEqual({ ...done, applied: false }, dry);
      assert.deepStrictEqual([dry.calls, dry.days], [1, 1]);
      assert.strictEqual((await read(s.dirs[0]))[0].toolCategory, 'user:shell/frob');
      assert.strictEqual((await read(s.dirs[1]))[0].toolCategory, 'shell', 'the other workspace keeps its labels');
      assert.strictEqual((await s.client.relabel(false)).calls, 0);
    } finally {
      await s.stop();
    }
  });

  test('backfill: lists days, a dry run writes nothing, applying rewrites', async () => {
    const metric = ev('m', { agent: 'copilot', raw: { adapter: 'copilot', ref: 'otlp:metric:x' } });
    const s = await setUp([metric, ev('keep')]);
    try {
      const days = await s.client.backfillDays();
      assert.deepStrictEqual(days.map((d) => d.needed), [true]);
      const dry = await s.client.backfill([days[0].day], false);
      assert.strictEqual(dry.applied, false);
      assert.strictEqual((await read(s.dirs[0])).length, 2);
      await s.client.backfill([days[0].day], true);
      assert.deepStrictEqual((await read(s.dirs[0])).map((e) => e.eventId), ['keep']);
      await assert.rejects(s.client.backfill([], true), /days/);
      await assert.rejects(s.client.backfill(['../x'], true), /days/);
    } finally {
      await s.stop();
    }
  });

  test("tokens: a workspace token can't name another workspace, the admin token must name one, a reader can't", async () => {
    const s = await setUp([ev('one')]);
    try {
      const i = info(s.home);
      const post = (token: string, p: string, body: unknown) => coreRequest(i.port, token, 'POST', p, body);
      const token = ((await post(i.token, '/tokens', { workspaces: [s.a] })).body as { token: string }).token;
      const link = (await post(i.token, '/ui-links', {})).body as { code: string };
      const reader = ((await post('', '/ui-session', { code: link.code })).body as { token: string }).token;
      assert.ok(reader);
      for (const p of ['/clear', '/relabel', '/captured-text/remove', '/backfill']) {
        assert.strictEqual((await post(token, p, { workspace: s.b, days: ['2026-01-01'] })).status, 403, p);
        assert.strictEqual((await post(i.token, p, {})).status, 400, p);
        assert.strictEqual((await post(reader, p, { workspace: s.a, days: ['2026-01-01'] })).status, 403, p);
      }
      assert.strictEqual((await post(reader, '/advisor-audit', {})).status, 403);
      assert.strictEqual((await read(s.dirs[0])).length, 1);
      assert.strictEqual((await read(s.dirs[1])).length, 1);
    } finally {
      await s.stop();
    }
  });

  test('the audit log: written by the core, or here when no core runs; both pruned by retention', async () => {
    const s = await setUp([ev('one')]);
    const entry = (ts: string) => AuditLog.entryFor('body', { ts, provider: 'p', baseUrl: 'u', model: 'm', capability: 'explain', outcome: 'ok' }, false);
    const file = path.join(userDataDir(s.home), 'advisor-audit.jsonl');
    try {
      await s.client.audit(entry(at()));
      assert.strictEqual((await coreRequest(info(s.home).port, info(s.home).token, 'POST', '/advisor-audit', { ts: 'x' })).status, 400);
    } finally {
      await s.core.stop();
    }
    await s.client.audit(entry(at(200)));
    s.client.close();
    assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
    const responses = new ResponseLog(s.dirs[0]);
    responses.append({ heuristicId: 'old', severity: 'info', startedAt: at(200) });
    responses.append({ heuristicId: 'new', severity: 'info', startedAt: at() });
    const pruned = new StoreWriter(s.home).runRetention();
    // Appended while retention runs: not lost.
    new ResponseLog(s.dirs[0]).append({ heuristicId: 'during', severity: 'info', startedAt: at() });
    await pruned;
    assert.deepStrictEqual((await responses.readAll()).map((e) => e.heuristicId).sort(), ['during', 'new']);
    assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
    await s.stop();
  });

  test('the CLI: says what would change, and changes it only with --yes', async () => {
    const s = await setUp([ev('p', { kind: 'user_prompt', promptText: 'secret' })]);
    const prev = process.env.SNAGBOAT_HOME;
    process.env.SNAGBOAT_HOME = s.home;
    let out = '';
    let err = '';
    const io = { out: (t: string) => (out += t), err: (t: string) => (err += t), cwd: s.a, now: new Date() };
    const cli = (...args: string[]) => runCli(args, io, 'test');
    try {
      assert.strictEqual(await cli('remove-text'), 1);
      assert.strictEqual(await cli('clear-log'), 1);
      assert.match(err, /add --yes/);
      assert.strictEqual(await cli('clear-log', '--yes', '--all'), 1, 'one workspace only');
      assert.strictEqual((await read(s.dirs[0]))[0].promptText, 'secret');
      assert.strictEqual(await cli('remove-text', '--yes'), 0, err);
      assert.match(out, /removed captured text from 1 day of events/);
      assert.strictEqual(await cli('relabel'), 0, err);
      assert.strictEqual(await cli('backfill', '--json'), 0, err);
      assert.strictEqual(await cli('clear-log', '--yes'), 0, err);
      assert.deepStrictEqual(await read(s.dirs[0]), []);
      assert.strictEqual((await read(s.dirs[1]))[0].promptText, 'secret');
      assert.strictEqual(await cli('backfill', '--day', 'x'), 2);
    } finally {
      if (prev === undefined) delete process.env.SNAGBOAT_HOME;
      else process.env.SNAGBOAT_HOME = prev;
      await s.stop();
    }
  });

  let failures = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (err) {
      failures += 1;
      console.error(`FAIL  ${name}`);
      console.error(err);
    }
  }
  console.log(`\n${tests.length - failures}/${tests.length} passed`);
  if (failures > 0) process.exit(1);
}

main();
