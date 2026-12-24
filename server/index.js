const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { openDb } = require('./db');
const { seed, TENANT } = require('./seed');
const aggregate = require('./aggregate');
const reports = require('./reports');
const { createExporter } = require('./exporter');
const cache = require('./cache');
const os = require('os');
const { createAuth } = require('./auth');
const { createEntry } = require('./entry');
const { track } = require('./ops');
const { bkkDate, addDays, diffDays, isDate, log, BKK_OFFSET_MS } = require('./util');

const PORT = process.env.PORT || 3000;
const AGG_INTERVAL_SEC = Number(process.env.AGG_INTERVAL_SEC || 60);
const MAX_RANGE_DAYS = 366;
const CACHE_TTL_MS = 60_000;

const db = openDb(process.env.DB_FILE);
if (db.prepare('SELECT COUNT(*) c FROM branches').get().c === 0) {
  console.log('ยังไม่มีข้อมูล กำลังสร้างข้อมูลจำลอง (ครั้งแรกใช้เวลาไม่กี่วินาที)...');
  seed(db);
}
const exporter = createExporter(db);
const auth = createAuth(db, TENANT);
const entry = createEntry(db, TENANT);
const app = express();
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

// ---------- Observability: correlation id + structured request log ----------
app.use((req, res, next) => {
  req.id = req.get('x-correlation-id') || crypto.randomUUID();
  res.set('x-correlation-id', req.id);
  res.set('x-content-type-options', 'nosniff');
  const t0 = Date.now();
  res.on('finish', () => {
    if (req.path.startsWith('/api')) log({ level: 'info', id: req.id, method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - t0 });
  });
  next();
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/ready', (_req, res) => {
  try { db.prepare('SELECT 1').get(); res.json({ status: 'ready' }); }
  catch { res.status(503).json({ status: 'db unavailable' }); }
});

// ---------- Auth/RBAC ----------
const allow = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'ไม่มีสิทธิ์ใช้งานส่วนนี้' });
const execOnly = allow('admin', 'executive');
const adminOnly = allow('admin');
const canExport = allow('admin', 'executive', 'manager');
const seesAll = (u) => u.role === 'admin' || u.role === 'executive';
const awrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// ---------- Validation ----------
function parseRange(q) {
  const today = bkkDate();
  const to = q.to ?? today;
  const from = q.from ?? addDays(to, -29);
  if (!isDate(from) || !isDate(to)) throw Object.assign(new Error('รูปแบบวันที่ต้องเป็น YYYY-MM-DD'), { status: 400 });
  if (from > to) throw Object.assign(new Error('from ต้องไม่มากกว่า to'), { status: 400 });
  if (diffDays(from, to) + 1 > MAX_RANGE_DAYS) throw Object.assign(new Error(`เลือกช่วงวันที่ได้ไม่เกิน ${MAX_RANGE_DAYS} วัน`), { status: 400 });
  return { from, to };
}
function scopeFrom(req) {
  const q = req.query.branch_id;
  if (q === undefined || q === '') return { tenantId: req.user.tenantId, branchIds: req.user.branchIds };
  const b = Number(q);
  if (!req.user.branchIds.includes(b)) throw Object.assign(new Error('ไม่มีสิทธิ์เข้าถึงสาขานี้'), { status: 403 });
  return { tenantId: req.user.tenantId, branchIds: [b] };
}
const wrap = (fn) => (req, res, next) => { try { fn(req, res, next); } catch (e) { next(e); } };

// ---------- Report APIs (อ่านจากตารางสรุป + cache) ----------
function cached(handler) {
  return wrap((req, res) => {
    const key = `${req.user.role}:${req.user.branchIds.join(',')}:${req.path}:${JSON.stringify(req.query)}`;
    const hit = cache.get(key);
    if (hit) { res.set('x-cache', 'HIT'); return res.json(hit); }
    const data = handler(req);
    cache.set(key, data, CACHE_TTL_MS);
    res.set('x-cache', 'MISS');
    res.json(data);
  });
}

// คำขอที่แก้ข้อมูลต้องเป็น JSON เท่านั้น (ร่วมกับ cookie SameSite=Strict ป้องกัน CSRF)
app.use('/api', (req, res, next) =>
  req.method === 'GET' || req.is('application/json') ? next() : res.status(415).json({ error: 'ต้องส่งข้อมูลแบบ JSON' }));
app.use('/api', (_req, res, next) => { res.set('cache-control', 'no-store'); next(); });

