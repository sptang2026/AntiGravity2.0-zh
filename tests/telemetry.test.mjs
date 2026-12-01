import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createQuotaFetcher, formatResetCountdown, normalizeQuotaGroups, resolveDaemonCredentialFromDir } from '../src/daemon/telemetry-quota.mjs';
import { createContextReader, evaluateCompactAdvice, parseGenMetadataRow, parseProtoFields } from '../src/daemon/telemetry-context.mjs';
import { createDesktopTelemetryCollector } from '../src/daemon/telemetry.mjs';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {}
const sqliteOpt = DatabaseSync ? {} : { skip: 'node:sqlite unavailable' };

function lsofListen(port, pid = 101) {
  return `ls ${pid} u 4u IPv4 0x1 0t0 TCP 127.0.0.1:${port} (LISTEN)`;
}

const NOW = Date.UTC(2026, 11, 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECRET = 'fixture-private-csrf-value';
const SUMMARY = 'RetrieveUserQuotaSummary';
const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const GROUPS = [
  { id: 'general', displayName: 'Gemini Models', description: 'Gemini 4 Neon and Gemini 4 Carbon', buckets: [
    { type: 'weekly', remainingFraction: 0, resetTime: new Date(NOW + 131 * HOUR).toISOString() },
    { type: '5h', remainingFraction: 0.876, resetTime: new Date(NOW + 222 * MINUTE).toISOString() },
  ] },
  { id: 'claude-gpt', displayName: 'Claude Models', description: 'Claude Sonnet 4.5 and GPT-OSS', buckets: [
    { type: 'QUOTA_BUCKET_TYPE_FIVE_HOUR', remainingFraction: 1.1 },
    { type: 'weekly', remainingFraction: '0.7' },
  ] },
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-telemetry-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeResponse(data) {
  return { ok: true, json: async () => data };
}

function localProcess(flags = '') {
  return ` 101  1 /fixture/Antigravity.app/Contents/Resources/language_server_macos_arm${flags ? ` ${flags}` : ''}`;
}

test('formats supplied reset countdowns', () => {
  assert.equal(formatResetCountdown(NOW + 131 * HOUR, NOW), '5d 11h');
  assert.equal(formatResetCountdown(NOW + 222 * MINUTE, NOW), '3h 42m');
  assert.equal(formatResetCountdown(NOW + 38 * MINUTE, NOW), '38m');
  assert.equal(formatResetCountdown(NOW + 1, NOW), '1m');
  assert.equal(formatResetCountdown(NOW, NOW), '即将重置');
  assert.equal(formatResetCountdown(NOW - HOUR, NOW), '即将重置');
  assert.equal(formatResetCountdown(null, NOW), '--');
  assert.equal(formatResetCountdown(NaN, NOW), '--');
});

test('normalizes quota windows and gives an exhausted weekly limit precedence', () => {
  const result = normalizeQuotaGroups(GROUPS, { activeModelName: 'gemini-4-carbon', nowMs: NOW });
  assert.deepEqual(result, {
    headlinePct: 0, activePoolId: 'general', pools: [
      { id: 'general', title: 'Gemini', active: true,
        fiveHour: { pct: 88, resetAtMs: NOW + 222 * MINUTE, resetText: '3h 42m' },
        weekly: { pct: 0, resetAtMs: NOW + 131 * HOUR, resetText: '5d 11h' } },
      { id: 'claude-gpt', title: 'Claude & GPT', active: false,
        fiveHour: { pct: 100, resetAtMs: null, resetText: '满额' }, weekly: null },
    ],
  });
  for (const model of ['CLAUDE SONNET 4.5', 'gpt-oss', 'Unknown']) {
    assert.equal(normalizeQuotaGroups(GROUPS, { activeModelName: model }).activePoolId, 'claude-gpt');
  }
  const weeklyOnly = normalizeQuotaGroups([{ displayName: 'Other', buckets: [
    { type: 'weeklyQuota', remainingFraction: 0.39, resetTime: '12' },
    { type: '5h', remainingFraction: NaN },
  ] }]);
  assert.equal(weeklyOnly.headlinePct, 39);
  assert.equal(weeklyOnly.pools[0].weekly.resetText, '--');
  const modelPools = [...GROUPS, { displayName: 'Additional Models', description: 'Gemini 4 Hydrogen', buckets: [
    { duration: { seconds: '18000' }, remainingFraction: 0.8 },
  ] }];
  assert.equal(normalizeQuotaGroups(modelPools, { activeModelName: 'Gemini 4 Hydrogen' }).headlinePct, 80);
});

test('matches daemon credentials by PID and exposes only a safe port', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'broken.json'), `{"csrfToken":"${SECRET}`);
  writeFileSync(join(dir, 'wrong-pid.json'), JSON.stringify({ pid: 202, csrfToken: SECRET, httpPort: 3333 }));
  writeFileSync(join(dir, 'no-token.json'), JSON.stringify({ pid: 101, csrfToken: ' ', httpPort: 4444 }));
  writeFileSync(join(dir, 'invalid-port.json'), JSON.stringify({ pid: '101', csrfToken: SECRET, httpPort: 65536 }));
  assert.deepEqual(resolveDaemonCredentialFromDir(dir, 101), { httpPort: null });
  writeFileSync(join(dir, 'valid.json'), JSON.stringify({ pid: '101', csrfToken: SECRET, httpPort: 5111 }));
  assert.deepEqual(resolveDaemonCredentialFromDir(dir, 101), { httpPort: 5111 });
  assert.equal(resolveDaemonCredentialFromDir(dir, 303), null);
  assert.equal(resolveDaemonCredentialFromDir(join(dir, 'missing'), 101), null);
});

