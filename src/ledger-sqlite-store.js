import { DatabaseSync, backup } from 'node:sqlite';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const FORMAT = 'deepseeknb-ledger-sqlite';
const own = (o, k) => Object.hasOwn(o, k);
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o);
const property = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
const fail = (message, code = 'INVALID_LEDGER_STORAGE') => Object.assign(new Error(message), { code });
const dbPath = file => resolve(file) + '.sqlite';

function regular(file) {
 const info = lstatSync(file);
 if (!info.isFile() || info.isSymbolicLink()) throw fail('Ledger storage must be a regular file');
 return info;
}
function syncDirectory(file) {
 if (process.platform === 'win32') return;
 const fd = openSync(dirname(file), 'r');
 try { fsyncSync(fd); } finally { closeSync(fd); }
}
function atomic(file, text, { createOnly = false } = {}) {
 const temporary = file + '.' + randomUUID() + '.tmp';
 let fd;
 try {
  fd = openSync(temporary, 'wx', 0o600);writeFileSync(fd, text);fsyncSync(fd);closeSync(fd);fd = undefined;
  if (createOnly) linkSync(temporary, file);else renameSync(temporary, file);
  syncDirectory(file);
 } finally { if (fd !== undefined) closeSync(fd);if (existsSync(temporary)) unlinkSync(temporary); }
}
function descriptor(file) {
 try { regular(file); }
 catch (error) { if (error.code === 'ENOENT' && existsSync(dbPath(file))) throw fail('Ledger descriptor missing beside database');throw error; }
 let value;
 try { value = JSON.parse(readFileSync(file, 'utf8')); }
 catch (error) { if (error instanceof SyntaxError) throw fail('Invalid ledger JSON');throw error; }
 if (value?.format !== FORMAT) {
  if (existsSync(dbPath(file))) throw fail('Ledger migration requires recovery; refusing stale JSON');
  return { storage: 'json', state: value };
 }
 if (value.version !== 1 || value.database !== basename(dbPath(file))
  || Object.keys(value).sort().join(',') !== 'database,format,version') throw fail('Invalid ledger database descriptor');
 return { storage: 'sqlite' };
}
function pathKey(path) { return JSON.stringify(path); }
function branch(value, path) {
 return plain(value) && (path.length < 2 || path.length === 2 && ['usdt', 'okpay', 'referralCampaign'].includes(path[0]));
}
function validatePatches(patches) {
 if (!Array.isArray(patches) || patches.length > 1000000) throw fail('Invalid ledger patches');
 for (const p of patches) {
  if (!plain(p) || !Array.isArray(p.path) || p.path.length > 16
   || p.path.some(k => typeof k !== 'string') || p.remove && !p.path.length
   || !p.remove && JSON.stringify(p.value) === undefined) throw fail('Invalid ledger patch');
 }
}

