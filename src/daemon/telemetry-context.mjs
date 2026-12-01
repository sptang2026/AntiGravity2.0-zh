import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
let cachedDatabaseSync;
function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require('node:sqlite')?.DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function isValidConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value);
}

function readVarint(buf, offset) {
  let value = 0n;
  for (let byteIndex = 0; byteIndex < 10 && offset < buf.length; byteIndex++) {
    const byte = buf[offset++];
    if (byteIndex === 9 && byte > 1) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * byteIndex);
    if (byte < 0x80) return { value: value <= MAX_SAFE ? Number(value) : value, next: offset };
  }
  return null;
}

// 同一字段可重复出现。损坏字段不影响之前已经完整解出的字段。
export function parseProtoFields(buf) {
  const fields = new Map();
  if (!(buf instanceof Uint8Array)) return fields;
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    if (!tag || !Number.isInteger(tag.value) || tag.value < 8 || tag.value > 0xffffffff) break;
    offset = tag.next;
    const field = tag.value >>> 3;
    const wireType = tag.value & 7;
    let value;
    if (wireType === 0) {
      const item = readVarint(buf, offset);
      if (!item) break;
      ({ value, next: offset } = item);
    } else if (wireType === 2) {
      const length = readVarint(buf, offset);
      if (!length || !Number.isSafeInteger(length.value) || length.value > buf.length - length.next) break;
      offset = length.next + length.value;
      value = buf.subarray(length.next, offset);
    } else if (wireType === 1 || wireType === 5) {
      const size = wireType === 1 ? 8 : 4;
      if (buf.length - offset < size) break;
      const view = new DataView(buf.buffer, buf.byteOffset + offset, size);
      value = wireType === 1 ? view.getBigUint64(0, true) : view.getUint32(0, true);
      offset += size;
    } else {
      break;
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push({ wireType, value });
  }
  return fields;
}

function valueAt(fields, field, type) {
  return fields.get(field)?.findLast(item => item.wireType === type)?.value;
}

function modelLabel(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : '';
}

function readModelLabel(bytes) {
  try {
    return bytes?.length <= 640 ? modelLabel(UTF8.decode(bytes)) : '';
  } catch {
    return '';
  }
}

function readStepIndices(fields) {
  const indices = [];
  for (const { wireType, value } of fields.get(2) ?? []) {
    if (wireType === 0 && Number.isSafeInteger(value)) indices.push(value);
    if (wireType !== 2) continue;
    let offset = 0;
    while (offset < value.length) {
      const item = readVarint(value, offset);
      if (!item) break;
      offset = item.next;
      if (Number.isSafeInteger(item.value)) indices.push(item.value);
    }
  }
  return indices;
}

export function parseGenMetadataRow(row) {
  const fields = parseProtoFields(row instanceof Uint8Array ? row : row?.data);
  const model = parseProtoFields(valueAt(fields, 1, 2));
  const usage = parseProtoFields(valueAt(model, 4, 2));
  const count = field => {
    const value = valueAt(usage, field, 0);
    return Number.isSafeInteger(value) ? value : null;
  };
  const uncachedIn = count(2) ?? 0;
  const cachedIn = count(5) ?? 0;
  const contextTokens = uncachedIn + cachedIn;
  if (contextTokens <= 0 || !Number.isSafeInteger(contextTokens)) return null;
  const totalOut = count(3) ?? 0;
  const thinking = count(9) ?? 0;
  const output = count(10) ?? Math.max(0, totalOut - thinking);
  const modelConfig = parseProtoFields(valueAt(model, 9, 2));
  const maxContextTokens = valueAt(parseProtoFields(valueAt(modelConfig, 10, 2)), 4, 0);
  const stepIndices = readStepIndices(fields);
  return {
    contextTokens, uncachedIn, cachedIn, totalOut, thinking, output, stepIndices,
    maxContextTokens: Number.isSafeInteger(maxContextTokens) ? maxContextTokens : 0,
    modelDisplayName: readModelLabel(valueAt(model, 21, 2)),
  };
}

export function evaluateCompactAdvice({ usagePct, isGenerating, justCompacted, warnPct = 75, criticalPct = 90 }) {
  if (!Number.isFinite(usagePct) || justCompacted) return { level: 'none', shouldNotify: false };
  if (usagePct >= criticalPct) return { level: 'critical', shouldNotify: !isGenerating };
  if (usagePct >= warnPct) return { level: 'warn', shouldNotify: !isGenerating };
  return { level: 'none', shouldNotify: false };
}

function fallbackLimit(modelName) {
  if (/\bgemini\b/i.test(modelName)) return 1_000_000;
  if (/\b(?:claude|gpt)\b/i.test(modelName)) return 200_000;
  return null;
}

function noContext(status, steps = {}) {
  return {
    status, usedTokens: null, maxTokens: null, usagePct: null, modelName: '', tokens: null,
    cacheHitRatePct: null, lastActivityMs: steps.lastActivityMs ?? null, justCompacted: false,
    compactAdvice: { level: 'none', shouldNotify: false }, isGenerating: steps.isGenerating ?? false,
  };
}