test('uses a matched daemon HTTP port with a command-line token when the port flag is absent and rejects unowned ports', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: 'fixture-daemon-token', httpPort: 5111 }));
  const requests = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir,
    run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET}`) : lsofListen(5111),
    fetch: async (url, init) => {
      requests.push([url, init.headers['x-codeium-csrf-token']]);
      return fakeResponse({ groups: GROUPS });
    },
  });
  assert.equal((await fetchQuota()).status, 'ready');
  assert.deepEqual(requests, [[`http://127.0.0.1:5111${SERVICE}${SUMMARY}`, SECRET]]);

  // 端口不属于当前 language_server PID 时，绝不发送 CSRF 令牌
  const leaked = [];
  const rejectUnowned = createQuotaFetcher({
    daemonDir: dir,
    run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5111`) : lsofListen(5999),
    fetch: async (url) => {
      leaked.push(url);
      return fakeResponse({ groups: GROUPS });
    },
  });
  assert.equal((await rejectUnowned()).status, 'unavailable');
  assert.deepEqual(leaked, []);
});

test('deduplicates refreshes, selects the pool per caller and keeps a redacted stale snapshot', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: 'fixture-wrong-token', httpPort: 6000 }));
  let clock = NOW;
  let requests = 0;
  let disconnect = false;
  let releaseRequest;
  const responseDelay = new Promise(resolve => { releaseRequest = resolve; });
  const calls = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir, now: () => clock,
    run: async (file, args) => {
      calls.push({ file, args });
      if (file === '/usr/sbin/lsof') return lsofListen(5123);
      return [
        'PID PPID COMMAND',
        `102 1 /fixture/language_server --workspace_id=ssh-remote --csrf_token=${SECRET} --http_port=6001`,
        `103 1 /fixture/.antigravity-hub-server/language_server --csrf_token=${SECRET} --http_port=6002`,
        `104 1 /fixture/Antigravity IDE.app/language_server --csrf_token=${SECRET} --http_port=6003`,
        `105 1 node helper_language_server --csrf_token=${SECRET} --http_port=6004`,
        localProcess(`--csrf_token='${SECRET}' --http_port 5123`),
      ].join('\n');
    },
    fetch: async (url, init) => {
      requests++;
      // 在回调之外校验，以免隔离请求异常的逻辑吞掉测试断言。
      calls.push({ url, init });
      if (disconnect) throw new Error(`transport accidentally echoed ${SECRET}`);
      await responseDelay;
      return fakeResponse({ response: { groups: [...GROUPS, {
        id: SECRET, displayName: `Echo ${SECRET}`, description: SECRET, csrfToken: SECRET,
        buckets: [{ type: '5h', remainingFraction: 0.5, extra: SECRET }],
      }] }, csrfToken: SECRET });
    },
  });
  const first = fetchQuota({ activeModelName: 'Gemini 4 Neon' });
  const second = fetchQuota({ activeModelName: 'Claude Sonnet' });
  releaseRequest();
  const [gemini, claude] = await Promise.all([first, second]);
  assert.equal(requests, 1);
  assert.deepEqual(calls[0], { file: '/bin/ps', args: ['-eo', 'pid,ppid,command'] });
  const { url, init } = calls.find(c => typeof c.url === 'string');
  assert.equal(url, `http://127.0.0.1:5123${SERVICE}${SUMMARY}`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.body, '{}');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json', 'x-codeium-csrf-token': SECRET });
  assert.equal(gemini.activePoolId, 'general');
  assert.equal(claude.activePoolId, 'claude-gpt');
  assert.equal(gemini.status, 'ready');
  assert.equal(gemini.stale, false);
  assert.equal(gemini.updatedAtMs, NOW);
  assert.ok(!JSON.stringify(gemini).includes(SECRET));

  disconnect = true;
  clock += 4999;
  assert.equal((await fetchQuota()).stale, false);
  assert.equal(requests, 1);
  clock += 1;
  const stale = await fetchQuota({ activeModelName: 'Gemini 4 Neon' });
  assert.equal(requests, 2);
  assert.equal(stale.status, 'ready');
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAtMs, NOW);
  assert.equal(stale.pools[0].fiveHour.resetText, '3h 41m');
  assert.ok(!JSON.stringify(stale).includes(SECRET));
});

