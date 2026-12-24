/**
 * Aggregation Pipeline
 * หลักการ: IDEMPOTENT — หา "สาขา+วัน" ที่ได้รับผลกระทบ แล้วคำนวณยอดทั้งวันของกลุ่มนั้นใหม่
 * (ไม่ใช้ += ) จึงรันซ้ำกี่ครั้งผลก็เท่าเดิม และรองรับออเดอร์ที่ถูกคืนเงิน/ยกเลิกย้อนหลัง
 *
 * หมายเหตุ: node:sqlite ทำงานแบบ synchronous จึงไม่มีงานรันซ้อนกันใน process เดียว
 * ถ้าย้ายไป PostgreSQL ให้ครอบด้วย pg_advisory_lock เพื่อกันหลาย worker รันพร้อมกัน
 */
const cache = require('./cache');
const { log } = require('./util');

const JOB = 'incremental';

function refreshAffected(db, now) {
  // ต้องมี temp.affected(tenant_id, branch_id, sale_date) ก่อนเรียก
  db.prepare(`
    INSERT INTO rpt_daily_branch_sales
      (tenant_id, branch_id, sale_date, total_sales, total_orders, total_items, total_refund, updated_at)
    SELECT o.tenant_id, o.branch_id, o.sale_date,
      COALESCE(SUM(CASE WHEN o.status='paid' THEN o.total_amount END), 0),
      SUM(CASE WHEN o.status='paid' THEN 1 ELSE 0 END),
      COALESCE(SUM(CASE WHEN o.status='paid' THEN o.item_count END), 0),
      COALESCE(SUM(CASE WHEN o.status='refunded' THEN o.total_amount END), 0),
      ?
    FROM orders o
    JOIN affected a ON a.tenant_id=o.tenant_id AND a.branch_id=o.branch_id AND a.sale_date=o.sale_date
    WHERE 1
    GROUP BY o.tenant_id, o.branch_id, o.sale_date
    ON CONFLICT (tenant_id, branch_id, sale_date) DO UPDATE SET
      total_sales=excluded.total_sales, total_orders=excluded.total_orders,
      total_items=excluded.total_items, total_refund=excluded.total_refund,
      updated_at=excluded.updated_at
  `).run(now);

  // สินค้า: ลบของกลุ่มที่กระทบทิ้งก่อน แล้วสร้างใหม่ (กันสินค้าที่หายไปค้างอยู่)
  db.prepare(`
    DELETE FROM rpt_daily_product_sales WHERE EXISTS (
      SELECT 1 FROM affected a WHERE a.tenant_id=rpt_daily_product_sales.tenant_id
        AND a.branch_id=rpt_daily_product_sales.branch_id AND a.sale_date=rpt_daily_product_sales.sale_date)
  `).run();
  db.prepare(`
    INSERT INTO rpt_daily_product_sales (tenant_id, branch_id, sale_date, product_id, qty, revenue)
    SELECT o.tenant_id, o.branch_id, o.sale_date, i.product_id, SUM(i.qty), SUM(i.qty * i.unit_price)
    FROM order_items i
    JOIN orders o ON o.id=i.order_id
    JOIN affected a ON a.tenant_id=o.tenant_id AND a.branch_id=o.branch_id AND a.sale_date=o.sale_date
    WHERE o.status='paid'
    GROUP BY o.tenant_id, o.branch_id, o.sale_date, i.product_id
  `).run();
}

function withAffected(db, fillSql, args, fn) {
  db.exec('DROP TABLE IF EXISTS temp.affected');
  db.exec('CREATE TEMP TABLE affected (tenant_id INT, branch_id INT, sale_date TEXT)');
  db.prepare(`INSERT INTO affected ${fillSql}`).run(...args);
  const n = db.prepare('SELECT COUNT(*) c FROM temp.affected').get().c;
  const out = fn(n);
  db.exec('DROP TABLE IF EXISTS temp.affected');
  return out;
}

function saveCheckpoint(db, { watermark, status, rows, ms }) {
  db.prepare(`
    INSERT INTO aggregation_checkpoint (job_name, watermark, last_run_at, last_status, rows_processed, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (job_name) DO UPDATE SET watermark=excluded.watermark, last_run_at=excluded.last_run_at,
      last_status=excluded.last_status, rows_processed=excluded.rows_processed, duration_ms=excluded.duration_ms
  `).run(JOB, watermark, new Date().toISOString(), status, rows, ms);
}

