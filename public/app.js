const $ = (s, el = document) => el.querySelector(s);
const state = { days: 30, branch: '', date: '', meta: null };
const nf = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 0 });
const baht = (n) => '฿' + nf.format(Math.round(n));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const shortDate = (s) => new Date(s + 'T00:00:00Z').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const clock = (iso) => new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function api(path, opts = {}) {
  const res = await fetch(path, { signal: AbortSignal.timeout(15_000), ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') {
    if (state.meta) location.reload(); else showLogin();
  }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
const role = () => state.meta.user.role;
const isExec = () => role() === 'admin' || role() === 'executive';
const range = () => ({ to: state.meta.today, from: addDays(state.meta.today, -(state.days - 1)) });
const qs = (extra = {}) => new URLSearchParams({ ...range(), ...(state.branch ? { branch_id: state.branch } : {}), ...extra }).toString();

function delta(cur, prev) {
  if (!prev) return '<span>ยังไม่มีช่วงก่อนหน้าให้เทียบ</span>';
  const p = (cur - prev) / prev * 100;
  const cls = p >= 0 ? 'up' : 'down';
  return `<span class="${cls}">${p >= 0 ? '+' : '−'}${Math.abs(p).toFixed(1)}%</span> เทียบช่วงก่อนหน้า`;
}

/* ---------- KPI ---------- */
function renderKpis({ current: c, previous: p }) {
  const items = [
    ['ยอดขายรวม', baht(c.sales), delta(c.sales, p.sales)],
    ['จำนวนออเดอร์', nf.format(c.orders), delta(c.orders, p.orders)],
    ['เฉลี่ยต่อบิล', baht(c.avgTicket), delta(c.avgTicket, p.avgTicket)],
    ['ยอดคืนเงิน', baht(c.refund), `คิดเป็น ${c.sales ? (c.refund / c.sales * 100).toFixed(1) : '0.0'}% ของยอดขาย`],
  ];
  $('#kpis').innerHTML = items.map(([l, v, d]) => `<div class="kpi"><div class="label">${l}</div><div class="value">${v}</div><div class="delta">${d}</div></div>`).join('');
}

/* ---------- Chart (SVG เขียนเอง ไม่พึ่งไลบรารี) ---------- */
function niceMax(v) {
  const pow = 10 ** Math.floor(Math.log10(v || 1));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * pow >= v) return m * pow;
  return v;
}
function renderChart(rows) {
  const W = 960, H = 300, m = { l: 62, r: 8, t: 10, b: 26 };
  const max = niceMax(Math.max(...rows.map((r) => r.sales), 1));
  const iw = W - m.l - m.r, ih = H - m.t - m.b, step = iw / rows.length, bw = Math.max(step * 0.7, 1.5);
  const y = (v) => m.t + ih - (v / max) * ih;
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const v = max / 4 * i;
    g += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end">${v >= 1e6 ? (v / 1e6).toFixed(1) + ' ล้าน' : nf.format(v / 1000) + 'k'}</text>`;
  }
  const every = Math.ceil(rows.length / 10);
  let bars = '';
  rows.forEach((r, i) => {
    const x = m.l + i * step + (step - bw) / 2;
    const isToday = r.date === state.meta.today;
    bars += `<g data-i="${i}"><rect class="hit" x="${m.l + i * step}" y="${m.t}" width="${step}" height="${ih}"/>` +
      `<rect class="bar${isToday ? ' today' : ''}" x="${x}" y="${y(r.sales)}" width="${bw}" height="${Math.max(ih - (y(r.sales) - m.t), 0)}"/></g>`;
    if (i % every === 0) bars += `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${shortDate(r.date)}</text>`;
  });
  $('#chart').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="กราฟแท่งยอดขายรายวัน">
    <defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--amber-wash)"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--amber)" stroke-width="2"/></pattern></defs>
    ${g}${bars}</svg>`;
  const tip = $('#tip');
  $('#chart').onmousemove = (e) => {
    const gEl = e.target.closest('g[data-i]');
    if (!gEl) { tip.hidden = true; return; }
    const r = rows[+gEl.dataset.i];
    tip.innerHTML = `<b>${shortDate(r.date)}</b>${r.date === state.meta.today ? ' (วันนี้ ยังไม่ปิดวัน)' : ''}<br>${baht(r.sales)} จาก ${nf.format(r.orders)} ออเดอร์`;
    tip.hidden = false; tip.style.left = Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = e.clientY + 14 + 'px';
  };
  $('#chart').onmouseleave = () => { tip.hidden = true; };
  $('#chartNote').innerHTML = 'แถบลายเฉียงคือวันนี้ ตัวเลขยังเพิ่มขึ้นได้จนกว่าจะปิดวัน';
}

/* ---------- สินค้า ---------- */
function renderTop(rows) {
  const top = Math.max(...rows.map((r) => r.revenue), 1);
  $('#topList').innerHTML = rows.map((r) => `<li><div class="row"><span>${esc(r.name)} <span class="meta">${esc(r.category || '')}</span></span><span>${baht(r.revenue)}</span></div>
    <div class="row meta"><span>ขายได้ ${nf.format(r.qty)} ชิ้น</span></div><div class="bar"><i style="width:${(r.revenue / top * 100).toFixed(1)}%"></i></div></li>`).join('') || '<li>ยังไม่มีข้อมูลในช่วงนี้</li>';
}

/* ---------- Pipeline ---------- */
function addLog(text, cls = '') {
  const li = document.createElement('li'); li.className = cls; li.textContent = `${clock(new Date().toISOString())}  ${text}`;
  $('#log').prepend(li); while ($('#log').children.length > 6) $('#log').lastChild.remove();
}
async function renderPipeline() {
  if (!isExec()) return renderFresh(null);
  const s = await api('/api/pipeline/status');
  const cp = s.checkpoint;
  $('#pipeStats').innerHTML = [
    ['สรุปล่าสุดเมื่อ', cp ? clock(cp.last_run_at) : '–'],
    ['ผลลัพธ์', cp ? esc(cp.last_status) : '–'],
    ['ออเดอร์ที่รอสรุป', nf.format(s.pendingOrders) + ' รายการ'],
    ['รอบล่าสุดใช้เวลา', cp ? cp.duration_ms + ' มิลลิวินาที' : '–'],
  ].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  renderFresh(s);
  if (currentPage() !== 'system') return;
  const u = await api('/api/ops/usage');
  $('#usageNote').textContent = `คำขอ ${nf.format(u.metrics.requests)} ครั้ง ผิดพลาด ${u.metrics.errors} เฉลี่ย ${u.metrics.avgMs.toFixed(1)} มิลลิวินาที (ตั้งแต่เปิดเซิร์ฟเวอร์) ยังไม่มีการเรียก AI จึงไม่มีค่า token`;
  $('#usageTbl').innerHTML = '<thead><tr><th>สาขา</th><th>ออเดอร์ที่เก็บ</th><th>คำขอ</th><th>เวลาประมวลผล (วินาที)</th></tr></thead><tbody>' +
    u.branches.map((b) => `<tr><td>${esc(b.name)}</td><td>${nf.format(b.orders)}</td><td>${b.requests.toFixed(1)}</td><td>${(b.ms / 1000).toFixed(2)}</td></tr>`).join('') + '</tbody>';
}
function renderFresh(s) {
  const el = $('#fresh');
  if (!s) { el.className = 'fresh'; el.innerHTML = '<span><i class="dot"></i>ข้อมูลในรายงานมาจากตารางสรุป อัปเดตอัตโนมัติทุกนาที</span>'; return; }
  const last = s.checkpoint ? new Date(s.checkpoint.last_run_at) : null;
  const lagMin = last ? Math.floor((Date.now() - last) / 60000) : null;
  const stale = lagMin === null || lagMin >= 15;
  el.className = 'fresh' + (stale ? ' stale' : '');
  el.innerHTML = `<span><i class="dot"></i>${last ? 'ข้อมูลสรุปล่าสุด ' + clock(last.toISOString()) : 'ยังไม่เคยสรุปข้อมูล'}${stale ? ' (ล่าช้า ตัวเลขอาจไม่ใช่ล่าสุด)' : ''}</span>` +
    (s.pendingOrders ? `<span>มี ${nf.format(s.pendingOrders)} ออเดอร์ที่ยังไม่ถูกรวมในรายงาน</span>` : '<span>ออเดอร์ทั้งหมดถูกรวมในรายงานแล้ว</span>');
}
async function act(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (e) { addLog('ไม่สำเร็จ: ' + e.message, 'warn'); } finally { btn.disabled = false; }
}

/* ---------- Export ---------- */
let pollTimer = null;
async function renderJobs() {
  let jobs = [];
  try { jobs = await api('/api/exports'); } catch { return; }
  $('#jobs').innerHTML = jobs.map((j) => {
    const pct = Math.round(j.progress * 100);
    const status = { queued: 'รอคิว', running: `กำลังสร้าง ${pct}%`, done: 'เสร็จแล้ว', failed: 'ล้มเหลว', expired: 'ไฟล์หมดอายุ' }[j.status] || j.status;
    return `<li><div class="line"><strong>${esc(j.label || j.report_type)} <span class="sub">${esc(String(j.format).toUpperCase())}</span></strong><span class="${j.status === 'failed' ? 'failed' : ''}">${status}</span></div>
      <div class="sub">${shortDate(j.range.from)} ถึง ${shortDate(j.range.to)}${j.row_count != null ? ' · ' + nf.format(j.row_count) + ' แถว' : ''}</div>
      ${j.status === 'running' || j.status === 'queued' ? `<progress max="100" value="${pct}"></progress>` : ''}
      ${j.download_url ? `<a href="${j.download_url}" download>ดาวน์โหลด ${esc(String(j.format).toUpperCase())}</a>` : ''}
      ${j.error ? `<div class="sub failed">${esc(j.error)}</div>` : ''}</li>`;
  }).join('') || '<li class="sub">ยังไม่มีงานส่งออก</li>';
  clearTimeout(pollTimer);
  if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) pollTimer = setTimeout(renderJobs, 1000);
}

/* ---------- ยอดรายวัน ---------- */
const change = (cur, base) => {
  if (!base) return '–';
  const p = (cur - base) / base * 100;
  return `<span class="${p >= 0 ? 'pos' : 'neg'}">${p >= 0 ? '+' : '−'}${Math.abs(p).toFixed(1)}%</span>`;
};
const kpiHtml = (items) => items.map(([l, v, d]) => `<div class="kpi"><div class="label">${l}</div><div class="value">${v}</div><div class="delta">${d}</div></div>`).join('');

function renderDay({ date, partial, rows }) {
  if (state.branch) rows = rows.filter((r) => String(r.id) === state.branch);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const sales = sum('sales'), orders = sum('orders');
  // วันนี้ยังไม่ปิดวัน จึงไม่คิด % เทียบกับวันเต็ม
  const vs = (cur, base) => (partial ? '' : ' ' + change(cur, base));
  $('#dayKpis').innerHTML = kpiHtml([
    ['ยอดขาย', baht(sales), partial ? 'ยังไม่ปิดวัน' : 'ยอดทั้งวัน'],
    ['ออเดอร์', nf.format(orders), `เฉลี่ย ${baht(orders ? sales / orders : 0)} ต่อบิล`],
    ['วันก่อนหน้า', baht(sum('yesterday')), vs(sales, sum('yesterday')) || 'ยอดทั้งวัน'],
    ['สัปดาห์ก่อน (วันเดียวกัน)', baht(sum('lastWeek')), vs(sales, sum('lastWeek')) || 'ยอดทั้งวัน'],
  ]);
  $('#dayNote').textContent = shortDate(date) + (partial ? ' (วันนี้ ยอดยังเพิ่มได้ จึงยังไม่แสดง % เปรียบเทียบ)' : '');
  $('#dayTbl').innerHTML = '<thead><tr><th>สาขา</th><th>ยอดขาย</th><th>ออเดอร์</th><th>เฉลี่ย/บิล</th><th>คืนเงิน</th><th>วันก่อนหน้า</th><th>สัปดาห์ก่อน</th></tr></thead><tbody>' +
    [...rows].sort((a, b) => b.sales - a.sales).map((r) => `<tr><td>${esc(r.name)}</td><td>${baht(r.sales)}</td><td>${nf.format(r.orders)}</td><td>${baht(r.avgTicket)}</td><td>${baht(r.refund)}</td>
      <td>${baht(r.yesterday)}${vs(r.sales, r.yesterday)}</td><td>${baht(r.lastWeek)}${vs(r.sales, r.lastWeek)}</td></tr>`).join('') + '</tbody>';
}

/* ---------- เปรียบเทียบสาขา ---------- */
function renderCompare(d) {
  const list = d.branches;
  const grown = list.filter((b) => b.growth !== null).sort((a, b) => b.growth - a.growth);
  const best = list[0], low = list[list.length - 1];
  const pct = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
  $('#cmpKpis').innerHTML = kpiHtml([
    ['ยอดขายรวม', baht(d.total), `${list.length} สาขา`],
    ['ขายสูงสุด', best ? esc(best.name) : '–', best ? baht(best.sales) : ''],
    ['ขายต่ำสุด', list.length > 1 ? esc(low.name) : '–', list.length > 1 ? `ต่างจากอันดับ 1 อยู่ ${baht(best.sales - low.sales)}` : ''],
    ['เปลี่ยนแปลงดีที่สุด', grown.length ? esc(grown[0].name) : '–', grown.length ? `${pct(grown[0].growth)} เทียบช่วงก่อนหน้า` : 'ข้อมูลช่วงก่อนหน้าไม่ครบ'],
  ]);
  $('#cmpNote').textContent = `${shortDate(d.range.from)} ถึง ${shortDate(d.range.to)}` + (d.includesToday ? ' · รวมวันนี้ซึ่งยังไม่ปิดวัน' : '');
  const top = Math.max(...list.map((b) => b.sales), 1);
  $('#branchTbl').innerHTML = '<thead><tr><th>อันดับ / สาขา</th><th>ยอดขาย</th><th></th><th>สัดส่วน</th><th>เฉลี่ย/วัน</th><th>ออเดอร์</th><th>เฉลี่ย/บิล</th><th>อัตราคืนเงิน</th><th>เทียบช่วงก่อน</th></tr></thead><tbody>' +
    list.map((b, i) => `<tr><td>${i + 1}. ${esc(b.name)}</td><td>${baht(b.sales)}</td>
      <td class="share"><span class="sharebar" style="width:${(b.sales / top * 100).toFixed(1)}%"></span></td>
      <td>${(b.share * 100).toFixed(1)}%</td><td>${baht(b.perDay)}</td><td>${nf.format(b.orders)}</td><td>${baht(b.avgTicket)}</td><td>${(b.refundRate * 100).toFixed(1)}%</td>
      <td class="${b.growth === null ? '' : b.growth >= 0 ? 'pos' : 'neg'}">${b.growth === null ? '–' : pct(b.growth)}</td></tr>`).join('') + '</tbody>';
  $('#matrixTbl').innerHTML = `<thead><tr><th>วันที่</th>${list.map((b) => `<th>${esc(b.name)}</th>`).join('')}</tr></thead><tbody>` +
    d.daily.map((r) => {
      const max = Math.max(...Object.values(r.sales));
      return `<tr><td>${shortDate(r.date)}</td>${list.map((b) => `<td class="${max && r.sales[b.id] === max ? 'best' : ''}">${baht(r.sales[b.id])}</td>`).join('')}</tr>`;
    }).join('') + '</tbody>';
}

/* ---------- ผู้ใช้ ---------- */
let resetId = null;
async function renderUsers() {
  const users = await api('/api/users');
  const branch = (id) => state.meta.branches.find((b) => b.id === id)?.name || 'ทุกสาขา';
  $('#userTbl').innerHTML = '<thead><tr><th>ชื่อผู้ใช้</th><th>สิทธิ์</th><th>สาขา</th><th>สถานะ</th><th>จัดการ</th></tr></thead><tbody>' +
    users.map((u) => `<tr><td>${esc(u.username)}</td><td>${esc(u.roleLabel)}</td><td>${esc(branch(u.branchId))}</td><td>${u.active ? 'ใช้งาน' : 'ปิดอยู่'}</td>
      <td>${u.id === state.meta.user.id ? 'บัญชีของคุณ' : `<button data-reset="${u.id}">ตั้งรหัสใหม่</button> <button data-toggle="${u.id}" data-to="${!u.active}">${u.active ? 'ปิดบัญชี' : 'เปิดบัญชี'}</button>`}</td></tr>`).join('') + '</tbody>';
}
function openPassword(userId) {
  resetId = userId;
  $('#pwForm').reset(); $('#pwError').textContent = '';
  $('#pwTitle').textContent = userId ? 'ตั้งรหัสผ่านใหม่ให้ผู้ใช้' : 'เปลี่ยนรหัสผ่าน';
  $('#curWrap').hidden = !!userId;
  $('#pwDlg').showModal();
}

/* ---------- บันทึกการขาย ---------- */
let products = [];
const cart = new Map();
let saleKey = '';
const newKey = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;
function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = bad ? 'bad' : ''; t.hidden = false;
  clearTimeout(t.timer); t.timer = setTimeout(() => (t.hidden = true), 3500);
}
function drawTiles() {
  const q = $('#find').value.trim().toLowerCase();
  $('#tiles').innerHTML = products.filter((p) => p.active && p.name.toLowerCase().includes(q))
    .map((p) => `<button type="button" data-add="${p.id}"><span>${esc(p.name)}</span><small>${esc(p.category || '')}</small><b>${baht(p.price)}</b></button>`).join('') || '<p class="note">ไม่พบสินค้า</p>';
}
function drawCart(keepKey) {
  if (!keepKey) saleKey = newKey();
  let total = 0;
  $('#cart').innerHTML = [...cart].map(([id, qty]) => {
    const p = products.find((x) => x.id === id); total += p.price * qty;
    return `<li><span>${esc(p.name)}</span><span class="qty"><button type="button" data-id="${id}" data-d="-1" aria-label="ลด">−</button>${qty}<button type="button" data-id="${id}" data-d="1" aria-label="เพิ่ม">+</button></span><b>${baht(p.price * qty)}</b></li>`;
  }).join('') || '<li class="note">แตะสินค้าเพื่อเพิ่มลงบิล</li>';
  $('#cartTotal').textContent = baht(total);
  $('#saleBtn').disabled = !cart.size;
}
async function renderSales() {
  const [p, sales] = await Promise.all([api('/api/products'), api('/api/sales')]);
  products = p;
  for (const id of cart.keys()) if (!p.some((x) => x.id === id && x.active)) cart.delete(id);
  drawTiles(); drawCart(true);
  $('#saleTbl').innerHTML = '<thead><tr><th>วันที่</th><th>สาขา</th><th>สินค้า</th><th>ยอด</th><th></th></tr></thead><tbody>' +
    sales.map((s) => `<tr><td>${shortDate(s.date)}</td><td>${esc(s.branch)}</td><td class="items">${esc(s.items || '')}</td><td>${baht(s.total)}</td><td>${s.status === 'paid' ? `<button data-cancel="${s.id}">ยกเลิกบิล</button>` : s.status === 'refunded' ? 'คืนเงิน' : 'ยกเลิกแล้ว'}</td></tr>`).join('') + '</tbody>';
}

/* ---------- สาขาและสินค้า ---------- */
async function reloadBranches() {
  state.meta = await api('/api/meta');
  const list = state.meta.branches.map((b) => [b.id, b.name]);
  $('#branchSel').innerHTML = $('#userBranch').innerHTML = options([['', 'ทุกสาขา'], ...list]);
  $('#branchSel').value = state.branch; $('#saleBranch').innerHTML = options(list);
  syncRole(); updateScopeText();
}
async function renderManage() {
  products = await api('/api/products');
  const old = await api('/api/branches/archived');
  $('#archived').innerHTML = old.map((b) => `<button data-restore="${b.id}">เปิด ${esc(b.name)} อีกครั้ง</button>`).join('');
  $('#clearBox').hidden = role() !== 'admin';
  const input = (v, label, extra = '') => `<input value="${esc(v)}" aria-label="${label}" ${extra}>`;
  $('#bTbl').innerHTML = state.meta.branches.map((b) => `<tr data-url="/api/branches/${b.id}"><td>${input(b.name, 'ชื่อสาขา', 'name="name"')}</td><td><button data-save>บันทึก</button> <button data-archive="${b.id}">ปิดสาขา</button></td></tr>`).join('');
  $('#pTbl').innerHTML = '<thead><tr><th>สินค้า</th><th>ราคา</th><th></th></tr></thead><tbody>' + products.map((p) =>
    `<tr data-url="/api/products/${p.id}" class="${p.active ? '' : 'off'}"><td>${input(p.name, 'ชื่อสินค้า', 'name="name"')}</td><td>${input(p.price, 'ราคา', 'name="price" type="number" step="0.01"')}</td>
     <td><button data-save>บันทึก</button> <button data-active="${!p.active}">${p.active ? 'หยุดขาย' : 'ขายอีกครั้ง'}</button></td></tr>`).join('') + '</tbody>';
}
function bindEntry() {
  const run = async (fn, ok) => { try { await fn(); toast(ok); } catch (e) { toast(e.message, true); } };
  $('#find').oninput = drawTiles;
  $('#saleBranch').onchange = $('#saleDate').onchange = () => { saleKey = newKey(); };
  $('#tiles').onclick = (e) => {
    const id = +e.target.closest('[data-add]')?.dataset.add;
    if (id) { cart.set(id, Math.min((cart.get(id) || 0) + 1, 999)); drawCart(); }
  };
  $('#cart').onclick = (e) => {
    const { id, d } = e.target.dataset; if (!id) return;
    const q = Math.min(cart.get(+id) + +d, 999);
    q > 0 ? cart.set(+id, q) : cart.delete(+id); drawCart();
  };
  $('#saleForm').onsubmit = async (e) => {
    e.preventDefault(); $('#saleBtn').disabled = true;
    await run(async () => {
      await api('/api/sales', { method: 'POST', headers: { 'idempotency-key': saleKey }, body: JSON.stringify({ branchId: $('#saleBranch').value, date: $('#saleDate').value, items: [...cart].map(([productId, qty]) => ({ productId, qty })) }) });
      cart.clear(); await renderSales();
    }, 'บันทึกการขายแล้ว');
    drawCart(true);
  };
  $('#saleTbl').onclick = (e) => {
    const id = e.target.dataset.cancel;
    if (!id) return;
    // กดครั้งที่สองเพื่อยืนยัน
    if (!e.target.dataset.sure) { e.target.dataset.sure = 1; e.target.textContent = 'กดอีกครั้งเพื่อยืนยัน'; return; }
    run(async () => { await post(`/api/sales/${id}/cancel`); await renderSales(); }, 'ยกเลิกบิลแล้ว');
  };
  for (const [form, url, ok] of [['#branchForm', '/api/branches', 'เพิ่มสาขาแล้ว'], ['#prodForm', '/api/products', 'เพิ่มสินค้าแล้ว'], ['#clearForm', '/api/admin/clear-sales', 'ลบยอดขายแล้ว']]) {
    $(form).onsubmit = (e) => {
      e.preventDefault();
      run(async () => { await post(url, Object.fromEntries(new FormData(e.target))); e.target.reset(); await reloadBranches(); await renderManage(); }, ok);
    };
  }
  $('#p-manage').addEventListener('click', (e) => {
    const { archive, restore } = e.target.dataset;
    if (archive || restore) return run(async () => {
      await post(`/api/branches/${archive || restore}/archive`, { archived: !!archive });
      state.branch = ''; await reloadBranches(); await renderManage();
    }, archive ? 'ปิดสาขาแล้ว' : 'เปิดสาขาแล้ว');
    const b = e.target.closest('[data-save], [data-active]'); if (!b) return;
    const tr = b.closest('tr');
    const body = b.dataset.active ? { active: b.dataset.active === 'true' } : Object.fromEntries([...tr.querySelectorAll('input')].map((i) => [i.name, i.value]));
    run(async () => { await post(tr.dataset.url, body); await reloadBranches(); await renderManage(); }, 'บันทึกแล้ว');
  });
}

/* ---------- หน้าและการโหลดข้อมูล ---------- */
const PAGES = { sales: [], manage: [], overview: ['branch', 'range'], daily: ['branch', 'date'], compare: ['range'], export: ['branch', 'range'], system: [], users: [] };
const allowed = (a) => !a.dataset.roles || a.dataset.roles.split(' ').includes(role());
function currentPage() {
  const name = location.hash.slice(1);
  const link = $(`#tabs a[href="#${CSS.escape(name)}"]`);
  return link && allowed(link) ? name : 'overview';
}
async function load() {
  const page = currentPage();
  $('#error').textContent = '';
  try {
    if (page === 'overview') {
      const [sum, daily, top] = await Promise.all([
        api('/api/reports/summary?' + qs()), api('/api/reports/daily?' + qs()), api('/api/reports/top-products?' + qs({ limit: 8 }))]);
      renderKpis(sum); renderChart(daily); renderTop(top);
    } else if (page === 'daily') renderDay(await api('/api/reports/day?' + new URLSearchParams({ date: state.date || state.meta.today })));
    else if (page === 'compare') renderCompare(await api('/api/reports/compare?' + new URLSearchParams(range())));
    else if (page === 'export') await renderJobs();
    else if (page === 'users') await renderUsers();
    else if (page === 'sales') await renderSales();
    else if (page === 'manage') await renderManage();
    await renderPipeline();
  } catch (e) { $('#error').textContent = 'โหลดข้อมูลไม่สำเร็จ: ' + e.message; }
}
function show() {
  const page = currentPage();
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.id !== 'p-' + page));
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('on', a.hash === '#' + page));
  const f = PAGES[page];
  $('#branchWrap').hidden = !f.includes('branch') || state.meta.branches.length < 2;
  $('#dateWrap').hidden = !f.includes('date');
  $('#seg').hidden = !f.includes('range');
  $('#tip').hidden = true;
  load();
}
function showLogin() { $('#appView').hidden = true; $('#loginView').hidden = false; }