test('probes only IPv4 loopback listeners and detects pay-as-you-go on an empty summary', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: SECRET }));
  const commands = [];
  const requests = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir, now: () => NOW,
    run: async (file, args) => {
      commands.push([file, args]);
      if (file === '/bin/ps') return localProcess();
      return [
        'ls 101 u 1u IPv4 0x1 0t0 TCP 192.0.2.4:5000 (LISTEN)',
        'ls 101 u 2u IPv4 0x1 0t0 TCP *:5001 (LISTEN)',
        'ls 101 u 3u IPv6 0x1 0t0 TCP [::1]:5002 (LISTEN)',
        'ls 101 u 4u IPv4 0x1 0t0 TCP 127.0.0.1:5003 (LISTEN)',
        'ls 101 u 5u IPv4 0x1 0t0 TCP 127.0.0.1:5004 (LISTEN)',
      ].join('\n');
    },
    fetch: async (url, init) => {
      requests.push([url, init.headers['x-codeium-csrf-token']]);
      if (url.includes(':5003/')) return { ok: false, status: 302 };
      if (url.endsWith(SUMMARY)) return fakeResponse({ groups: [] });
      return fakeResponse({ userStatus: { userTier: { id: 'agy-business-paygo-tier' }, session: SECRET } });
    },
  });
  assert.deepEqual(await fetchQuota(), {
    status: 'paygo', stale: false, updatedAtMs: NOW, headlinePct: null, activePoolId: null, pools: [],
  });
  assert.deepEqual(commands[1], ['/usr/sbin/lsof', ['-nP', '-a', '-p', '101', '-iTCP', '-sTCP:LISTEN']]);
  assert.deepEqual(requests, [
    [`http://127.0.0.1:5003${SERVICE}${SUMMARY}`, SECRET],
    [`http://127.0.0.1:5004${SERVICE}${SUMMARY}`, SECRET],
    [`http://127.0.0.1:5004${SERVICE}GetUserStatus`, SECRET],
  ]);
});

test('contains command and decoding errors when no successful quota snapshot exists', async () => {
  const failures = [
    { run: async () => { throw new Error(SECRET); } },
    { run: async () => localProcess(`--csrf_token=${SECRET} --http_port=5000`),
      fetch: async () => ({ ok: true, json: async () => { throw new SyntaxError(SECRET); } }) },
  ];
  for (const options of failures) {
    assert.deepEqual(await createQuotaFetcher(options)(), {
      status: 'unavailable', stale: false, updatedAtMs: null, headlinePct: null, activePoolId: null, pools: [],
    });
  }
});

