// บันทึกการขายเอง + จัดการสาขา/สินค้า
const express = require('express');
const aggregate = require('./aggregate');
const cache = require('./cache');
const { idempotent, migrateUp, usage } = require('./ops');
const { bkkDate, addDays, isDate } = require('./util');

const fail = (status, msg) => Object.assign(new Error(msg), { status });
const text = (v) => { const s = String(v ?? '').trim(); if (!s || s.length > 60) throw fail(400, 'กรอกชื่อ 1–60 ตัวอักษร'); return s; };
const price = (v) => { const n = Number(v); if (!(n > 0 && n <= 1e6)) throw fail(400, 'ราคาต้องมากกว่า 0 และไม่เกิน 1,000,000'); return Math.round(n * 100) / 100; };

function createEntry(db, tenantId) {
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
  if (!db.prepare('PRAGMA table_info(products)').all().some((c) => c.name === 'active'))
    db.exec('ALTER TABLE products ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
  migrateUp(db);
  const isReal = () => !!db.prepare("SELECT 1 x FROM settings WHERE key='real'").get();

  const r = express.Router();
  const allow = (...roles) => (req, _res, next) => next(roles.includes(req.user.role) ? undefined : fail(403, 'ไม่มีสิทธิ์ใช้งานส่วนนี้'));
  const writers = allow('admin', 'executive', 'manager');
  const owners = allow('admin', 'executive');
  const done = (res, body = { ok: true }) => { cache.clear(); res.json(body); };

  r.get('/products', (_req, res) => res.json(db.prepare('SELECT id, name, category, price, active FROM products WHERE tenant_id=? ORDER BY category, id').all(tenantId)));

  r.get('/sales', writers, (req, res) => res.json(db.prepare(`
    SELECT o.id, o.sale_date date, o.status, o.total_amount total, b.name branch,
      (SELECT group_concat(p.name || ' × ' || i.qty, ', ') FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=o.id) items
    FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.tenant_id=? AND o.branch_id IN (${req.user.branchIds.map(() => '?').join(',')})
    ORDER BY o.updated_at DESC, o.id DESC LIMIT 20`).all(tenantId, ...req.user.branchIds)));

  r.post('/sales', writers, (req, res) => {
    const { branchId, date, items } = req.body || {};
    const branch = Number(branchId), today = bkkDate();
    if (!req.user.branchIds.includes(branch) || !db.prepare('SELECT 1 x FROM branches WHERE id=? AND deleted_at IS NULL').get(branch)) throw fail(403, 'เลือกสาขาไม่ถูกต้อง');
    if (!isDate(date) || date > today || date < addDays(today, -365)) throw fail(400, 'วันที่ต้องอยู่ในช่วง 1 ปีย้อนหลังถึงวันนี้');
    if (!Array.isArray(items) || !items.length || items.length > 50) throw fail(400, 'เลือกสินค้าอย่างน้อย 1 รายการ');
    const find = db.prepare('SELECT price FROM products WHERE id=? AND tenant_id=? AND active=1');
    const lines = items.map((i) => {
      const p = find.get(Number(i.productId), tenantId), qty = Number(i.qty);
      if (!p || !Number.isInteger(qty) || qty < 1 || qty > 999) throw fail(400, 'สินค้าหรือจำนวนไม่ถูกต้อง');
      return [Number(i.productId), qty, p.price]; // ราคาอ่านจากฐานข้อมูลเสมอ
    });
    const total = lines.reduce((s, [, q, p]) => s + q * p, 0), now = new Date().toISOString();
    const out = idempotent(db, req.user.id, req.get('idempotency-key'), req.body, () => {
      const id = db.prepare("INSERT INTO orders (tenant_id, branch_id, status, total_amount, item_count, sale_date, created_at, updated_at) VALUES (?,?,'paid',?,?,?,?,?)")
        .run(tenantId, branch, total, lines.reduce((s, l) => s + l[1], 0), date, now, now).lastInsertRowid;
      const ins = db.prepare('INSERT INTO order_items (order_id, product_id, qty, unit_price) VALUES (?,?,?,?)');
      lines.forEach((l) => ins.run(id, ...l));
      return { total };
    });
    aggregate.runIncremental(db);
    done(res, out);
  });

  r.post('/sales/:id/cancel', writers, (req, res) => {
    const o = db.prepare("SELECT id, branch_id FROM orders WHERE id=? AND tenant_id=? AND status='paid'").get(Number(req.params.id), tenantId);
    if (!o || !req.user.branchIds.includes(o.branch_id)) throw fail(404, 'ไม่พบรายการ');
    db.prepare("UPDATE orders SET status='cancelled', updated_at=? WHERE id=?").run(new Date().toISOString(), o.id);
    aggregate.runIncremental(db);
    done(res);
  });

  r.post('/products', owners, (req, res) => {
    db.prepare('INSERT INTO products (tenant_id, name, category, price) VALUES (?,?,?,?)')
      .run(tenantId, text(req.body.name), text(req.body.category), price(req.body.price));
    done(res);
  });
  r.post('/products/:id', owners, (req, res) => {
    const p = db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=?').get(Number(req.params.id), tenantId);
    if (!p) throw fail(404, 'ไม่พบสินค้า');
    const b = req.body;
    db.prepare('UPDATE products SET name=?, price=?, active=? WHERE id=?').run(
      b.name === undefined ? p.name : text(b.name), b.price === undefined ? p.price : price(b.price),
      b.active === undefined ? p.active : (b.active ? 1 : 0), p.id);
    done(res);
  });
  r.post('/branches', owners, (req, res) => {
    db.prepare('INSERT INTO branches (tenant_id, name) VALUES (?,?)').run(tenantId, text(req.body.name));
    done(res);
  });
  r.post('/branches/:id', owners, (req, res) => {
    if (!db.prepare('UPDATE branches SET name=? WHERE id=? AND tenant_id=?').run(text(req.body.name), Number(req.params.id), tenantId).changes) throw fail(404, 'ไม่พบสาขา');
    done(res);
  });

  // ปิดสาขาแบบ Soft Delete: ข้อมูลยังอยู่และเปิดคืนได้
  r.get('/branches/archived', owners, (_req, res) => res.json(db.prepare('SELECT id, name FROM branches WHERE tenant_id=? AND deleted_at IS NOT NULL').all(tenantId)));
  r.post('/branches/:id/archive', owners, (req, res) => {
    const id = Number(req.params.id), off = req.body.archived === true;
    if (off && db.prepare('SELECT 1 x FROM users WHERE branch_id=? AND active=1').get(id)) throw fail(409, 'ยังมีบัญชีที่ใช้งานผูกกับสาขานี้ ให้ปิดบัญชีก่อน');
    if (off && db.prepare('SELECT COUNT(*) c FROM branches WHERE tenant_id=? AND deleted_at IS NULL').get(tenantId).c < 2) throw fail(409, 'ต้องเหลืออย่างน้อย 1 สาขา');
    if (!db.prepare('UPDATE branches SET deleted_at=? WHERE id=? AND tenant_id=?').run(off ? new Date().toISOString() : null, id, tenantId).changes) throw fail(404, 'ไม่พบสาขา');
    done(res);
  });
  r.get('/ops/usage', owners, (_req, res) => res.json(usage(db, tenantId)));

  // ล้างยอดขายจำลองเพื่อเริ่มใช้ข้อมูลจริง (สาขา สินค้า และผู้ใช้ยังอยู่)
  r.post('/admin/clear-sales', allow('admin'), (req, res) => {
    if (req.body.confirm !== 'ลบ') throw fail(400, 'พิมพ์คำว่า ลบ เพื่อยืนยัน');
    db.transaction(() => {
      db.exec(`DELETE FROM order_items; DELETE FROM orders; DELETE FROM rpt_daily_branch_sales;
        DELETE FROM rpt_daily_product_sales; DELETE FROM aggregation_checkpoint;
        INSERT OR REPLACE INTO settings VALUES ('real','1');`);
    })();
    done(res);
  });

  return { router: r, isReal };
}

module.exports = { createEntry };
