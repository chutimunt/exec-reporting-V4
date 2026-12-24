// Login / Session / จัดการผู้ใช้ — รหัสผ่านเก็บเป็น scrypt hash, session เก็บเฉพาะ hash ของ token
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const SESSION_MS = 12 * 3600 * 1000;
const COOKIE = 'sid';
const ROLES = { admin: 'ผู้ดูแลระบบ', executive: 'ผู้บริหาร', manager: 'ผู้จัดการสาขา', viewer: 'ผู้ชม (ดูอย่างเดียว)' };

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const fail = (status, msg) => Object.assign(new Error(msg), { status });

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}
function assertPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 128) throw fail(400, 'รหัสผ่านต้องยาว 8–128 ตัวอักษร');
}

function createAuth(db, tenantId) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id INTEGER NOT NULL,
    username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','executive','manager','viewer')),
    branch_id INTEGER, active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );`);

  const branchIds = () => db.prepare('SELECT id FROM branches WHERE tenant_id=? AND deleted_at IS NULL').all(tenantId).map((r) => r.id);
  const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, roleLabel: ROLES[u.role], branchId: u.branch_id, active: !!u.active });
  const byId = (id) => db.prepare('SELECT * FROM users WHERE id=? AND tenant_id=?').get(id, tenantId);
  const dropSessions = (userId) => db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
  const dummy = hashPassword(crypto.randomUUID()); // ใช้เวลาตรวจเท่ากันแม้ไม่มีชื่อผู้ใช้นี้

  // จำกัดการเดารหัส: ผิดเกิน 5 ครั้งต่อ IP+ชื่อ หรือ 30 ครั้งต่อ IP ใน 15 นาที
  const fails = new Map();
  const recent = (k) => (fails.get(k) || []).filter((t) => Date.now() - t < 15 * 60_000);

  async function createUser({ username, password, role, branchId }) {
    const name = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(name)) throw fail(400, 'ชื่อผู้ใช้ใช้ a-z 0-9 . _ - ยาว 3–32 ตัว');
    assertPassword(password);
    if (!ROLES[role]) throw fail(400, 'สิทธิ์ไม่ถูกต้อง');
    let branch = null;
    if (role === 'manager' || (role === 'viewer' && branchId)) {
      branch = Number(branchId);
      if (!branchIds().includes(branch)) throw fail(400, 'กรุณาเลือกสาขา');
    }
    const hash = await hashPassword(password);
    if (db.prepare('SELECT 1 x FROM users WHERE username=?').get(name)) throw fail(409, 'มีชื่อผู้ใช้นี้แล้ว');
    const id = db.prepare('INSERT INTO users (tenant_id, username, password_hash, role, branch_id) VALUES (?,?,?,?,?)')
      .run(tenantId, name, hash, role, branch).lastInsertRowid;
    return publicUser(byId(Number(id)));
  }

  async function setPassword(id, password) {
    assertPassword(password);
    if (!byId(id)) throw fail(404, 'ไม่พบผู้ใช้');
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await hashPassword(password), id);
    dropSessions(id);
  }

  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), userId, Date.now() + SESSION_MS);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: process.env.COOKIE_SECURE === '1', maxAge: SESSION_MS, path: '/' });
  }
  const readToken = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];

  return {
    ROLES, createUser, setPassword, publicUser,

    async login(req, res, username, password) {
      const name = String(username || '').trim().toLowerCase();
      const keys = [[`${req.ip}|${name}`, 5], [req.ip, 30]];
      if (keys.some(([k, max]) => recent(k).length >= max)) throw fail(429, 'ลองผิดหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่');
      // นับไว้ก่อนตรวจ กันการยิงพร้อมกันหลายคำขอ
      keys.forEach(([k]) => fails.set(k, [...recent(k), Date.now()]));
      const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(name);
      const ok = await checkPassword(String(password || '').slice(0, 128), u ? u.password_hash : await dummy);
      if (!u || !ok) throw fail(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
      keys.forEach(([k]) => fails.delete(k));
      startSession(res, u.id);
      return publicUser(u);
    },

    logout(req, res) {
      const t = readToken(req);
      if (t) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(t));
      res.clearCookie(COOKIE, { path: '/' });
    },

    async changePassword(req, res, current, next) {
      if (!(await checkPassword(String(current || '').slice(0, 128), byId(req.user.id).password_hash))) throw fail(400, 'รหัสผ่านเดิมไม่ถูกต้อง');
      await setPassword(req.user.id, next);
      startSession(res, req.user.id);
    },

    // middleware: อ่านผู้ใช้จาก session ทุกครั้ง จึงปิดบัญชี/เปลี่ยนสิทธิ์แล้วมีผลทันที
    require(req, res, next) {
      const t = readToken(req);
      const u = t && db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=? AND s.expires_at>? AND u.active=1 AND u.tenant_id=?`).get(sha(t), Date.now(), tenantId);
      if (!u) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ' });
      req.user = { id: u.id, username: u.username, role: u.role, tenantId, branchIds: u.branch_id ? [u.branch_id] : branchIds() };
      next();
    },

    listUsers: () => db.prepare('SELECT * FROM users WHERE tenant_id=? ORDER BY id').all(tenantId).map(publicUser),
    setActive(id, active) {
      if (!byId(id)) throw fail(404, 'ไม่พบผู้ใช้');
      db.prepare('UPDATE users SET active=? WHERE id=?').run(active ? 1 : 0, id);
      if (!active) dropSessions(id);
    },

    // สร้างบัญชี admin ครั้งแรก
    async ensureAdmin() {
      if (db.prepare('SELECT COUNT(*) c FROM users').get().c) return null;
      const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
      await createUser({ username: 'admin', password, role: 'admin' });
      return password;
    },
  };
}

module.exports = { createAuth, ROLES };