function varint(number) {
  const bytes = [];
  let value = BigInt(number);
  do {
    const byte = Number(value & 0x7fn);
    value >>= 7n;
    bytes.push(byte | (value > 0n ? 0x80 : 0));
  } while (value > 0n);
  return Buffer.from(bytes);
}

const concat = (...fields) => Buffer.concat(fields);
const int = (field, value) => concat(varint(field * 8), varint(value));
const bytes = (field, value) => concat(varint(field * 8 + 2), varint(value.length), value);

function generation({ uncached = 300, cached = 450, limit = 1000, name = 'Gemini 4 Neon', explicitOutput = 25 } = {}) {
  const usage = concat(int(2, uncached), int(3, 35), int(5, cached), int(9, 10),
    explicitOutput === null ? Buffer.alloc(0) : int(10, explicitOutput));
  const model = concat(bytes(4, usage), bytes(9, bytes(10, int(4, limit))), bytes(21, Buffer.from(name)));
  return concat(bytes(1, model), bytes(2, concat(varint(8), varint(10))), int(2, 12));
}

function timestamp(timeMs) {
  return concat(int(1, Math.floor(timeMs / 1000)), int(2, (timeMs % 1000) * 1_000_000));
}

function createConversation(dbPath, { wal = false, steps = true } = {}) {
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  if (steps) db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
  return db;
}

test('decodes supported protobuf wires, safely stops at a truncated field and reads both step encodings', () => {
  const fixed32 = Buffer.from([0x15, 1, 2, 3, 4]);
  const fixed64 = Buffer.from([0x19, 1, 2, 3, 4, 5, 6, 7, 8]);
  const fields = parseProtoFields(concat(int(1, 12345), fixed32, fixed64, bytes(4, Buffer.from('ok')),
    Buffer.from([0x2a, 0x06, 0x01])));
  assert.deepEqual(fields.get(1), [{ wireType: 0, value: 12345 }]);
  assert.deepEqual(fields.get(2), [{ wireType: 5, value: 0x04030201 }]);
  assert.deepEqual(fields.get(3), [{ wireType: 1, value: 0x0807060504030201n }]);
  assert.deepEqual(fields.get(4), [{ wireType: 2, value: Buffer.from('ok') }]);
  assert.equal(fields.has(5), false);
  assert.equal(parseProtoFields(Buffer.from([8, ...Array(9).fill(0x80), 0x02])).size, 0);
  const parsed = parseGenMetadataRow({ data: generation({ explicitOutput: null }) });
  assert.deepEqual(parsed, {
    contextTokens: 750, uncachedIn: 300, cachedIn: 450, totalOut: 35, thinking: 10, output: 25,
    stepIndices: [8, 10, 12], maxContextTokens: 1000, modelDisplayName: 'Gemini 4 Neon',
  });
  assert.equal(parseGenMetadataRow({ data: generation({ explicitOutput: 0 }) }).output, 0);
  assert.equal(parseGenMetadataRow({ data: Buffer.from([0x0a, 0x10]) }), null);
});

test('reads the latest persisted generation without creating sidecars for a closed WAL database', sqliteOpt, t => {
  const dir = join(tempDir(t), 'space % ? #');
  mkdirSync(dir);
  const path = join(dir, 'conversation_1.db');
  const db = createConversation(path, { wal: true });
  try {
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    insert.run(1, generation({ uncached: 100, cached: 0 }));
    insert.run(2, generation());
    insert.run(3, generation({ uncached: 0, cached: 0 }));
    db.prepare('INSERT INTO steps VALUES (12, 1, 3, ?)').run(concat(bytes(1, timestamp(NOW)), bytes(7, timestamp(NOW + 321))));
  } finally {
    db.close();
  }
  const original = readFileSync(path);
  const readContext = createContextReader({ conversationsDir: dir });
  assert.deepEqual(readContext({ conversationId: 'conversation_1' }), {
    status: 'ready', usedTokens: 750, maxTokens: 1000, usagePct: 75, modelName: 'Gemini 4 Neon',
    tokens: { uncachedIn: 300, cachedIn: 450, output: 25, thinking: 10 }, cacheHitRatePct: 60,
    lastActivityMs: NOW + 321, justCompacted: false, isGenerating: false,
    compactAdvice: { level: 'warn', shouldNotify: true },
  });
  assert.deepEqual(readdirSync(dir), ['conversation_1.db']);
  assert.deepEqual(readFileSync(path), original);
});

