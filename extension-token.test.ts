import { test, expect } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readExtensionTokenFromProfile, decodeSnappy } from "./extension-token.ts";

const ext = "a".repeat(32), token = "b".repeat(43), old = "c".repeat(43);
const key = (id = ext) => Buffer.from(`_chrome-extension://${id}\0\x01auth-token`, "latin1");
const v = (n: number) => { const a = []; do { a.push((n & 127) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while(n); return Buffer.from(a); };
const cat = (...b: Buffer[]) => Buffer.concat(b);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function dataBlock(rows: [Buffer, Buffer][]) {
  let previous: Buffer = Buffer.alloc(0);
  return cat(...rows.map(([k, value]) => {
    let shared = 0; while(shared < Math.min(k.length, previous.length) && k[shared] === previous[shared]) shared++;
    const b = cat(v(shared), v(k.length - shared), v(value.length), k.subarray(shared), value); previous = k; return b;
  }), u32(0), u32(1));
}
function sst(seq: number, value: string, compressed = false) {
  const tag = Buffer.alloc(8); tag.writeBigUInt64LE(BigInt(seq) * 256n + 1n);
  const raw = dataBlock([
    [cat(Buffer.from(`_chrome-extension://${ext}\0\x01aaa`, 'latin1'), tag), Buffer.from('unrelated')],
    [cat(key(), tag), Buffer.from('\x01' + value)],
  ]);
  // A valid Snappy literal stream (also exercises long-literal lengths).
  const data = compressed ? cat(v(raw.length), Buffer.from([240, raw.length - 1]), raw) : raw;
  const index = dataBlock([[Buffer.from('z'), cat(v(0), v(data.length))]]);
  const footer = Buffer.alloc(48); cat(v(0), v(0), v(data.length + 5), v(index.length)).copy(footer);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  return cat(data, Buffer.from([compressed ? 1 : 0, 0, 0, 0, 0]), index, Buffer.alloc(5), footer);
}
function wal(seq: number, id: string, value: string | null) {
  const h = Buffer.alloc(12); h.writeBigUInt64LE(BigInt(seq)); h.writeUInt32LE(1, 8);
  const k = key(id), val = Buffer.from('\x01' + value);
  const payload = cat(h, Buffer.from([value === null ? 0 : 1]), v(k.length), k, ...(value === null ? [] : [v(val.length), val]));
  const header = Buffer.alloc(7); header.writeUInt16LE(payload.length, 4); header[6] = 1;
  return cat(header, payload);
}
function fixture(run: (dir: string, read: () => string | null) => void) {
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  const dir = join(root, 'Profile 2', 'Local Storage', 'leveldb'); mkdirSync(dir, {recursive:true});
  try { run(dir, () => readExtensionTokenFromProfile(root, 'Profile 2', ext)); } finally { rmSync(root, {recursive:true, force:true}); }
}
test('decodes overlapping Snappy copies and rejects truncated blocks', () => {
  expect(decodeSnappy(Buffer.from([5, 0, 97, 1, 1])).toString()).toBe('aaaaa');
  expect(() => decodeSnappy(Buffer.from([5, 0, 97]))).toThrow();
});
test('newest sequence wins across compressed SST files regardless of filename', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000002.ldb'), sst(200, token, true));
  expect(read()).toBe(token);
}));
test('WAL updates and deletions override SST; other origins never supply the token', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000011.log'), cat(wal(200, ext, token), wal(300, 'd'.repeat(32), old)));
  expect(read()).toBe(token);
  writeFileSync(join(dir, '000012.log'), wal(400, ext, null));
  expect(read()).toBeNull();
}));
test('malformed table does not return a stale token from other files', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000011.ldb'), Buffer.from('broken'));
  expect(read()).toBeNull();
}));
test('reads the Chromium 156+ SQLite LocalStorage store; other origins never supply the token', () => {
  const { Database } = require('bun:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  mkdirSync(join(root, 'Profile 2'), {recursive:true});
  try {
    const db = new Database(join(root, 'Profile 2', 'LocalStorage'));
    db.run('PRAGMA journal_mode=WAL'); // As Chrome writes it; a plain read-only open then fails.
    db.run('CREATE TABLE maps(row_id INTEGER PRIMARY KEY AUTOINCREMENT,storage_key BLOB NOT NULL,last_accessed INTEGER,last_modified INTEGER,total_size INTEGER)');
    db.run('CREATE TABLE map_entries(map_id INTEGER NOT NULL,value_compression_type INTEGER NOT NULL,key BLOB NOT NULL,value BLOB NOT NULL,PRIMARY KEY(map_id, key)) WITHOUT ROWID');
    const k = Buffer.from('\x01auth-token', 'latin1');
    db.run('INSERT INTO maps(row_id, storage_key) VALUES (1, ?), (2, ?)', [Buffer.from(`chrome-extension://${'d'.repeat(32)}/`), Buffer.from(`chrome-extension://${ext}/`)]);
    db.run('INSERT INTO map_entries VALUES (1, 0, ?, ?)', [k, Buffer.from('\x01' + old, 'latin1')]);
    db.close();
    const read = () => readExtensionTokenFromProfile(root, 'Profile 2', ext);
    expect(read()).toBeNull();
    const db2 = new Database(join(root, 'Profile 2', 'LocalStorage'));
    db2.run('INSERT INTO map_entries VALUES (2, 0, ?, ?)', [k, Buffer.from('\x01' + token, 'latin1')]);
    db2.close();
    expect(read()).toBe(token);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
for (const pending of [false, true]) test(`read-only SQLite without -shm or writable temp space (${pending ? 'newer WAL' : 'checkpointed'})`, () => {
  const { Database } = require('bun:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  const profile = 'Profile #1 %20', dir = join(root, profile), seed = join(root, 'seed');
  mkdirSync(dir);
  try {
    const db = new Database(seed);
    try {
      db.run('PRAGMA journal_mode=WAL');
      db.run('CREATE TABLE maps(row_id INTEGER, storage_key BLOB)');
      db.run('CREATE TABLE map_entries(map_id INTEGER, value_compression_type INTEGER, key BLOB, value BLOB)');
      db.run('INSERT INTO maps VALUES (1, ?)', [Buffer.from(`chrome-extension://${ext}/`)]);
      db.run('INSERT INTO map_entries VALUES (1, 0, ?, ?)', [Buffer.from('\x01auth-token'), Buffer.from('\x01' + (pending ? old : token))]);
      db.run('PRAGMA wal_checkpoint(TRUNCATE)');
      // The database file alone would return the old value. Never copy -shm.
      if (pending) db.run('UPDATE map_entries SET value = ?', [Buffer.from('\x01' + token)]);
      copyFileSync(seed, join(dir, 'LocalStorage'));
      if (pending) copyFileSync(seed + '-wal', join(dir, 'LocalStorage-wal'));
    } finally { db.close(); }
    const readOnly = process.platform !== 'win32' && process.getuid?.() !== 0;
    const snapshot = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
    const before = snapshot();
    if (readOnly) chmodSync(dir, 0o555);
    // Give this reader a regular file as its temp path. A SIGKILL cannot
    // strand a copy if the reader never has to create one in the first place.
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import { readExtensionTokenFromProfile } from "./extension-token.ts";
      const value = readExtensionTokenFromProfile(process.env.HOME, "${profile}", "${ext}");
      process.exit(value === "${token}" ? 0 : 1);
    `], {
      cwd: import.meta.dir, env: { ...process.env, HOME: root, USERPROFILE: root, TMPDIR: seed, TEMP: seed, TMP: seed },
      stdout: 'ignore', stderr: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    if (readOnly) expect(snapshot()).toEqual(before);
  } finally {
    if (process.platform !== 'win32') chmodSync(dir, 0o755);
    rmSync(root, {recursive:true, force:true});
  }
});
test('reads a token still in the SQLite -wal file while Chrome has the store open', () => {
  const { Database } = require('bun:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  mkdirSync(join(root, 'Default'), {recursive:true});
  // Chrome's connection: WAL, nothing checkpointed into the main file yet.
  const chrome = new Database(join(root, 'Default', 'LocalStorage'));
  try {
    chrome.run('PRAGMA journal_mode=WAL');
    chrome.run('PRAGMA wal_autocheckpoint=0');
    chrome.run('CREATE TABLE maps(row_id INTEGER PRIMARY KEY AUTOINCREMENT,storage_key BLOB NOT NULL,last_accessed INTEGER,last_modified INTEGER,total_size INTEGER)');
    chrome.run('CREATE TABLE map_entries(map_id INTEGER NOT NULL,value_compression_type INTEGER NOT NULL,key BLOB NOT NULL,value BLOB NOT NULL,PRIMARY KEY(map_id, key)) WITHOUT ROWID');
    chrome.run('PRAGMA wal_checkpoint(TRUNCATE)');
    chrome.run('INSERT INTO maps(row_id, storage_key) VALUES (1, ?)', [Buffer.from(`chrome-extension://${ext}/`)]);
    chrome.run('INSERT INTO map_entries VALUES (1, 0, ?, ?)', [Buffer.from('\x01auth-token', 'latin1'), Buffer.from('\x01' + token, 'latin1')]);
    expect(readExtensionTokenFromProfile(root, 'Default', ext)).toBe(token);
  } finally { chrome.close(); rmSync(root, {recursive:true, force:true}); }
});
