const { DatabaseSync } = require('node:sqlite'); // SQLite ที่มากับ Node.js ไม่ต้องคอมไพล์ไลบรารีเพิ่ม
const path = require('path');
const fs = require('fs');


// ตัวห่อให้ใช้งานเหมือน better-sqlite3 (prepare/get/all/run/raw/transaction/pragma)
class Stmt {
  constructor(s) { this.s = s; }
  get(...a) { return this.s.get(...a); }
  all(...a) { return this.s.all(...a); }
  run(...a) { return this.s.run(...a); }
  raw() { this.s.setReturnArrays(true); return this; }
}
class Db {
  constructor(file) { this.d = new DatabaseSync(file); this.inTx = false; }
  prepare(sql) { return new Stmt(this.d.prepare(sql)); }
  exec(sql) { this.d.exec(sql); }
  pragma(s) { this.d.exec('PRAGMA ' + s); }
  transaction(fn) {
    return (...args) => {
      if (this.inTx) return fn(...args);
      this.d.exec('BEGIN');
      this.inTx = true;
      try { const r = fn(...args); this.d.exec('COMMIT'); return r; }
      catch (e) { this.d.exec('ROLLBACK'); throw e; }
      finally { this.inTx = false; }
    };
  }
}

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'app.db');

function openDb(file = DEFAULT_FILE) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Db(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  initSchema(db);
  return db;
}

function migrate(db) {
  // ฐานข้อมูลรุ่นเก่ารองรับเฉพาะ csv ให้ย้ายตาราง export_jobs ไปใช้ CHECK ใหม่ (ข้อมูลเดิมไม่หาย)
  const old = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='export_jobs'").get();
  if (old && /format IN \('csv'\)/.test(old.sql)) db.exec('ALTER TABLE export_jobs RENAME TO export_jobs_old');
}

function initSchema(db) {
  migrate(db);
  db.exec(`
  -- ===== ตารางธุรกรรม (Write side) =====
  CREATE TABLE IF NOT EXISTS branches (
    id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', deleted_at TEXT
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, name TEXT NOT NULL,
    category TEXT, price REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL, branch_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('paid','refunded','cancelled')),
    total_amount REAL NOT NULL, item_count INTEGER NOT NULL,
    sale_date TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_branch_date ON orders (tenant_id, branch_id, sale_date);
  CREATE INDEX IF NOT EXISTS idx_orders_updated    ON orders (updated_at);
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id),
    product_id INTEGER NOT NULL, qty INTEGER NOT NULL, unit_price REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_items_order ON order_items (order_id);

  -- ===== ตารางสรุป (Reporting store / Pre-aggregated) =====
  CREATE TABLE IF NOT EXISTS rpt_daily_branch_sales (
    tenant_id INTEGER NOT NULL, branch_id INTEGER NOT NULL, sale_date TEXT NOT NULL,
    total_sales REAL NOT NULL DEFAULT 0, total_orders INTEGER NOT NULL DEFAULT 0,
    total_items INTEGER NOT NULL DEFAULT 0, total_refund REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, sale_date)
  );
  CREATE INDEX IF NOT EXISTS idx_rdbs_date ON rpt_daily_branch_sales (tenant_id, sale_date);
  CREATE TABLE IF NOT EXISTS rpt_daily_product_sales (
    tenant_id INTEGER NOT NULL, branch_id INTEGER NOT NULL, sale_date TEXT NOT NULL,
    product_id INTEGER NOT NULL, qty INTEGER NOT NULL, revenue REAL NOT NULL,
    PRIMARY KEY (tenant_id, branch_id, sale_date, product_id)
  );
  CREATE INDEX IF NOT EXISTS idx_rdps_product ON rpt_daily_product_sales (tenant_id, sale_date, product_id);

  -- ===== ควบคุม pipeline =====
  CREATE TABLE IF NOT EXISTS aggregation_checkpoint (
    job_name TEXT PRIMARY KEY, watermark TEXT, last_run_at TEXT,
    last_status TEXT, rows_processed INTEGER DEFAULT 0, duration_ms INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS export_jobs (
    id TEXT PRIMARY KEY, tenant_id INTEGER NOT NULL, requested_by INTEGER NOT NULL,
    report_type TEXT NOT NULL, params TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('csv','xlsx','pdf')),
    status TEXT NOT NULL DEFAULT 'queued', file_key TEXT, row_count INTEGER,
    error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, finished_at TEXT, expires_at TEXT
  );
  `);
  const hasOld = db.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='export_jobs_old'").get();
  if (hasOld) db.exec('INSERT INTO export_jobs SELECT * FROM export_jobs_old; DROP TABLE export_jobs_old;');
}

module.exports = { openDb, initSchema };
