// ลืมรหัส admin: npm run reset-admin
const crypto = require('crypto');
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { TENANT } = require('./seed');

(async () => {
  const db = openDb(process.env.DB_FILE);
  const auth = createAuth(db, TENANT);
  const password = crypto.randomBytes(9).toString('base64url');
  const admin = db.prepare("SELECT id FROM users WHERE username='admin'").get();
  if (admin) { await auth.setPassword(admin.id, password); auth.setActive(admin.id, true); }
  else await auth.createUser({ username: 'admin', password, role: 'admin' });
  console.log(`ผู้ใช้: admin\nรหัสผ่านใหม่: ${password}`);
})();