/** สรุปเฉพาะสิ่งที่เปลี่ยนตั้งแต่รอบก่อน (ใช้ updated_at เป็น watermark) */
function runIncremental(db) {
  const t0 = Date.now();
  const cp = db.prepare('SELECT * FROM aggregation_checkpoint WHERE job_name=?').get(JOB);
  const since = cp?.watermark ?? '1970-01-01T00:00:00.000Z';
  const upper = db.prepare('SELECT MAX(updated_at) m FROM orders').get().m;
  if (!upper) return { groups: 0, ms: 0 };

  try {
    const result = db.transaction(() =>
      withAffected(db,
        `SELECT DISTINCT tenant_id, branch_id, sale_date FROM orders WHERE updated_at >= ? AND updated_at <= ?`,
        [since, upper],
        (groups) => { if (groups) refreshAffected(db, new Date().toISOString()); return groups; })
    )();
    const ms = Date.now() - t0;
    saveCheckpoint(db, { watermark: upper, status: 'ok', rows: result, ms });
    if (result) cache.clear();
    log({ level: 'info', job: JOB, groups: result, ms });
    return { groups: result, ms };
  } catch (err) {
    saveCheckpoint(db, { watermark: since, status: 'failed: ' + err.message, rows: 0, ms: Date.now() - t0 });
    log({ level: 'error', job: JOB, error: err.message });
    throw err;
  }
}

/** สร้างตารางสรุปใหม่ทั้งหมดจากข้อมูลดิบ */
function runFull(db) {
  const t0 = Date.now();
  const upper = db.prepare('SELECT MAX(updated_at) m FROM orders').get().m;
  const groups = db.transaction(() => {
    db.exec('DELETE FROM rpt_daily_branch_sales; DELETE FROM rpt_daily_product_sales;');
    return withAffected(db, `SELECT DISTINCT tenant_id, branch_id, sale_date FROM orders`, [],
      (n) => { if (n) refreshAffected(db, new Date().toISOString()); return n; });
  })();
  saveCheckpoint(db, { watermark: upper ?? null, status: 'ok (full)', rows: groups, ms: Date.now() - t0 });
  cache.clear();
  return { groups, ms: Date.now() - t0 };
}

/** เทียบยอดสรุปกับยอดดิบ ถ้า fix=true จะคำนวณกลุ่มที่ไม่ตรงใหม่ */
function reconcile(db, { fix = false } = {}) {
  const mismatchSql = `
    WITH raw AS (
      SELECT tenant_id, branch_id, sale_date,
             COALESCE(SUM(CASE WHEN status='paid' THEN total_amount END),0) s,
             SUM(CASE WHEN status='paid' THEN 1 ELSE 0 END) c
      FROM orders GROUP BY tenant_id, branch_id, sale_date)
    SELECT raw.tenant_id, raw.branch_id, raw.sale_date, raw.s AS raw_sales, raw.c AS raw_orders,
           COALESCE(r.total_sales,0) AS rpt_sales, COALESCE(r.total_orders,0) AS rpt_orders
    FROM raw LEFT JOIN rpt_daily_branch_sales r
      ON r.tenant_id=raw.tenant_id AND r.branch_id=raw.branch_id AND r.sale_date=raw.sale_date
    WHERE ABS(raw.s - COALESCE(r.total_sales,0)) > 0.005 OR raw.c <> COALESCE(r.total_orders,0)`;
  const mismatches = db.prepare(mismatchSql).all();
  let fixed = 0;
  if (fix && mismatches.length) {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS temp.affected');
      db.exec('CREATE TEMP TABLE affected (tenant_id INT, branch_id INT, sale_date TEXT)');
      const ins = db.prepare('INSERT INTO affected VALUES (?,?,?)');
      for (const m of mismatches) ins.run(m.tenant_id, m.branch_id, m.sale_date);
      refreshAffected(db, new Date().toISOString());
      db.exec('DROP TABLE IF EXISTS temp.affected');
    })();
    fixed = mismatches.length;
    cache.clear();
  }
  return { checked: db.prepare('SELECT COUNT(*) c FROM rpt_daily_branch_sales').get().c, mismatches: mismatches.length, fixed, sample: mismatches.slice(0, 5) };
}

function status(db) {
  const cp = db.prepare('SELECT * FROM aggregation_checkpoint WHERE job_name=?').get(JOB) || null;
  const pending = cp?.watermark
    ? db.prepare('SELECT COUNT(*) c FROM orders WHERE updated_at > ?').get(cp.watermark).c
    : db.prepare('SELECT COUNT(*) c FROM orders').get().c;
  return { checkpoint: cp, pendingOrders: pending, now: new Date().toISOString() };
}

module.exports = { runIncremental, runFull, reconcile, status };