test('sees WAL updates, suppresses warnings while generating and until post-checkpoint usage arrives', sqliteOpt, t => {
  const dir = tempDir(t);
  const db = createConversation(join(dir, 'live.db'), { wal: true });
  try {
    const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    insertGen.run(1, generation({ uncached: 450 }));
    insertStep.run(12, 1, 2, bytes(1, timestamp(NOW)));
    insertStep.run(13, 1, 0, bytes(1, timestamp(NOW + 500)));
    const readContext = createContextReader({ conversationsDir: dir });
    const read = () => readContext({ conversationId: 'live' });
    const generating = read();
    assert.equal(generating.isGenerating, true);
    assert.equal(generating.lastActivityMs, NOW + 500);
    assert.deepEqual(generating.compactAdvice, { level: 'critical', shouldNotify: false });
    db.exec('UPDATE steps SET status = 3 WHERE idx = 12');
    assert.deepEqual(read().compactAdvice, { level: 'critical', shouldNotify: true });

    insertStep.run(14, 23, 3, bytes(1, timestamp(NOW + 1000)));
    const after = read();
    assert.equal(after.isGenerating, false);
    assert.equal(after.justCompacted, true);
    assert.deepEqual(after.compactAdvice, { level: 'none', shouldNotify: false });

    insertGen.run(2, concat(generation({ uncached: 320, cached: 450 }), int(2, 15)));
    const afterNextGeneration = read();
    assert.equal(afterNextGeneration.justCompacted, false);
    assert.deepEqual(afterNextGeneration.compactAdvice, { level: 'warn', shouldNotify: true });
  } finally {
    db.close();
  }
});

test('keeps incomplete context safe and applies model limits on every poll', sqliteOpt, t => {
  const dir = tempDir(t);
  const path = join(dir, 'old.db');
  const db = createConversation(path, { steps: false });
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation({ name: '', limit: 0 }));
  } finally {
    db.close();
  }
  writeFileSync(join(dir, 'corrupt.db'), 'not a SQLite database');
  symlinkSync(path, join(dir, 'link.db'));
  const read = createContextReader({ conversationsDir: dir });
  for (const conversationId of ['../secret', 'bad\n', 'a'.repeat(129), 'missing', '', undefined]) {
    assert.equal(read({ conversationId }).status, 'empty');
  }
  for (const conversationId of ['corrupt', 'link']) assert.equal(read({ conversationId }).status, 'unavailable');
  const unknown = read({ conversationId: 'old', activeModelName: 'Orchestrator' });
  assert.equal(unknown.status, 'ready');
  assert.equal(unknown.maxTokens, null);
  assert.equal(unknown.usagePct, null);
  assert.equal(unknown.lastActivityMs, null);
  assert.equal(read({ conversationId: 'old', activeModelName: 'Gemini 4 Argon' }).maxTokens, 1_000_000);
  assert.equal(read({ conversationId: 'old', activeModelName: 'Claude Opus' }).maxTokens, 200_000);
  assert.equal(read({ conversationId: 'old', activeModelName: 'GPT-OSS' }).maxTokens, 200_000);
});

test('evaluates compression thresholds and caller overrides', () => {
  const none = { level: 'none', shouldNotify: false };
  for (const usagePct of [null, 0, 74.99, NaN]) assert.deepEqual(evaluateCompactAdvice({ usagePct }), none);
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 75 }), { level: 'warn', shouldNotify: true });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 90 }), { level: 'critical', shouldNotify: true });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 75, isGenerating: true }), { level: 'warn', shouldNotify: false });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 90, isGenerating: true }), { level: 'critical', shouldNotify: false });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 99, justCompacted: true }), none);
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 71, warnPct: 60, criticalPct: 70 }), { level: 'critical', shouldNotify: true });
});