app.post('/api/login', awrap(async (req, res) => res.json(await auth.login(req, res, req.body?.username, req.body?.password))));
app.post('/api/logout', (req, res) => { auth.logout(req, res); res.json({ ok: true }); });
// ลิงก์ดาวน์โหลดใช้ลายเซ็น (signed URL) แทน session
app.get('/api/exports/:id/download', (req, res) => {
  const f = exporter.verifyDownload(req.params.id, req.query.exp, req.query.sig);
  if (!f) return res.status(403).json({ error: 'ลิงก์ไม่ถูกต้องหรือหมดอายุ' });
  res.download(f.file, f.name);
});

const api = express.Router();
api.use(auth.require);
api.use(track(db));

api.get('/meta', wrap((req, res) => {
  const branches = db.prepare('SELECT id, name FROM branches WHERE tenant_id=? AND deleted_at IS NULL ORDER BY id').all(TENANT);
  res.json({ today: bkkDate(), user: { id: req.user.id, username: req.user.username, role: req.user.role, roleLabel: auth.ROLES[req.user.role] },
    roles: auth.ROLES, branches: branches.filter((b) => req.user.branchIds.includes(b.id)),
    reportTypes: Object.entries(exporter.REPORTS).map(([id, r]) => ({ id, label: r.label })),
    formats: Object.entries(exporter.FORMATS).map(([id, label]) => ({ id, label })) });
}));
api.post('/me/password', awrap(async (req, res) => {
  await auth.changePassword(req, res, req.body?.current, req.body?.next);
  res.json({ ok: true });
}));

// ---------- จัดการผู้ใช้ (เฉพาะ admin) ----------
api.get('/users', adminOnly, wrap((_req, res) => res.json(auth.listUsers())));
api.post('/users', adminOnly, awrap(async (req, res) => res.status(201).json(await auth.createUser(req.body || {}))));
api.post('/users/:id/password', adminOnly, awrap(async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'เปลี่ยนรหัสของตัวเองที่เมนู “เปลี่ยนรหัสผ่าน”' });
  await auth.setPassword(id, req.body?.password);
  res.json({ ok: true });
}));
api.post('/users/:id/active', adminOnly, wrap((req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'ปิดบัญชีของตัวเองไม่ได้' });
  auth.setActive(id, req.body?.active === true);
  res.json({ ok: true });
}));

api.get('/reports/summary', cached((req) => { const { from, to } = parseRange(req.query); return reports.summary(db, scopeFrom(req), from, to); }));
api.get('/reports/daily', cached((req) => { const { from, to } = parseRange(req.query); return reports.daily(db, scopeFrom(req), from, to); }));
api.get('/reports/branches', cached((req) => { const { from, to } = parseRange(req.query); return reports.branches(db, { tenantId: req.user.tenantId, branchIds: req.user.branchIds }, from, to); }));
api.get('/reports/day', cached((req) => {
  const date = req.query.date || bkkDate();
  if (!isDate(date) || date > bkkDate()) throw Object.assign(new Error('เลือกวันที่ไม่ถูกต้อง'), { status: 400 });
  return reports.day(db, { tenantId: req.user.tenantId, branchIds: req.user.branchIds }, date);
}));
api.get('/reports/compare', cached((req) => {
  const { from, to } = parseRange(req.query);
  return reports.compare(db, { tenantId: req.user.tenantId, branchIds: req.user.branchIds }, from, to);
}));
api.get('/reports/top-products', cached((req) => {
  const { from, to } = parseRange(req.query);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 8, 1), 50);
  return reports.topProducts(db, scopeFrom(req), from, to, limit);
}));

// ---------- Pipeline control (เฉพาะผู้บริหาร) ----------
api.get('/pipeline/status', execOnly, wrap((_req, res) => res.json(aggregate.status(db))));
api.post('/admin/aggregate', execOnly, wrap((_req, res) => res.json(aggregate.runIncremental(db))));
api.post('/admin/reconcile', execOnly, wrap((req, res) => res.json(aggregate.reconcile(db, { fix: req.body?.fix === true }))));
api.post('/admin/simulate', execOnly, wrap((req, res) => {
  if (entry.isReal()) return res.status(409).json({ error: 'ระบบใช้ข้อมูลจริงแล้ว ปิดการจำลองออเดอร์' });
  // จำลองระบบขายหน้าร้าน: เพิ่มออเดอร์วันนี้ + คืนเงินออเดอร์เมื่อวาน (เพื่อเดโม reconcile)
  const n = Math.min(Math.max(parseInt(req.body?.orders, 10) || 25, 1), 500);
  const now = new Date(); const iso = now.toISOString(); const today = bkkDate(now);
  const prods = db.prepare('SELECT id, price FROM products WHERE active=1').all();
  const insO = db.prepare(`INSERT INTO orders (tenant_id, branch_id, status, total_amount, item_count, sale_date, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`);
  const insI = db.prepare('INSERT INTO order_items (order_id, product_id, qty, unit_price) VALUES (?,?,?,?)');
  let revenue = 0;
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const branch = req.user.branchIds[Math.floor(Math.random() * req.user.branchIds.length)];
      const lines = 1 + Math.floor(Math.random() * 3); let total = 0, qty = 0; const items = [];
      for (let l = 0; l < lines; l++) { const p = prods[Math.floor(Math.random() * prods.length)]; items.push([p.id, 1, p.price]); total += p.price; qty++; }
      const oid = insO.run(TENANT, branch, 'paid', total, qty, today, iso, iso).lastInsertRowid;
      items.forEach(([pid, q, price]) => insI.run(oid, pid, q, price));
      revenue += total;
    }
    const y = addDays(today, -1);
    const refunds = db.prepare("SELECT id FROM orders WHERE sale_date=? AND status='paid' ORDER BY RANDOM() LIMIT 3").all(y);
    refunds.forEach((r) => db.prepare("UPDATE orders SET status='refunded', updated_at=? WHERE id=?").run(iso, r.id));
    req._refunds = refunds.length;
  })();
  res.json({ inserted: n, revenue, refundedYesterday: req._refunds });
}));

