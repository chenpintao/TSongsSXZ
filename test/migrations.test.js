'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
process.env.TSONGS_MASTER_KEY = 'ab'.repeat(32);
const { initSchema, SCHEMA_VERSION } = require('../server/migrations');
const { decrypt } = require('../server/secure');

test('fresh schema and repeated startup are idempotent', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(initSchema(db).to, SCHEMA_VERSION);
    assert.equal(initSchema(db).from, SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM submissions').get().n, 0);
  } finally { db.close(); }
});

test('partial legacy database migrates date columns before creating indexes', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE selections(id INTEGER PRIMARY KEY, date TEXT, submission_id INTEGER, rank INTEGER, admin_picked INTEGER, weight REAL, selected_at INTEGER);
      INSERT INTO selections VALUES(1,'2026-12-02',7,1,1,1,100);
      CREATE TABLE publications(date TEXT PRIMARY KEY, published_at INTEGER, show_target INTEGER, show_blessing INTEGER);
      INSERT INTO publications VALUES('2026-12-02',100,1,1);`);
    initSchema(db);
    assert.equal(db.prepare('SELECT session_date FROM selections').get().session_date, '2026-12-02');
    assert.equal(db.prepare('SELECT session_date FROM publications').get().session_date, '2026-12-02');
    initSchema(db);
  } finally { db.close(); }
});

test('legacy identity and blessing migrate encrypted with IDs preserved', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE users(uid TEXT, credit INTEGER);
      INSERT INTO users VALUES('student-1',85);
      CREATE TABLE submissions(id INTEGER, date TEXT, uid TEXT, song_name TEXT, target TEXT, blessing TEXT);
      INSERT INTO submissions VALUES(7,'2026-12-02','student-1','Song','Class','Good luck');`);
    initSchema(db);
    const row = db.prepare('SELECT * FROM submissions').get();
    assert.equal(row.id, 7);
    assert.equal(decrypt(row.uid_enc), 'student-1');
    assert.equal(decrypt(row.blessing_enc), 'Good luck');
    assert.notEqual(row.uid_enc, 'student-1');
    assert.equal(row.download_ok, null);
  } finally { db.close(); }
});

test('future schema is rejected without downgrade', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO meta VALUES('schema_version','999');");
    assert.throws(() => initSchema(db), /拒绝降级/);
    assert.equal(db.prepare('SELECT value FROM meta').get().value, '999');
  } finally { db.close(); }
});
