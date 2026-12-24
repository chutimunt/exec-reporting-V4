const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { openDb } = require('../server/db');
const { seed } = require('../server/seed');
const { createEntry } = require('../server/entry');
const { bkkDate } = require('../server/util');

test('บันทึก ยกเลิก และล้างยอดขาย พร้อมกันสิทธิ์ข้ามสาขา', async (t) => {
  const db = openDb(':memory:'); seed(db, { days: 3, base: 3 });
  const entry = createEntry(db, 1);
  let key = 'k1';
  let user = { id: 1, role: 'manager', branchIds: [2] };
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.user = user; next(); }, entry.router);
  app.use((e, _req, res, _next) => res.status(e.status || 500).json({ error: e.message }));
  const srv = app.listen(0); t.after(() => srv.close());
  const post = (url, body) => fetch(`http://localhost:${srv.address().port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) }).then((r) => r.status);
  const sum = () => db.prepare('SELECT COALESCE(SUM(total_sales),0) s FROM rpt_daily_branch_sales').get().s;
  const sale = { branchId: 2, date: bkkDate(), items: [{ productId: 1, qty: 2 }] };

  const before = sum();
  assert.strictEqual(await post('/sales', sale), 200);
  assert.strictEqual(sum(), before + 110);
  assert.strictEqual(await post('/sales', sale), 200);
  assert.strictEqual(sum(), before + 110, 'คำขอซ้ำต้องไม่เพิ่มยอด');
  key = 'k2';
  assert.strictEqual(await post('/sales', { ...sale, branchId: 1 }), 403);
  assert.strictEqual(await post('/sales', { ...sale, items: [{ productId: 1, qty: -1 }] }), 400);
  const id = db.prepare('SELECT MAX(id) i FROM orders').get().i;
  assert.strictEqual(await post(`/sales/${id}/cancel`, {}), 200);
  assert.strictEqual(sum(), before);
  assert.strictEqual(await post('/admin/clear-sales', { confirm: 'ลบ' }), 403);
  user = { id: 2, role: 'admin', branchIds: [1, 2] };
  assert.strictEqual(await post('/admin/clear-sales', { confirm: 'ลบ' }), 200);
  assert.strictEqual(sum(), 0);
  assert.ok(entry.isReal());
});