// ---------- Export APIs ----------
const hits = new Map();
function exportLimiter(req, res, next) {
  const k = req.ip; const now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < 60_000);
  if (arr.length >= 10) return res.status(429).json({ error: 'ส่งคำขอบ่อยเกินไป ลองใหม่ในอีกสักครู่' });
  arr.push(now); hits.set(k, arr); next();
}
api.post('/exports', canExport, exportLimiter, wrap((req, res) => {
  const { report_type, branch_id, format } = req.body || {};
  const { from, to } = parseRange(req.body || {});
  const scope = scopeFrom({ ...req, query: { branch_id } });
  const job = exporter.create({ tenantId: req.user.tenantId, userId: req.user.id, reportType: report_type, format: format || 'csv',
    params: { from, to, branchIds: scope.branchIds } });
  res.status(202).json(job);
}));
// ผู้จัดการสาขาเห็นเฉพาะไฟล์ที่ตัวเองสร้าง
const owner = (u) => (seesAll(u) ? undefined : u.id);
api.get('/exports', canExport, wrap((req, res) => res.json(exporter.list(req.user.tenantId, owner(req.user)))));
api.get('/exports/:id', canExport, wrap((req, res) => {
  const job = exporter.get(req.params.id, req.user.tenantId, owner(req.user));
  job ? res.json(job) : res.status(404).json({ error: 'ไม่พบงานส่งออก' });
}));
api.use(entry.router);
app.use('/api', api);

app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- Error handler ----------
app.use((err, req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) log({ level: 'error', id: req.id, error: err.message, stack: err.stack });
  res.status(status).json({ error: status >= 500 ? 'เกิดข้อผิดพลาดภายในระบบ' : err.message, correlation_id: req.id });
});

// ---------- Scheduler ----------
setInterval(() => { try { aggregate.runIncremental(db); } catch { /* บันทึกใน checkpoint แล้ว */ } }, AGG_INTERVAL_SEC * 1000).unref();
let lastReconcileDay = null;
setInterval(() => { // reconcile ทุกคืนเวลา 02:00 (เวลาไทย)
  const local = new Date(Date.now() + BKK_OFFSET_MS);
  const day = local.toISOString().slice(0, 10);
  if (local.getUTCHours() === 2 && lastReconcileDay !== day) {
    lastReconcileDay = day;
    const r = aggregate.reconcile(db, { fix: true });
    log({ level: r.mismatches ? 'warn' : 'info', job: 'nightly_reconcile', ...r });
  }
  exporter.cleanup();
}, 10 * 60 * 1000).unref();


auth.ensureAdmin().then(async (password) => {
  const resetPassword = process.env.ADMIN_RESET_PASSWORD;

  if (resetPassword) {
    if (resetPassword.length < 12) {
      throw new Error('Admin password must be at least 12 characters');
    }

    const admin = db.prepare(
      "SELECT id FROM users WHERE username='admin'"
    ).get();

    if (admin) {
      await auth.setPassword(admin.id, resetPassword);
      auth.setActive(admin.id, true);
    } else {
      await auth.createUser({
        username: 'admin',
        password: resetPassword,
        role: 'admin'
      });
    }

    password = null;
    console.log('Admin password reset successfully');
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    aggregate.runIncremental(db);

    console.log(`Server running on port ${PORT}`);

    if (password) {
      console.log('Admin account created');
    }
  });

  server.requestTimeout = 30_000;

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}).catch((err) => {
  console.error('Startup error:', err.message);
  process.exit(1);
});