function bind() {
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true; $('#loginError').textContent = '';
    try { await post('/api/login', Object.fromEntries(new FormData(e.target))); location.reload(); }
    catch (err) { $('#loginError').textContent = err.message; btn.disabled = false; }
  };
  $('#btnOut').onclick = async () => { await post('/api/logout'); location.hash = ''; location.reload(); };
  $('#btnPw').onclick = () => openPassword(null);
  $('#pwCancel').onclick = () => $('#pwDlg').close();
  $('#pwForm').onsubmit = async (e) => {
    e.preventDefault();
    const { current, next } = Object.fromEntries(new FormData(e.target));
    try {
      await (resetId ? post(`/api/users/${resetId}/password`, { password: next }) : post('/api/me/password', { current, next }));
      $('#pwDlg').close();
    } catch (err) { $('#pwError').textContent = err.message; }
  };
  $('#userForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await post('/api/users', Object.fromEntries(new FormData(e.target)));
      e.target.reset(); syncRole(); $('#userHint').textContent = 'เพิ่มผู้ใช้แล้ว'; await renderUsers();
    } catch (err) { $('#userHint').textContent = err.message; }
  };
  $('#userTbl').onclick = async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.reset) return openPassword(+b.dataset.reset);
    try { await post(`/api/users/${b.dataset.toggle}/active`, { active: b.dataset.to === 'true' }); await renderUsers(); }
    catch (err) { $('#userHint').textContent = err.message; }
  };
  $('#roleSel').onchange = syncRole;
  $('#branchSel').onchange = (e) => { state.branch = e.target.value; updateScopeText(); load(); };
  $('#daySel').onchange = (e) => { state.date = e.target.value; load(); };
  document.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => {
    document.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('on', x === b));
    state.days = +b.dataset.days; load();
  }));
  $('#btnSim').onclick = (e) => act(e.target, async () => {
    const r = await post('/api/admin/simulate', { orders: 25 });
    addLog(`เพิ่มออเดอร์ใหม่ ${r.inserted} รายการ (${baht(r.revenue)}) และคืนเงินของเมื่อวาน ${r.refundedYesterday} รายการ`);
    await renderPipeline();
  });
  $('#btnAgg').onclick = (e) => act(e.target, async () => {
    const r = await post('/api/admin/aggregate');
    addLog(`สรุปข้อมูลใหม่ ${r.groups} กลุ่ม (สาขา×วัน) ใน ${r.ms} มิลลิวินาที`, 'ok'); await renderPipeline();
  });
  $('#btnRec').onclick = (e) => act(e.target, async () => {
    const r = await post('/api/admin/reconcile');
    if (!r.mismatches) return addLog(`ตรวจ ${nf.format(r.checked)} กลุ่ม ยอดตรงกันทั้งหมด`, 'ok');
    const f = await post('/api/admin/reconcile', { fix: true });
    addLog(`พบยอดไม่ตรง ${r.mismatches} กลุ่ม ซ่อมแล้ว ${f.fixed} กลุ่ม`, 'ok'); await renderPipeline();
  });
  $('#exForm').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.submitter; btn.disabled = true; $('#exHint').textContent = '';
    try {
      await post('/api/exports', { report_type: $('#exType').value, format: $('#exFormat').value, branch_id: state.branch || undefined, ...range() });
      renderJobs();
    } catch (err) { $('#exHint').textContent = err.message; } finally { btn.disabled = false; }
  };
}
function syncRole() {
  const r = $('#roleSel').value, sel = $('#userBranch');
  sel.disabled = r === 'admin' || r === 'executive';
  sel.options[0].disabled = r === 'manager';
  if (sel.disabled) sel.value = '';
  else if (r === 'manager' && !sel.value) sel.selectedIndex = 1;
}
function updateScopeText() {
  const { branches } = state.meta;
  const b = branches.find((x) => String(x.id) === state.branch);
  $('#scopeText').textContent = b ? b.name : branches.length > 1 ? `รวม ${branches.length} สาขา` : branches[0].name;
}
const options = (list) => list.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('');