export class LedgerSqliteStore {
 constructor(file, { readOnly = false } = {}) {
  this.file = resolve(file);this.path = dbPath(file);this.readOnly = readOnly;
  if (descriptor(this.file).storage !== 'sqlite') throw fail('Ledger has not been migrated');
  try { regular(this.path); } catch (error) { if (error.code === 'ENOENT') throw fail('Ledger database missing');throw error; }
  this.db = new DatabaseSync(this.path, { readOnly, enableForeignKeyConstraints: true });
  try {
   this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
   if (!readOnly) {
    const mode = this.db.prepare('PRAGMA journal_mode=WAL').get();
    if (String(mode.journal_mode).toLowerCase() !== 'wal') throw fail('Ledger WAL mode unavailable');
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000;');
   }
   const schema = this.db.prepare('SELECT format, version, revision FROM metadata WHERE id=1').get();
   if (schema?.format !== FORMAT || schema.version !== 1 || !Number.isSafeInteger(schema.revision) || schema.revision < 0) throw fail('Invalid ledger database schema');
   this.revision = this.db.prepare('SELECT revision FROM metadata WHERE id=1');
   this.remove = this.db.prepare('DELETE FROM nodes WHERE path=?');
   this.getNode = this.db.prepare('SELECT kind FROM nodes WHERE path=?');
   this.insert = this.db.prepare('INSERT INTO nodes(path,parent,name,kind,value) VALUES(?,?,?,?,?)');
  } catch (e) { this.db.close();throw e; }
 }
 close() { this.db?.close();this.db = undefined; }
 read() {
  this.db.exec('BEGIN');
  try {
   const revision = this.revision.get().revision;
   const nodes = new Map();let state;
   for (const row of this.db.prepare('SELECT path,parent,name,kind,value FROM nodes ORDER BY rowid').iterate()) {
    const path = JSON.parse(row.path);
    if (!Array.isArray(path) || path.some(k => typeof k !== 'string') || pathKey(path) !== row.path
     || row.parent !== (path.length ? pathKey(path.slice(0, -1)) : null)
     || row.name !== (path.length ? path.at(-1) : null)) throw fail('Invalid ledger node path');
    const value = row.kind === 'branch' && row.value === null ? {} : row.kind === 'value' ? JSON.parse(row.value) : undefined;
    if (value === undefined) throw fail('Invalid ledger node kind');
    if (!path.length) { if (nodes.size) throw fail('Invalid ledger root');state = value; }
    else {
     const parent = nodes.get(row.parent);
     if (!parent || parent.kind !== 'branch') throw fail('Invalid ledger parent');
     property(parent.value, row.name, value);
    }
    nodes.set(row.path, { kind: row.kind, value });
   }
   if (!nodes.has('[]') || !plain(state)) throw fail('Ledger root missing');
   this.db.exec('COMMIT');return { state, revision };
  } catch (e) { try { this.db.exec('ROLLBACK'); } catch {}throw e; }
 }
 put(path, value) {
  const key = pathKey(path);
  if (path.length && this.getNode.get(pathKey(path.slice(0, -1)))?.kind !== 'branch') throw fail('Invalid ledger patch parent');
  this.remove.run(key);
  const isBranch = branch(value, path);
  this.insert.run(key, path.length ? pathKey(path.slice(0, -1)) : null, path.length ? path.at(-1) : null,
   isBranch ? 'branch' : 'value', isBranch ? null : JSON.stringify(value));
  if (isBranch) for (const k of Object.keys(value)) if (value[k] !== undefined) this.put([...path, k], value[k]);
 }
 commit(patches, expectedRevision) {
  if (this.readOnly) throw fail('Read-only ledger');
  validatePatches(patches);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) throw fail('Invalid ledger revision');
  let began = false;
  try {
   this.db.exec('BEGIN IMMEDIATE');began = true;
   if (this.revision.get().revision !== expectedRevision) throw fail('Ledger changed outside this writer', 'LEDGER_STORAGE_UNCERTAIN');
   for (const p of patches) if (p.remove) this.remove.run(pathKey(p.path));else this.put(p.path, p.value);
   this.db.prepare('UPDATE metadata SET revision=? WHERE id=1').run(expectedRevision + 1);
   this.db.exec('COMMIT');return expectedRevision + 1;
  } catch (e) {
   if (began) { try { this.db.exec('ROLLBACK'); } catch {}e.code = 'LEDGER_STORAGE_UNCERTAIN'; }
   throw e;
  }
 }
}

export function readLedgerFile(file) {
 const entry = descriptor(file);
 if (entry.storage === 'json') return { ...entry, revision: null };
 const store = new LedgerSqliteStore(file, { readOnly: true });
 try { return { storage: 'sqlite', ...store.read() }; } finally { store.close(); }
}

