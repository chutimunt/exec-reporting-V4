const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../server/db');
const reports = require('../server/reports');
const { migrateUp, migrateDown } = require('../server/ops');

test('query รายงานต้องใช้ index ไม่สแกนทั้งตารางสรุป', () => {
  const db = openDb(':memory:');
  const real = db.prepare.bind(db), seen = [];
  db.prepare = (sql) => { seen.push(sql); return real(sql); };
  const scope = { tenantId: 1, branchIds: [1, 2] };
  for (const fn of [reports.summary, reports.daily, reports.branches, reports.topProducts]) fn(db, scope, '2026-01-01', '2026-01-31');
  for (const sql of seen) {
    const plan = real('EXPLAIN QUERY PLAN ' + sql).all(...Array((sql.match(/\?/g) || []).length).fill(1)).map((r) => r.detail).join('; ');
    assert.doesNotMatch(plan, /SCAN (r|d|rpt_\w+)\b(?! USING)/, plan);
  }
});

test('migration ขึ้น ลง และขึ้นใหม่ได้', () => {
  const db = openDb(':memory:');
  migrateUp(db);
  assert.strictEqual(migrateDown(db), 3);
  migrateUp(db);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM schema_migrations').get().c, 3);
});
