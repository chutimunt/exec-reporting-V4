// Migration ที่ rollback ได้, Idempotency, Metrics และการใช้ทรัพยากรรายสาขา
const crypto = require('crypto');
const MIGRATIONS = [
  { id: 1, up: 'CREATE TABLE idempotency (user_id INTEGER, key TEXT, hash TEXT, response TEXT, PRIMARY KEY (user_id, key))', down: 'DROP TABLE idempotency' },
  { id: 2, up: 'CREATE INDEX idx_orders_recent ON orders (tenant_id, updated_at)', down: 'DROP INDEX idx_orders_recent' },
  { id: 3, up: 'CREATE TABLE usage_daily (day TEXT, branch_id INTEGER, requests REAL, ms REAL, PRIMARY KEY (day, branch_id))', down: 'DROP TABLE usage_daily' },
];
const table = (db) => db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY)');
function migrateUp(db) {
  table(db);
  for (const m of MIGRATIONS) db.transaction(() => {
    if (db.prepare('SELECT 1 x FROM schema_migrations WHERE id=?').get(m.id)) return;
    db.exec(m.up); db.prepare('INSERT INTO schema_migrations VALUES (?)').run(m.id);
  })();
}
function migrateDown(db) {
  table(db);
  const last = db.prepare('SELECT MAX(id) id FROM schema_migrations').get().id;
  const m = MIGRATIONS.find((x) => x.id === last);
  if (m) db.transaction(() => { db.exec(m.down); db.prepare('DELETE FROM schema_migrations WHERE id=?').run(m.id); })();
  return m?.id;
}

// คำขอซ้ำ (กดสองครั้ง / เน็ตหลุดแล้วส่งใหม่) ได้ผลเดิม ไม่บันทึกซ้ำ — ต้องเรียกใน handler แบบ synchronous
function idempotent(db, userId, key, body, work) {
  if (!key || key.length > 80) throw Object.assign(new Error('ต้องมี Idempotency-Key'), { status: 400 });
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return db.transaction(() => {
    const old = db.prepare('SELECT hash, response FROM idempotency WHERE user_id=? AND key=?').get(userId, key);
    if (old && old.hash !== hash) throw Object.assign(new Error('Idempotency-Key นี้ใช้กับข้อมูลอื่นแล้ว'), { status: 409 });
    if (old) return JSON.parse(old.response);
    const out = work();
    db.prepare('INSERT INTO idempotency VALUES (?,?,?,?)').run(userId, key, hash, JSON.stringify(out));
    return out;
  })();
}

const totals = { requests: 0, errors: 0, ms: 0, since: new Date().toISOString() };
const track = (db) => (req, res, next) => {
  const t0 = performance.now();
  res.on('finish', () => {
    const ms = performance.now() - t0;
    totals.requests++; totals.ms += ms; if (res.statusCode >= 500) totals.errors++;
    const ids = req.user?.branchIds;
    if (!ids?.length) return;
    // คำขอที่ครอบคลุมหลายสาขาหารต้นทุนเท่า ๆ กัน
    const ins = db.prepare(`INSERT INTO usage_daily VALUES (?,?,?,?) ON CONFLICT(day, branch_id)
      DO UPDATE SET requests=requests+excluded.requests, ms=ms+excluded.ms`);
    try { for (const id of ids) ins.run(new Date().toISOString().slice(0, 10), id, 1 / ids.length, ms / ids.length); }
    catch { /* สถิติพังต้องไม่กระทบระบบหลัก */ }
  });
  next();
};
const usage = (db, tenantId) => ({
  metrics: { ...totals, avgMs: totals.requests ? totals.ms / totals.requests : 0 },
  branches: db.prepare(`SELECT b.name,
      (SELECT COUNT(*) FROM orders o WHERE o.tenant_id=b.tenant_id AND o.branch_id=b.id) orders,
      (SELECT COALESCE(SUM(requests),0) FROM usage_daily u WHERE u.branch_id=b.id) requests,
      (SELECT COALESCE(SUM(ms),0) FROM usage_daily u WHERE u.branch_id=b.id) ms
    FROM branches b WHERE b.tenant_id=? ORDER BY b.id`).all(tenantId),
});

module.exports = { migrateUp, migrateDown, idempotent, track, usage };

if (require.main === module) {
  const id = migrateDown(require('./db').openDb(process.env.DB_FILE));
  console.log(id ? `rollback migration ${id} แล้ว` : 'ไม่มี migration ให้ rollback');
}
