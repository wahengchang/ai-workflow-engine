import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { AweError } from './errors.js';
import { canonical, digestOf } from './digest.js';

// The result cache lives under .awe/cache/<session>/session.json. Every `awe run` records its
// results here; a later run reuses them only when their fingerprint is still valid.
export const SESSION_SCHEMA = 1;
const HISTORY_LIMIT = 20;

export async function atomicWrite(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

// A per-workspace random key: digests of argv/inputs cannot be brute-forced from session.json alone.
export async function workspaceSalt(root) {
  const base = path.join(root, '.awe', 'cache');
  await mkdir(base, { recursive: true });
  const file = path.join(base, '.salt');
  try {
    await writeFile(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return (await readFile(file, 'utf8')).trim();
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

async function readLock(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return null; }
}

async function acquireLock(dir, sessionId) {
  const file = path.join(dir, 'lock');
  const token = randomUUID();
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: new Date().toISOString() });
  for (let tries = 0; tries < 3; tries++) {
    try {
      const handle = await open(file, 'wx', 0o600);
      try { await handle.writeFile(body); } finally { await handle.close(); }
      return {
        async release() {
          const current = await readLock(file);
          if (current?.token === token) await unlink(file).catch(() => {});
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = await readLock(file);
      let stale = false;
      if (holder) stale = holder.host === os.hostname() && !pidAlive(holder.pid);
      else {
        // Unreadable lock: probably being written right now; only a long-abandoned one is stale.
        const info = await stat(file).catch(() => null);
        stale = !info || Date.now() - info.mtimeMs > 30000;
      }
      if (!stale) {
        throw new AweError('CACHE_BUSY', `Another awe run is using this workflow's cache${holder ? ` (pid ${holder.pid})` : ''}. Wait for it to finish and run again.`);
      }
      // Break the stale lock by renaming it away; if we grabbed a live one by mistake, put it back.
      const aside = `${file}.stale-${randomUUID()}`;
      try { await rename(file, aside); } catch { continue; }
      const moved = await readLock(aside);
      if (holder && moved?.token !== holder.token) {
        await rename(aside, file).catch(() => {});
        throw new AweError('CACHE_BUSY', `Another awe run is using this workflow's cache. Wait for it to finish and run again.`);
      }
      await unlink(aside).catch(() => {});
    }
  }
  throw new AweError('CACHE_BUSY', `Could not lock the cache (${sessionId}); try again.`);
}

async function readSession(file) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return data && typeof data === 'object' && data.schema === SESSION_SCHEMA && data.records && typeof data.records === 'object' ? data : null;
  } catch {
    return null;
  }
}

const blankRecord = (address, stepId) => ({ address, stepId, latest: null, pending: null, unknown: null, lastFailure: null, history: [] });

export class CacheSession {
  constructor(dir, data, lock, created) {
    this.dir = dir;
    this.data = data;
    this.lock = lock;
    this.created = created;
    this.pending = Promise.resolve();
  }
  get id() { return this.data.id; }
  record(address) { return this.data.records[address]; }
  records() { return Object.values(this.data.records); }
  ensure(address, stepId) { return (this.data.records[address] ??= blankRecord(address, stepId)); }
  // Same snapshot-then-queue pattern as RunStore.save: parallel branches never write stale snapshots.
  async save() {
    const text = JSON.stringify(this.data, null, 2) + '\n';
    this.pending = this.pending.then(() => atomicWrite(path.join(this.dir, 'session.json'), text));
    await this.pending;
  }
  #history(record, entry) {
    record.history = [...record.history, { ...entry, at: new Date().toISOString() }].slice(-HISTORY_LIMIT);
  }
  // Intent is durable before the executor starts. It also retires the previous success: if this
  // attempt fails or crashes, the old result must never be silently used again.
  // `twin` is the same step's other record (saved or draft): the caller has checked that its unknown outcome, if any,
  // was acknowledged, and one acknowledgement covers both.
  async begin(address, stepId, intent, twin) {
    const record = this.ensure(address, stepId);
    if (this.data.records[twin]) this.data.records[twin].unknown = null;
    if (record.latest) this.#history(record, { status: 'SUPERSEDED', resultId: record.latest.resultId, runId: record.latest.runId, attempt: record.latest.attempt });
    record.latest = null;
    record.unknown = null;
    record.pending = intent;
    await this.save();
  }
  // Takes over a result recorded under another address whose fingerprint is identical (a draft that was then saved).
  async adopt(address, stepId, latest) {
    const record = this.ensure(address, stepId);
    if (record.latest) this.#history(record, { status: 'SUPERSEDED', resultId: record.latest.resultId, runId: record.latest.runId, attempt: record.latest.attempt });
    record.latest = structuredClone(latest);
    record.lastFailure = null;
    this.#history(record, { status: 'ADOPTED', resultId: latest.resultId, runId: latest.runId, attempt: latest.attempt });
    await this.save();
  }
  async commit(address, latest) {
    const record = this.data.records[address];
    record.latest = latest;
    record.pending = null;
    record.unknown = null;
    record.lastFailure = null;
    this.#history(record, { status: 'COMPLETED', resultId: latest.resultId, runId: latest.runId, attempt: latest.attempt });
    await this.save();
  }
  async fail(address, failure) {
    const record = this.data.records[address];
    record.pending = null;
    record.lastFailure = { runId: failure.runId, attempt: failure.attempt, code: failure.code, message: failure.message, at: new Date().toISOString() };
    if (failure.unknown) record.unknown = { runId: failure.runId, attempt: failure.attempt, reason: failure.code, at: new Date().toISOString() };
    this.#history(record, { status: failure.code === 'RUN_INTERRUPTED' ? 'INTERRUPTED' : 'FAILED', runId: failure.runId, attempt: failure.attempt, code: failure.code });
    await this.save();
  }
  async invalidate(address, reason) {
    const record = this.data.records[address];
    if (!record?.latest) return;
    this.#history(record, { status: 'INVALIDATED', resultId: record.latest.resultId, runId: record.latest.runId, attempt: record.latest.attempt, reason });
    record.latest = null;
    await this.save();
  }
  // A leftover intent means a previous process died between "about to run" and "recorded".
  // We hold the session lock, so nothing is running: the outcome is unknown, not "in progress".
  async reconcile(root) {
    const orphans = this.records().filter(record => record.pending);
    for (const record of orphans) {
      const { runId, attempt } = record.pending;
      record.lastFailure = { runId, attempt, code: 'ORPHANED_INTENT', message: 'The process stopped before this attempt was recorded', at: new Date().toISOString() };
      record.unknown = { runId, attempt, reason: 'ORPHANED_INTENT', at: new Date().toISOString() };
      this.#history(record, { status: 'ORPHANED', runId, attempt });
      record.pending = null;
      await markRunAbandoned(root, runId, record.stepId);
    }
    if (orphans.length) await this.save();
    return orphans.map(record => record.address);
  }
  unknownAddresses() { return this.records().filter(record => record.unknown).map(record => record.address); }
  async finish(runId) {
    this.data.lastUsedAt = new Date().toISOString();
    this.data.lastRunId = runId;
    await this.save();
  }
  async release() {
    await this.pending.catch(() => {});
    await this.lock.release();
  }
}