function migrateSnapshot(file, validate) {
 file = resolve(file);regular(file);
 const raw = readFileSync(file);const state = JSON.parse(raw);
 if (state?.format === FORMAT) { const data = readLedgerFile(file);validate(data.state);return { migrated: false, revision: data.revision }; }
 validate(state);
 if (existsSync(dbPath(file))) throw fail('Existing ledger database requires explicit recovery');
 const temporary = dbPath(file) + '.' + randomUUID() + '.migrating';
 const fd = openSync(temporary, 'wx', 0o600);closeSync(fd);
 let db;
 try {
  db = new DatabaseSync(temporary);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
   CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1),format TEXT NOT NULL,version INTEGER NOT NULL,revision INTEGER NOT NULL,source_sha TEXT NOT NULL);
   CREATE TABLE nodes(path TEXT PRIMARY KEY,parent TEXT REFERENCES nodes(path) ON DELETE CASCADE,name TEXT,kind TEXT NOT NULL CHECK(kind IN ('branch','value')),value TEXT);
   CREATE INDEX nodes_parent ON nodes(parent);`);
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO metadata VALUES(1,?,?,0,?)').run(FORMAT, 1, createHash('sha256').update(raw).digest('hex'));
  const insert = db.prepare('INSERT INTO nodes VALUES(?,?,?,?,?)');
  function add(path, value) {
   const isBranch = branch(value, path);
   insert.run(pathKey(path), path.length ? pathKey(path.slice(0, -1)) : null, path.length ? path.at(-1) : null,
    isBranch ? 'branch' : 'value', isBranch ? null : JSON.stringify(value));
   if (isBranch) for (const k of Object.keys(value)) if (value[k] !== undefined) add([...path, k], value[k]);
  }
  add([], state);db.exec('COMMIT');db.close();db = undefined;
  // An immutable rollback baseline is kept, but cannot be mistaken for live JSON.
  const saved = file + '.before-sqlite-' + randomUUID();writeFileSync(saved, raw, { flag: 'wx', mode: 0o600 });
  const savedFd = openSync(saved, 'r+');try { fsyncSync(savedFd); } finally { closeSync(savedFd); }
  renameSync(temporary, dbPath(file));syncDirectory(file);
  atomic(file, JSON.stringify({ format: FORMAT, version: 1, database: basename(dbPath(file)) }) + '\n');
  const current = readLedgerFile(file);
  if (JSON.stringify(current.state) !== JSON.stringify(state)) throw fail('Ledger import verification failed');
  return { migrated: true, revision: 0, backup: saved, bytes: raw.length };
 } finally { db?.close();if (existsSync(temporary)) unlinkSync(temporary); }
}

export function migrateLedger(file) {
 return migrateSnapshot(file, state => {
  if (!plain(state) || state.version !== 1 || !plain(state.accounts)) throw fail('Invalid legacy ledger');
 });
}

export async function migrateRegistry(file) {
 // Import lazily to avoid coupling ordinary ledger persistence to registry
 // initialization, and validate the exact same invariants as production load.
 const { validateUserRegistryState } = await import('./user-registry.js');
 return migrateSnapshot(file, validateUserRegistryState);
}

export function exportLedger(file, target) {
 file = resolve(file);target = resolve(target);
 if (target === file || target === dbPath(file) || existsSync(target)) throw fail('Export target must be a new separate file');
 const { state, revision } = readLedgerFile(file);
 atomic(target, JSON.stringify(state) + '\n', { createOnly: true });return { revision, target };
}

export async function backupLedger(file, target) {
 if (existsSync(target) || resolve(target) === resolve(file) || resolve(target) === dbPath(file)) throw fail('Backup target already exists');
 const store = new LedgerSqliteStore(file, { readOnly: true });
 try {
  const temporary = resolve(target) + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
   await backup(store.db, temporary);
   fsyncSync(fd);
   linkSync(temporary, target);
   syncDirectory(target);
   return { target };
  } finally {
   closeSync(fd);
   unlinkSync(temporary);
  }
 } finally { store.close(); }
}