function stepActivity(metadata) {
  const fields = parseProtoFields(metadata);
  let latest = null;
  // 桌面库将步骤时间存为 google.protobuf.Timestamp，单位为秒和纳秒。
  for (const field of [1, 6, 7, 8, 32]) {
    const timestamp = parseProtoFields(valueAt(fields, field, 2));
    const seconds = valueAt(timestamp, 1, 0);
    const nanos = valueAt(timestamp, 2, 0) ?? 0;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 253_402_300_799
        || !Number.isInteger(nanos) || nanos > 999_999_999) continue;
    latest = Math.max(latest ?? 0, seconds * 1000 + Math.floor(nanos / 1_000_000));
  }
  return latest;
}

function readSteps(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(steps)').all().map(column => column.name));
  if (!columns.has('idx') || !columns.has('status')) return {};
  const { status } = db.prepare('SELECT status FROM steps WHERE status != 0 ORDER BY idx DESC LIMIT 1').get() ?? {};
  const latest = columns.has('metadata')
    ? db.prepare('SELECT metadata FROM steps WHERE length(metadata) > 0 ORDER BY idx DESC LIMIT 1').get() : null;
  const checkpoint = columns.has('step_type')
    ? db.prepare('SELECT MAX(idx) AS maxIdx FROM steps WHERE step_type = 23').get() : null;
  return {
    isGenerating: status === 1 || status === 2,
    lastActivityMs: stepActivity(latest?.metadata),
    lastCheckpointIdx: checkpoint?.maxIdx ?? null,
  };
}

function fileStat(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Invalid SQLite file');
  return stat;
}

function statKey(stat) {
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

function databaseState(dbPath) {
  const db = fileStat(dbPath);
  if (!db) return null;
  const wal = fileStat(`${dbPath}-wal`);
  const shm = fileStat(`${dbPath}-shm`);
  const journal = fileStat(`${dbPath}-journal`);
  return {
    key: `${statKey(db)}/${statKey(wal)}/${statKey(shm)}/${statKey(journal)}`,
    walPresent: Boolean(wal?.size),
    shmPresent: Boolean(shm?.size),
    journalPresent: Boolean(journal?.size),
  };
}

function openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent) {
  if (walPresent) {
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
  const uri = `file:${dbPath.split('/').map(encodeURIComponent).join('/')}?immutable=1`;
  try {
    return new DatabaseSyncCtor(uri, { readOnly: true });
  } catch {
    // Node.js 22.13–22.14 尚未开启 SQLITE_OPEN_URI，降级为普通只读路径打开。
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
}

function readDatabase(dbPath, state, DatabaseSyncCtor = getDatabaseSync()) {
  if (!DatabaseSyncCtor) return null;
  // SQLite 可能为关闭的 WAL 库创建旁文件。无 WAL 内容时优先用 immutable 避免副作用。
  if (state.journalPresent || (state.walPresent && !state.shmPresent)) return null;
  const db = openReadOnlyDatabase(DatabaseSyncCtor, dbPath, state.walPresent);
  try {
    db.exec('BEGIN');
    let generation = null;
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').iterate()) {
      generation = parseGenMetadataRow(row) ?? generation;
    }
    return { generation, steps: readSteps(db) };
  } finally {
    db.close();
  }
}

export function createContextReader({
  conversationsDir = resolve(homedir(), '.gemini', 'antigravity', 'conversations'),
  DatabaseSyncCtor,
} = {}) {
  let cached = null;
  return function readContext(input) {
    const { conversationId, activeModelName } = input ?? {};
    if (!isValidConversationId(conversationId)) return noContext('empty');
    try {
      const dbPath = resolve(conversationsDir, `${conversationId}.db`);
      const state = databaseState(dbPath);
      if (!state) return noContext('empty');
      if (cached?.dbPath !== dbPath || cached.key !== state.key) {
        const parsed = readDatabase(dbPath, state, DatabaseSyncCtor === undefined ? getDatabaseSync() : DatabaseSyncCtor);
        if (!parsed || (!state.walPresent && databaseState(dbPath)?.key !== state.key)) return noContext('unavailable');
        cached = { dbPath, key: state.key, ...parsed };
      }
      const { generation, steps } = cached;
      if (!generation) return noContext('empty', steps);

      const { contextTokens: usedTokens, uncachedIn, cachedIn, output, thinking } = generation;
      const modelName = generation.modelDisplayName || modelLabel(activeModelName);
      const maxTokens = generation.maxContextTokens || fallbackLimit(modelName);
      const usagePct = maxTokens === null ? null : usedTokens * 100 / maxTokens;
      const lastGenMaxStepIdx = generation.stepIndices.reduce((max, index) => Math.max(max, index), -1);
      const justCompacted = lastGenMaxStepIdx >= 0 && steps.lastCheckpointIdx > lastGenMaxStepIdx;
      const isGenerating = steps.isGenerating ?? false;
      return {
        status: 'ready', usedTokens, maxTokens, usagePct, modelName,
        tokens: { uncachedIn, cachedIn, output, thinking }, cacheHitRatePct: cachedIn * 100 / usedTokens,
        lastActivityMs: steps.lastActivityMs ?? null, justCompacted, isGenerating,
        compactAdvice: evaluateCompactAdvice({ usagePct, isGenerating, justCompacted }),
      };
    } catch {
      return noContext('unavailable');
    }
  };
}
