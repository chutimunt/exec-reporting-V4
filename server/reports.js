// Report queries — อ่านจากตารางสรุปเท่านั้น ห้ามแตะตารางธุรกรรม
const { addDays, diffDays, bkkDate } = require('./util');

const marks = (ids) => ids.map(() => '?').join(',');

function totals(db, scope, from, to) {
  const r = db.prepare(`
    SELECT COALESCE(SUM(total_sales),0) sales, COALESCE(SUM(total_orders),0) orders,
           COALESCE(SUM(total_items),0) items, COALESCE(SUM(total_refund),0) refund
    FROM rpt_daily_branch_sales
    WHERE tenant_id=? AND branch_id IN (${marks(scope.branchIds)}) AND sale_date BETWEEN ? AND ?`)
    .get(scope.tenantId, ...scope.branchIds, from, to);
  r.avgTicket = r.orders ? r.sales / r.orders : 0;
  return r;
}

function previousRange(from, to) {
  const n = diffDays(from, to) + 1;
  const prevTo = addDays(from, -1);
  return { from: addDays(prevTo, -(n - 1)), to: prevTo };
}

function summary(db, scope, from, to) {
  const prev = previousRange(from, to);
  return { range: { from, to }, previousRange: prev, current: totals(db, scope, from, to), previous: totals(db, scope, prev.from, prev.to) };
}

function daily(db, scope, from, to) {
  const rows = db.prepare(`
    SELECT sale_date date, SUM(total_sales) sales, SUM(total_orders) orders
    FROM rpt_daily_branch_sales
    WHERE tenant_id=? AND branch_id IN (${marks(scope.branchIds)}) AND sale_date BETWEEN ? AND ?
    GROUP BY sale_date ORDER BY sale_date`).all(scope.tenantId, ...scope.branchIds, from, to);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(byDate.get(d) || { date: d, sales: 0, orders: 0 });
  return out;
}

function branches(db, scope, from, to) {
  const prev = previousRange(from, to);
  const q = (f, t) => db.prepare(`
    SELECT b.id, b.name, COALESCE(SUM(r.total_sales),0) sales, COALESCE(SUM(r.total_orders),0) orders,
           COALESCE(SUM(r.total_refund),0) refund
    FROM branches b
    LEFT JOIN rpt_daily_branch_sales r ON r.tenant_id=b.tenant_id AND r.branch_id=b.id AND r.sale_date BETWEEN ? AND ?
    WHERE b.tenant_id=? AND b.id IN (${marks(scope.branchIds)})
    GROUP BY b.id ORDER BY sales DESC`).all(f, t, scope.tenantId, ...scope.branchIds);
  const cur = q(from, to);
  const prevMap = new Map(q(prev.from, prev.to).map((r) => [r.id, r.sales]));
  return cur.map((r) => ({ ...r, avgTicket: r.orders ? r.sales / r.orders : 0, prevSales: prevMap.get(r.id) || 0 }));
}

function topProducts(db, scope, from, to, limit = 8) {
  return db.prepare(`
    SELECT p.id, p.name, p.category, SUM(d.qty) qty, SUM(d.revenue) revenue
    FROM rpt_daily_product_sales d JOIN products p ON p.id=d.product_id
    WHERE d.tenant_id=? AND d.branch_id IN (${marks(scope.branchIds)}) AND d.sale_date BETWEEN ? AND ?
    GROUP BY p.id ORDER BY revenue DESC LIMIT ?`).all(scope.tenantId, ...scope.branchIds, from, to, limit);
}

// ยอดของวันที่เลือก รายสาขา เทียบเมื่อวาน และวันเดียวกันของสัปดาห์ก่อน
function day(db, scope, date) {
  const on = (d) => new Map(branches(db, scope, d, d).map((r) => [r.id, r]));
  const cur = on(date), yesterday = on(addDays(date, -1)), week = on(addDays(date, -7));
  const rows = [...cur.values()].map((r) => ({
    id: r.id, name: r.name, sales: r.sales, orders: r.orders, avgTicket: r.avgTicket, refund: r.refund,
    yesterday: yesterday.get(r.id).sales, lastWeek: week.get(r.id).sales,
  }));
  return { date, partial: date === bkkDate(), rows };
}

// สรุปเปรียบเทียบสาขาในช่วงวันที่ + ยอดรายวันแยกสาขา
function compare(db, scope, from, to) {
  const prev = previousRange(from, to);
  const n = diffDays(from, to) + 1;
  const first = db.prepare('SELECT MIN(sale_date) d FROM rpt_daily_branch_sales WHERE tenant_id=?').get(scope.tenantId).d;
  const comparable = !!first && prev.from >= first; // ช่วงก่อนหน้ามีข้อมูลครบหรือไม่
  const cells = db.prepare(`
    SELECT sale_date date, branch_id id, total_sales sales FROM rpt_daily_branch_sales
    WHERE tenant_id=? AND branch_id IN (${marks(scope.branchIds)}) AND sale_date BETWEEN ? AND ?`)
    .all(scope.tenantId, ...scope.branchIds, from, to);
  const sales = new Map(cells.map((c) => [`${c.date}|${c.id}`, c.sales]));
  const list = branches(db, scope, from, to);
  const total = list.reduce((s, r) => s + r.sales, 0);
  const dates = [];
  for (let d = to; d >= from; d = addDays(d, -1)) dates.push(d);
  return {
    range: { from, to }, previousRange: prev, total, includesToday: to >= bkkDate(),
    branches: list.map((r) => ({
      ...r, perDay: r.sales / n, share: total ? r.sales / total : 0,
      growth: comparable && r.prevSales ? (r.sales - r.prevSales) / r.prevSales : null,
      refundRate: r.sales + r.refund ? r.refund / (r.sales + r.refund) : 0,
    })),
    daily: dates.map((date) => ({ date, sales: Object.fromEntries(list.map((r) => [r.id, sales.get(`${date}|${r.id}`) || 0])) })),
  };
}

module.exports = { day, compare, summary, daily, branches, topProducts, marks };