async function boot() {
  bind(); bindEntry();
  try { state.meta = await api('/api/meta'); } catch { return showLogin(); }
  const m = state.meta, branchOpts = [['', 'ทุกสาขา'], ...m.branches.map((b) => [b.id, b.name])];
  $('#appView').hidden = false;
  $('#who').textContent = `${m.user.username} · ${m.user.roleLabel}`;
  document.querySelectorAll('#tabs a').forEach((a) => (a.hidden = !allowed(a)));
  $('#branchSel').innerHTML = $('#userBranch').innerHTML = options(branchOpts);
  $('#exType').innerHTML = options(m.reportTypes.map((t) => [t.id, t.label]));
  $('#exFormat').innerHTML = options(m.formats.map((f) => [f.id, f.label]));
  $('#roleSel').innerHTML = options(Object.entries(m.roles).reverse());
  syncRole(); updateScopeText();
  $('#daySel').value = $('#daySel').max = m.today;
  $('#saleBranch').innerHTML = options(m.branches.map((b) => [b.id, b.name]));
  $('#saleDate').value = $('#saleDate').max = m.today;
  window.onhashchange = show;
  show();
  setInterval(() => { if (!['export', 'users', 'sales', 'manage'].includes(currentPage())) load(); }, 60_000);
}
boot();
