const test = require('node:test');
const assert = require('node:assert');
const { openDb } = require('../server/db');
const { seed } = require('../server/seed');
const aggregate = require('../server/aggregate');

const rawTotal = (db) => db.prepare("SELECT ROUND(SUM(total_amount),2) s FROM orders WHERE status='paid'").get().s;
const rptTotal = (db) => db.prepare('SELECT ROUND(SUM(total_sales),2) s FROM rpt_daily_branch_sales').get().s;
const snapshot = (db) => JSON.stringify(db.prepare('SELECT tenant_id,branch_id,sale_date,total_sales,total_orders,total_items,total_refund FROM rpt_daily_branch_sales ORDER BY 1,2,3').all());

function fresh() {
  const db = openDb(':memory:');
  seed(db, { days: 20, base: 10 });
  return db;
}

test('ยอดสรุปตรงกับยอดดิบหลัง full rebuild', () => {
  const db = fresh();
  assert.strictEqual(rptTotal(db), rawTotal(db));
  assert.strictEqual(aggregate.reconcile(db).mismatches, 0);
});

test('รัน incremental ซ้ำแล้วผลไม่เปลี่ยน (idempotent)', () => {
  const db = fresh();
  aggregate.runIncremental(db);
  const a = snapshot(db);
  aggregate.runIncremental(db); aggregate.runIncremental(db);
  assert.strictEqual(snapshot(db), a);
});

test('ออเดอร์ที่ถูกคืนเงินย้อนหลังถูกสรุปใหม่ทั้งวัน และ reconcile แก้ได้', () => {
  const db = fresh();
  aggregate.runIncremental(db);
  const o = db.prepare("SELECT id FROM orders WHERE status='paid' ORDER BY id LIMIT 1").get();
  db.prepare("UPDATE orders SET status='refunded', updated_at=? WHERE id=?").run(new Date(Date.now() + 5).toISOString(), o.id);
  assert.ok(aggregate.reconcile(db).mismatches > 0, 'ก่อนรัน job ต้องพบว่าไม่ตรง');
  aggregate.runIncremental(db);
  assert.strictEqual(rptTotal(db), rawTotal(db));
  assert.strictEqual(aggregate.reconcile(db).mismatches, 0);
});

test('reconcile fix=true ซ่อมตารางสรุปที่ถูกแก้ผิด', () => {
  const db = fresh();
  db.prepare('UPDATE rpt_daily_branch_sales SET total_sales = total_sales + 999 WHERE rowid = (SELECT MIN(rowid) FROM rpt_daily_branch_sales)').run();
  const r = aggregate.reconcile(db, { fix: true });
  assert.strictEqual(r.mismatches, 1);
  assert.strictEqual(aggregate.reconcile(db).mismatches, 0);
});
