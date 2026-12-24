// สร้างข้อมูลจำลอง: ร้านกาแฟ 6 สาขา ย้อนหลัง 120 วัน
const { openDb } = require('./db');
const aggregate = require('./aggregate');
const { bkkDate, addDays, BKK_OFFSET_MS } = require('./util');

const TENANT = 1;
const BRANCHES = [
  ['สาขาสยาม', 1.4], ['สาขาเชียงใหม่', 1.0], ['สาขาขอนแก่น', 0.8],
  ['สาขาภูเก็ต', 1.1], ['สาขาหาดใหญ่', 0.7], ['สาขาระยอง', 0.6],
];
const PRODUCTS = [
  ['เอสเพรสโซ', 'กาแฟ', 55], ['อเมริกาโน่', 'กาแฟ', 60], ['ลาเต้ร้อน', 'กาแฟ', 75], ['ลาเต้เย็น', 'กาแฟ', 85],
  ['คาปูชิโน่', 'กาแฟ', 80], ['มอคค่า', 'กาแฟ', 90], ['โคลด์บรูว์', 'กาแฟ', 95], ['ชาไทยเย็น', 'ชา', 65],
  ['ชาเขียวมัทฉะ', 'ชา', 90], ['ชามะนาว', 'ชา', 60], ['โกโก้เย็น', 'เครื่องดื่มอื่น', 70], ['นมสดปั่น', 'เครื่องดื่มอื่น', 75],
  ['ครัวซองต์เนย', 'เบเกอรี่', 65], ['บราวนี่', 'เบเกอรี่', 70], ['ชีสเค้ก', 'เบเกอรี่', 120], ['มัฟฟินบลูเบอร์รี่', 'เบเกอรี่', 60],
  ['คุกกี้ช็อกโกแลต', 'เบเกอรี่', 45], ['แซนด์วิชทูน่า', 'อาหาร', 95], ['แซนด์วิชแฮมชีส', 'อาหาร', 90], ['ข้าวไข่ข้นกุ้ง', 'อาหาร', 135],
  ['สลัดไก่ย่าง', 'อาหาร', 110], ['เมล็ดกาแฟ 250g', 'สินค้า', 320], ['แก้วเก็บความเย็น', 'สินค้า', 450], ['ดริปแบ็ก 5 ซอง', 'สินค้า', 180],
];

function rnd(a, b) { return a + Math.random() * (b - a); }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function weightedProduct() {
  // เมนูกาแฟขายดีกว่าเมนูอื่น
  const r = Math.random();
  if (r < 0.5) return Math.floor(rnd(0, 7));
  if (r < 0.7) return Math.floor(rnd(7, 12));
  if (r < 0.88) return Math.floor(rnd(12, 17));
  if (r < 0.97) return Math.floor(rnd(17, 21));
  return Math.floor(rnd(21, 24));
}

function seed(db, { days = 120, base = 80 } = {}) {
  const now = new Date();
  const today = bkkDate(now);
  const nowLocalMin = Math.floor(((now.getTime() + BKK_OFFSET_MS) % 86400000) / 60000);

  const insBranch = db.prepare('INSERT OR REPLACE INTO branches (id, tenant_id, name) VALUES (?,?,?)');
  const insProd = db.prepare('INSERT OR REPLACE INTO products (id, tenant_id, name, category, price) VALUES (?,?,?,?,?)');
  const insOrder = db.prepare(`INSERT INTO orders (tenant_id, branch_id, status, total_amount, item_count, sale_date, created_at, updated_at)
                               VALUES (?,?,?,?,?,?,?,?)`);
  const insItem = db.prepare('INSERT INTO order_items (order_id, product_id, qty, unit_price) VALUES (?,?,?,?)');

  db.transaction(() => {
    BRANCHES.forEach(([name], i) => insBranch.run(i + 1, TENANT, name));
    PRODUCTS.forEach(([name, cat, price], i) => insProd.run(i + 1, TENANT, name, cat, price));

    for (let d = days - 1; d >= 0; d--) {
      const date = addDays(today, -d);
      const dow = new Date(date + 'T00:00:00Z').getUTCDay();
      const weekend = dow === 0 || dow === 6 ? 1.3 : 1;
      const trend = 1 + (days - d) / days * 0.18;
      const [y, m, dd] = date.split('-').map(Number);
      const dayStartUtc = Date.UTC(y, m - 1, dd) - BKK_OFFSET_MS;

      BRANCHES.forEach(([, weight], bi) => {
        const count = Math.round(base * weight * weekend * trend * rnd(0.8, 1.2));
        for (let k = 0; k < count; k++) {
          const maxMin = d === 0 ? Math.min(1260, nowLocalMin) : 1260;
          if (maxMin <= 420) continue;
          const minute = Math.floor(rnd(420, maxMin));
          const created = new Date(dayStartUtc + minute * 60000 + Math.floor(rnd(0, 59999)));
          const r = Math.random();
          const status = r < 0.93 ? 'paid' : r < 0.97 ? 'refunded' : 'cancelled';
          const lines = Math.ceil(rnd(0.01, 3.2));
          const items = []; let total = 0; let qtySum = 0;
          for (let l = 0; l < lines; l++) {
            const pi = weightedProduct(); const qty = Math.random() < 0.8 ? 1 : 2;
            items.push([pi + 1, qty, PRODUCTS[pi][2]]); total += qty * PRODUCTS[pi][2]; qtySum += qty;
          }
          const createdIso = created.toISOString();
          let updatedIso = createdIso;
          if (status !== 'paid') updatedIso = new Date(Math.min(now.getTime(), created.getTime() + rnd(1, 30) * 3600000)).toISOString();
          const oid = insOrder.run(TENANT, bi + 1, status, total, qtySum, date, createdIso, updatedIso).lastInsertRowid;
          for (const [pid, qty, price] of items) insItem.run(oid, pid, qty, price);
        }
      });
    }
  })();
  aggregate.runFull(db);
}

module.exports = { seed, TENANT };

if (require.main === module) {
  const fs = require('fs'); const path = require('path');
  const file = path.join(__dirname, '..', 'data', 'app.db');
  if (process.argv.includes('--reset')) for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
  const db = openDb();
  const t0 = Date.now();
  seed(db);
  console.log(`seed เสร็จใน ${Date.now() - t0} ms — orders: ${db.prepare('SELECT COUNT(*) c FROM orders').get().c}`);
}