async function markRunAbandoned(root, runId, stepId) {
  if (!/^[\w-]+$/.test(runId)) return;
  const file = path.join(root, '.awe', 'runs', runId, 'state.json');
  try {
    const state = JSON.parse(await readFile(file, 'utf8'));
    if (state.status !== 'RUNNING') return;
    const error = { code: 'RUN_ABANDONED', message: 'The process stopped before this run finished' };
    state.status = 'FAILED';
    state.error = error;
    state.finishedAt = new Date().toISOString();
    for (const step of Object.values(state.steps ?? {})) {
      if (step.status === 'RUNNING') step.status = 'FAILED', step.error = error;
    }
    for (const invocation of state.invocations ?? []) {
      if (invocation.status === 'RUNNING') invocation.status = 'FAILED', invocation.error = error;
    }
    await atomicWrite(file, JSON.stringify(state, null, 2) + '\n');
  } catch { /* best effort: the session record already carries the facts */ }
}

// One session per workflow root + input, in a directory named after the digest of that identity, so
// opening it is a single lookup however many inputs have been tried. A file that is missing, unreadable
// or does not match is replaced: it is only a cache.
export async function openSession(root, compat) {
  const base = path.join(root, '.awe', 'cache');
  const id = `cache-${digestOf(compat).slice(0, 32)}`;
  const dir = path.join(base, id);
  await mkdir(dir, { recursive: true });
  const lock = await acquireLock(dir, id);
  // State may have changed since we last looked: always continue from disk, under the lock.
  const data = await readSession(path.join(dir, 'session.json'));
  if (data?.id === id && canonical(data.compat) === canonical(compat)) return new CacheSession(dir, data, lock, false);
  const now = new Date().toISOString();
  const session = new CacheSession(dir, { schema: SESSION_SCHEMA, id, createdAt: now, lastUsedAt: now, lastRunId: null, compat, records: {} }, lock, true);
  await session.save();
  return session;
}
