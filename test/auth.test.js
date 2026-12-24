const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

test('login, สิทธิ์ตามบทบาท และรายงาน', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpt-'));
  const port = 3900 + Math.floor(Math.random() * 90);
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: port, DB_FILE: path.join(dir, 'a.db'), ADMIN_PASSWORD: 'admin-test-123' },
  });
  t.after(() => { srv.kill(); });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 200; i++) {
    try { await fetch(base + '/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const call = async (url, { cookie, body } = {}) => {
    const res = await fetch(base + url, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { ...(body && { 'content-type': 'application/json' }), ...(cookie && { cookie }) },
    });
    return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const login = (username, password) => call('/api/login', { body: { username, password } });

  assert.strictEqual((await call('/api/meta')).status, 401);
  assert.strictEqual((await login('admin', 'wrong-password')).status, 401);
  const admin = (await login('admin', 'admin-test-123')).cookie;
  for (const u of [{ username: 'boss', role: 'manager', branchId: 2 }, { username: 'guest', role: 'viewer' }])
    assert.strictEqual((await call('/api/users', { cookie: admin, body: { ...u, password: 'password123' } })).status, 201);

  const boss = (await login('boss', 'password123')).cookie;
  const guest = (await login('guest', 'password123')).cookie;
  assert.deepStrictEqual((await call('/api/reports/day', { cookie: boss })).data.rows.map((r) => r.id), [2]);
  assert.strictEqual((await call('/api/reports/summary?branch_id=1', { cookie: boss })).status, 403);
  assert.strictEqual((await call('/api/users', { cookie: boss })).status, 403);
  const cmp = (await call('/api/reports/compare', { cookie: guest })).data;
  assert.strictEqual(cmp.branches.length, 6);
  assert.strictEqual(cmp.daily.length, 30);
  assert.strictEqual((await call('/api/exports', { cookie: guest })).status, 403);
  assert.strictEqual((await call('/api/admin/aggregate', { cookie: guest, body: {} })).status, 403);

  const job = await call('/api/exports', { cookie: admin, body: { report_type: 'branch_comparison', format: 'pdf' } });
  assert.strictEqual(job.status, 202);
  assert.strictEqual((await call('/api/exports', { cookie: boss })).data.length, 0);

  const users = (await call('/api/users', { cookie: admin })).data;
  await call(`/api/users/${users.find((u) => u.username === 'guest').id}/active`, { cookie: admin, body: { active: false } });
  assert.strictEqual((await call('/api/meta', { cookie: guest })).status, 401);
  await call('/api/logout', { cookie: admin, body: {} });
  assert.strictEqual((await call('/api/meta', { cookie: admin })).status, 401);
});