test('collects the JSON contract and independently isolates a broken SQLite or quota source', sqliteOpt, async t => {
  const dir = tempDir(t);
  const db = createConversation(join(dir, 'thread.db'));
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation());
    db.prepare('INSERT INTO steps VALUES (12, 1, 1, NULL)').run();
  } finally {
    db.close();
  }
  writeFileSync(join(dir, 'corrupt.db'), 'broken');
  let quotaFailure = false;
  const { collect } = createDesktopTelemetryCollector({
    context: { conversationsDir: dir },
    quota: { ttlMs: 0, now: () => NOW, run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123),
      fetch: async () => fakeResponse({ groups: GROUPS, csrfToken: SECRET }) },
  });
  const snapshot = await collect({ conversationId: 'thread', activeModelName: 'Gemini 4 Neon' });
  assert.deepEqual(snapshot, {
    version: 1, updatedAtMs: snapshot.updatedAtMs, conversationId: 'thread', isGenerating: true,
    context: {
      status: 'ready', usedTokens: 750, maxTokens: 1000, usagePct: 75, modelName: 'Gemini 4 Neon',
      tokens: { uncachedIn: 300, cachedIn: 450, output: 25, thinking: 10 }, cacheHitRatePct: 60,
      lastActivityMs: null, justCompacted: false, compactAdvice: { level: 'warn', shouldNotify: false },
    },
    quota: { status: 'ready', stale: false, updatedAtMs: NOW,
      ...normalizeQuotaGroups(GROUPS, { activeModelName: 'Gemini 4 Neon', nowMs: NOW }) },
  });
  assert.ok(Number.isSafeInteger(snapshot.updatedAtMs));
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes('csrfToken'));
  assert.deepEqual(JSON.parse(serialized), snapshot);

  const contextFault = await collect({ conversationId: 'corrupt' });
  assert.equal(contextFault.context.status, 'unavailable');
  assert.equal(contextFault.quota.status, 'ready');
  const { collect: collectWithBadQuota } = createDesktopTelemetryCollector({
    context: { conversationsDir: dir }, quota: { now: () => { if (quotaFailure) throw new Error(SECRET); return NOW; },
      run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123), fetch: async () => {
        quotaFailure = true;
        throw new Error(SECRET);
      } },
  });
  const quotaFault = await collectWithBadQuota({ conversationId: 'thread' });
  assert.equal(quotaFault.quota.status, 'unavailable');
  assert.equal(quotaFault.context.status, 'ready');
  assert.ok(!JSON.stringify(quotaFault).includes(SECRET));
  const invalid = await collect({ conversationId: '../secret' });
  assert.equal(invalid.conversationId, null);
  assert.equal(invalid.context.status, 'empty');
});

test('SQLite 不可用时优雅降级且不支持 immutable URI 时自动回退到普通只读路径', sqliteOpt, (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'compat.db');
  const db = createConversation(dbPath, { wal: false });
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, generation({ uncached: 400, cached: 600, maxContext: 2000 }));
  } finally {
    db.close();
  }

  // 1. 模拟 Node 22.0–22.12 无 node:sqlite：优雅返回 unavailable，不崩溃
  const noSqlite = createContextReader({ conversationsDir: dir, DatabaseSyncCtor: null });
  assert.equal(noSqlite({ conversationId: 'compat' }).status, 'unavailable');

  // 2. 模拟 Node 22.13–22.14 拒绝 file:...?immutable=1 URI：自动回退普通只读路径成功读取
  const attemptedLocations = [];
  class FallbackDb {
    constructor(location, opts) {
      attemptedLocations.push(String(location));
      if (String(location).startsWith('file:')) {
        throw new Error('ERR_SQLITE_ERROR: unable to open database file');
      }
      return new DatabaseSync(location, opts);
    }
  }
  const uriFallback = createContextReader({ conversationsDir: dir, DatabaseSyncCtor: FallbackDb });
  const res = uriFallback({ conversationId: 'compat' });
  assert.equal(res.status, 'ready');
  assert.equal(res.usedTokens, 1000);
  assert.equal(attemptedLocations.length, 2);
  assert.ok(attemptedLocations[0].startsWith('file:') && attemptedLocations[0].includes('?immutable=1'));
  assert.equal(attemptedLocations[1], dbPath);
});
