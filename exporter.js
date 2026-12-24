/**
 * Export Service (Async) — รองรับ CSV / XLSX / PDF
 * - ผู้ใช้สั่งสร้างไฟล์ -> ได้ job_id ทันที (202) -> worker อ่านข้อมูลเป็น batch แล้วเขียนไฟล์ลงดิสก์
 * - CSV และ XLSX เขียนแบบ streaming (ไม่โหลดทั้งหมดเข้า RAM) / PDF จำกัดจำนวนแถว เพราะอ่านยากเมื่อยาวมาก
 * - ดาวน์โหลดผ่าน signed URL อายุสั้น (HMAC) / ไฟล์หมดอายุและถูกลบอัตโนมัติ
 * - Retry แบบ exponential backoff สูงสุด 3 ครั้ง
 * หมายเหตุ: ใช้ LIMIT/OFFSET ต่อ batch เพราะ SQLite แบบ synchronous ห้ามรัน query อื่นคั่นระหว่างอ่านแถวต่อแถว
 *          ถ้าใช้ PostgreSQL แนะนำ cursor / keyset pagination
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { marks } = require('./reports');
const { log, BKK_OFFSET_MS } = require('./util');

const EXPORT_DIR = path.join(__dirname, '..', 'storage', 'exports');
const FONT_DIR = path.join(__dirname, 'fonts');
const SECRET = process.env.URL_SECRET || crypto.randomBytes(32).toString('hex');
const BATCH = 2000;
const URL_TTL_MS = 60 * 60 * 1000;           // signed URL 1 ชั่วโมง
const FILE_TTL_MS = 7 * 24 * 3600 * 1000;    // ไฟล์ 7 วัน
const MAX_ACTIVE_PER_TENANT = 2;
const PDF_MAX_ROWS = 5000;
const FORMATS = { csv: 'CSV', xlsx: 'Excel (XLSX)', pdf: 'PDF' };

const money = (n) => Math.round(n * 100) / 100;
const nfInt = new Intl.NumberFormat('en-US');
const nfMoney = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** cols: h=หัวคอลัมน์, w=น้ำหนักความกว้าง, t='money'|'int' (ตัวเลข), sum=รวมยอดท้ายตาราง (PDF/XLSX) */
const REPORTS = {
  daily_branch_sales: {
    label: 'ยอดขายรายวันรายสาขา',
    cols: [{ h: 'วันที่', w: 1.2 }, { h: 'สาขา', w: 2 }, { h: 'ยอดขาย', w: 1.5, t: 'money', sum: true },
      { h: 'ออเดอร์', w: 1, t: 'int', sum: true }, { h: 'ชิ้น', w: 1, t: 'int', sum: true }, { h: 'คืนเงิน', w: 1.3, t: 'money', sum: true }],
    build: (p) => {
      const where = `r.tenant_id=? AND r.branch_id IN (${marks(p.branchIds)}) AND r.sale_date BETWEEN ? AND ?`;
      const args = [p.tenantId, ...p.branchIds, p.from, p.to];
      return {
        args,
        countSql: `SELECT COUNT(*) c FROM rpt_daily_branch_sales r WHERE ${where}`,
        sql: `SELECT r.sale_date, b.name, r.total_sales, r.total_orders, r.total_items, r.total_refund
              FROM rpt_daily_branch_sales r JOIN branches b ON b.id=r.branch_id
              WHERE ${where} ORDER BY r.sale_date, r.branch_id`,
        map: (row) => [row[0], row[1], money(row[2]), row[3], row[4], money(row[5])],
      };
    },
  },
  branch_comparison: {
    label: 'สรุปเปรียบเทียบสาขา',
    cols: [{ h: 'สาขา', w: 2.5 }, { h: 'ยอดขาย', w: 1.7, t: 'money', sum: true }, { h: 'ออเดอร์', w: 1, t: 'int', sum: true },
      { h: 'เฉลี่ย/บิล', w: 1.3, t: 'money' }, { h: 'คืนเงิน', w: 1.3, t: 'money', sum: true }],
    build: (p) => {
      const where = `r.tenant_id=? AND r.branch_id IN (${marks(p.branchIds)}) AND r.sale_date BETWEEN ? AND ?`;
      const args = [p.tenantId, ...p.branchIds, p.from, p.to];
      return {
        args,
        countSql: `SELECT COUNT(DISTINCT r.branch_id) c FROM rpt_daily_branch_sales r WHERE ${where}`,
        sql: `SELECT b.name, SUM(r.total_sales), SUM(r.total_orders), SUM(r.total_refund)
              FROM rpt_daily_branch_sales r JOIN branches b ON b.id=r.branch_id
              WHERE ${where} GROUP BY r.branch_id ORDER BY SUM(r.total_sales) DESC, r.branch_id`,
        map: (row) => [row[0], money(row[1]), row[2], money(row[2] ? row[1] / row[2] : 0), money(row[3])],
      };
    },
  },
  top_products: {
    label: 'สินค้าขายดี',
    cols: [{ h: 'สินค้า', w: 3 }, { h: 'หมวด', w: 2 }, { h: 'จำนวนที่ขาย', w: 1.5, t: 'int', sum: true }, { h: 'รายได้', w: 1.7, t: 'money', sum: true }],
    build: (p) => {
      const where = `d.tenant_id=? AND d.branch_id IN (${marks(p.branchIds)}) AND d.sale_date BETWEEN ? AND ?`;
      const args = [p.tenantId, ...p.branchIds, p.from, p.to];
      return {
        args,
        countSql: `SELECT COUNT(*) c FROM (SELECT 1 FROM rpt_daily_product_sales d WHERE ${where} GROUP BY d.product_id)`,
        sql: `SELECT pr.name, pr.category, SUM(d.qty), SUM(d.revenue)
              FROM rpt_daily_product_sales d JOIN products pr ON pr.id=d.product_id
              WHERE ${where} GROUP BY d.product_id ORDER BY SUM(d.revenue) DESC, d.product_id`,
        map: (row) => [row[0], row[1], row[2], money(row[3])],
      };
    },
  },
  orders_detail: {
    label: 'รายการออเดอร์ (ข้อมูลดิบ ปริมาณมาก)',
    cols: [{ h: 'เลขที่ออเดอร์', w: 1.2, t: 'int' }, { h: 'วันที่ขาย', w: 1.3 }, { h: 'เวลา (UTC)', w: 2.4 }, { h: 'สาขา', w: 1.8 },
      { h: 'สถานะ', w: 1.1 }, { h: 'จำนวนชิ้น', w: 1, t: 'int' }, { h: 'ยอดรวม', w: 1.2, t: 'money' }],
    build: (p) => {
      const where = `o.tenant_id=? AND o.branch_id IN (${marks(p.branchIds)}) AND o.sale_date BETWEEN ? AND ?`;
      const args = [p.tenantId, ...p.branchIds, p.from, p.to];
      return {
        args,
        countSql: `SELECT COUNT(*) c FROM orders o WHERE ${where}`,
        sql: `SELECT o.id, o.sale_date, o.created_at, b.name, o.status, o.item_count, o.total_amount
              FROM orders o JOIN branches b ON b.id=o.branch_id WHERE ${where} ORDER BY o.id`,
        map: (row) => [row[0], row[1], row[2], row[3], row[4], row[5], money(row[6])],
      };
    },
  },
};

// ป้องกัน CSV/Formula injection + escape ตามมาตรฐาน
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// ป้องกัน formula injection ใน Excel (ข้อความที่ขึ้นต้นด้วย = + - @ จะถูกตีความเป็นสูตร)
const safeText = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v);

const sign = (id, exp) => crypto.createHmac('sha256', SECRET).update(`${id}.${exp}`).digest('hex');
const bkkStamp = () => new Date(Date.now() + BKK_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 16);

/* ---------------- Sinks: ตัวเขียนไฟล์แต่ละรูปแบบ ---------------- */

async function csvSink(file, def) {
  const ws = fs.createWriteStream(file);
  ws.write('\uFEFF' + def.cols.map((c) => csvCell(c.h)).join(',') + '\r\n'); // BOM ให้ Excel อ่านภาษาไทยถูก
  return {
    async write(rows) {
      const chunk = rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
      if (!ws.write(chunk)) await once(ws, 'drain');
    },
    async finish() { ws.end(); await once(ws, 'finish'); },
  };
}

async function xlsxSink(file, def, meta) {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true, useSharedStrings: false });
  wb.creator = 'Reporting Pipeline';
  const ws = wb.addWorksheet(def.label.slice(0, 31), { views: [{ state: 'frozen', ySplit: 1 }] });
  def.cols.forEach((c, i) => { ws.getColumn(i + 1).width = Math.round(10 + c.w * 7); });
  const head = ws.addRow(def.cols.map((c) => c.h));
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D3B3E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });
  head.commit();
  const fmt = { money: '#,##0.00', int: '#,##0' };
  const sums = def.cols.map(() => 0);
  return {
    async write(rows) {
      for (const r of rows) {
        const row = ws.addRow(r.map(safeText));
        def.cols.forEach((c, i) => {
          if (c.t) row.getCell(i + 1).numFmt = fmt[c.t];
          if (c.sum) sums[i] += r[i];
        });
        row.commit();
      }
    },
    async finish() {
      if (def.cols.some((c) => c.sum)) {
        const row = ws.addRow(def.cols.map((c, i) => (i === 0 ? 'รวม' : c.sum ? money(sums[i]) : '')));
        row.eachCell({ includeEmpty: true }, (cell, n) => {
          cell.font = { bold: true };
          cell.border = { top: { style: 'thin' } };
          const c = def.cols[n - 1];
          if (c && c.sum) cell.numFmt = fmt[c.t];
        });
        row.commit();
      }
      ws.commit();
      const info = wb.addWorksheet('ข้อมูลรายงาน');
      [['รายงาน', def.label], ['ช่วงวันที่', `${meta.from} ถึง ${meta.to}`], ['สาขา', meta.scope], ['สร้างเมื่อ (เวลาไทย)', meta.generated]]
        .forEach((r) => info.addRow(r).commit());
      info.getColumn(1).width = 22; info.getColumn(2).width = 48;
      info.commit();
      await wb.commit();
    },
  };
}

async function pdfSink(file, def, meta) {
  const landscape = def.cols.length > 5;
  const doc = new PDFDocument({ size: 'A4', layout: landscape ? 'landscape' : 'portrait', margin: 36, bufferPages: true,
    info: { Title: def.label, Author: 'Reporting Pipeline' } });
  doc.registerFont('th', path.join(FONT_DIR, 'Sarabun-Regular.ttf'));
  doc.registerFont('thb', path.join(FONT_DIR, 'Sarabun-Bold.ttf'));
  const out = fs.createWriteStream(file);
  doc.pipe(out);

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const totalW = def.cols.reduce((s, c) => s + c.w, 0);
  const colW = def.cols.map((c) => (c.w / totalW) * width);
  const colX = colW.map((_, i) => left + colW.slice(0, i).reduce((a, b) => a + b, 0));
  const ROW_H = 20, PAD = 5, bottom = doc.page.height - doc.page.margins.bottom - 14;
  const INK = '#12262b', TEAL = '#0d3b3e', RULE = '#c5d1ce', ZEBRA = '#f1f5f4';
  const sums = def.cols.map(() => 0);
  let n = 0;

  const cell = (text, i, y, { bold = false, color = INK } = {}) => {
    const c = def.cols[i];
    doc.font(bold ? 'thb' : 'th').fontSize(9.5).fillColor(color)
      .text(String(text), colX[i] + PAD, y + 5, { width: colW[i] - PAD * 2, align: c.t ? 'right' : 'left', lineBreak: false, ellipsis: true });
  };
  const fmtVal = (v, c) => (c.t === 'money' ? nfMoney.format(v) : c.t === 'int' ? nfInt.format(v) : v ?? '');
  const header = () => {
    const y = doc.y;
    doc.rect(left, y, width, ROW_H).fill(TEAL);
    def.cols.forEach((c, i) => cell(c.h, i, y, { bold: true, color: '#ffffff' }));
    doc.y = y + ROW_H;
  };
  doc.on('pageAdded', () => { doc.y = doc.page.margins.top; header(); });

  doc.font('thb').fontSize(18).fillColor(INK).text(def.label, left, doc.page.margins.top);
  doc.font('th').fontSize(10).fillColor('#4c6167')
    .text(`ช่วงวันที่ ${meta.from} ถึง ${meta.to}   |   ${meta.scope}   |   สร้างเมื่อ ${meta.generated} (เวลาไทย)`, left, doc.y + 2);
  doc.y += 10;
  header();

  const ensureRoom = () => { if (doc.y + ROW_H > bottom) doc.addPage(); };
  return {
    async write(rows) {
      for (const r of rows) {
        ensureRoom();
        const y = doc.y;
        if (n % 2) doc.rect(left, y, width, ROW_H).fill(ZEBRA);
        def.cols.forEach((c, i) => { cell(fmtVal(r[i], c), i, y); if (c.sum) sums[i] += r[i]; });
        doc.y = y + ROW_H; n++;
      }
    },
    async finish() {
      if (def.cols.some((c) => c.sum)) {
        ensureRoom();
        const y = doc.y;
        doc.moveTo(left, y).lineTo(left + width, y).lineWidth(1).strokeColor(INK).stroke();
        def.cols.forEach((c, i) => cell(i === 0 ? 'รวม' : c.sum ? fmtVal(money(sums[i]), c) : '', i, y, { bold: true }));
        doc.y = y + ROW_H;
      } else {
        doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.5).strokeColor(RULE).stroke();
      }
      const range = doc.bufferedPageRange();
      for (let p = 0; p < range.count; p++) { // เลขหน้า
        doc.switchToPage(range.start + p);
        doc.page.margins.bottom = 0; // กันไม่ให้ข้อความท้ายหน้าสร้างหน้าใหม่เอง
        doc.font('th').fontSize(8.5).fillColor('#4c6167')
          .text(`หน้า ${p + 1} / ${range.count}`, left, doc.page.height - 28, { width, align: 'right', lineBreak: false });
      }
      doc.end();
      await once(out, 'finish');
    },
  };
}

const SINKS = { csv: csvSink, xlsx: xlsxSink, pdf: pdfSink };

function createExporter(db) {
  fs.mkdirSync(EXPORT_DIR, { recursive: true });
  const queue = [];
  const progress = new Map();
  let running = false;
  let failures = 0, openUntil = 0; // circuit breaker ของบริการส่งออก

  const getRow = (id) => db.prepare('SELECT * FROM export_jobs WHERE id=?').get(id);
  const setRow = (id, patch) => {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE export_jobs SET ${keys.map((k) => k + '=@' + k).join(',')} WHERE id=@id`).run({ ...patch, id });
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const scopeText = (p) => {
    const total = db.prepare('SELECT COUNT(*) c FROM branches WHERE tenant_id=? AND deleted_at IS NULL').get(p.tenantId).c;
    if (p.branchIds.length >= total) return 'ทุกสาขา';
    return db.prepare(`SELECT name FROM branches WHERE id IN (${marks(p.branchIds)}) ORDER BY id`).all(...p.branchIds).map((b) => b.name).join(', ');
  };

  async function writeFile(job) {
    const p = JSON.parse(job.params);
    const def = REPORTS[job.report_type];
    const { sql, countSql, args, map } = def.build(p);
    const total = db.prepare(countSql).get(...args).c;
    const file = path.join(EXPORT_DIR, `${job.id}.${job.format}`);
    const sink = await SINKS[job.format](file, def, { from: p.from, to: p.to, scope: scopeText(p), generated: bkkStamp() });
    const stmt = db.prepare(`${sql} LIMIT ? OFFSET ?`).raw();
    let written = 0;
    for (let offset = 0; offset < total; offset += BATCH) {
      const rows = stmt.all(...args, BATCH, offset);
      if (!rows.length) break;
      await sink.write(rows.map(map));
      written += rows.length;
      progress.set(job.id, total ? written / total : 1);
      await new Promise(setImmediate); // ให้ request อื่นได้ทำงานคั่น
    }
    await sink.finish();
    return { rows: written };
  }

  async function execute(id) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const job = getRow(id);
      setRow(id, { status: 'running', attempts: attempt, error: null });
      try {
        const { rows } = await writeFile(job);
        setRow(id, { status: 'done', file_key: `${id}.${job.format}`, row_count: rows,
          finished_at: new Date().toISOString(), expires_at: new Date(Date.now() + FILE_TTL_MS).toISOString() });
        progress.delete(id);
        failures = 0;
        log({ level: 'info', export: id, format: job.format, rows, attempt });
        return;
      } catch (err) {
        log({ level: 'error', export: id, attempt, error: err.message });
        if (attempt === 3) {
          if (++failures >= 3) openUntil = Date.now() + 60_000;
          setRow(id, { status: 'failed', error: err.message, finished_at: new Date().toISOString() });
          progress.delete(id);
        } else await sleep(500 * 2 ** (attempt - 1));
      }
    }
  }

  async function pump() {
    if (running) return;
    running = true;
    try { while (queue.length) await execute(queue.shift()); } finally { running = false; }
  }

  function present(row) {
    const p = JSON.parse(row.params);
    const out = {
      id: row.id, report_type: row.report_type, label: REPORTS[row.report_type]?.label, format: row.format,
      status: row.status, progress: row.status === 'done' ? 1 : progress.get(row.id) ?? 0,
      row_count: row.row_count, error: row.error, created_at: row.created_at,
      range: { from: p.from, to: p.to },
    };
    if (row.status === 'done' && row.expires_at > new Date().toISOString()) {
      const exp = Date.now() + URL_TTL_MS;
      out.download_url = `/api/exports/${row.id}/download?exp=${exp}&sig=${sign(row.id, exp)}`;
    }
    return out;
  }

  // งานที่ค้างจากการปิดเซิร์ฟเวอร์ ให้กลับเข้าคิว
  for (const j of db.prepare("SELECT id FROM export_jobs WHERE status IN ('queued','running')").all()) queue.push(j.id);
  pump();

  return {
    REPORTS, FORMATS,
    create({ tenantId, userId, reportType, format = 'csv', params }) {
      if (Date.now() < openUntil) throw Object.assign(new Error('บริการส่งออกขัดข้องชั่วคราว ลองใหม่ใน 1 นาที'), { status: 503 });
      if (!REPORTS[reportType]) throw Object.assign(new Error('ไม่รู้จักประเภทรายงาน'), { status: 400 });
      if (!FORMATS[format]) throw Object.assign(new Error('รูปแบบไฟล์ต้องเป็น csv, xlsx หรือ pdf'), { status: 400 });
      if (format === 'pdf') {
        const { countSql, args } = REPORTS[reportType].build({ ...params, tenantId });
        const n = db.prepare(countSql).get(...args).c;
        if (n > PDF_MAX_ROWS)
          throw Object.assign(new Error(`PDF รองรับสูงสุด ${nfInt.format(PDF_MAX_ROWS)} แถว แต่รายงานนี้มี ${nfInt.format(n)} แถว ลองลดช่วงวันที่ หรือเลือก Excel/CSV แทน`), { status: 400 });
      }
      const active = db.prepare("SELECT COUNT(*) c FROM export_jobs WHERE tenant_id=? AND status IN ('queued','running')").get(tenantId).c;
      if (active >= MAX_ACTIVE_PER_TENANT)
        throw Object.assign(new Error('มีงานส่งออกที่กำลังทำอยู่ครบ ' + MAX_ACTIVE_PER_TENANT + ' งานแล้ว รอให้เสร็จก่อน'), { status: 429 });
      const id = crypto.randomUUID();
      db.prepare(`INSERT INTO export_jobs (id, tenant_id, requested_by, report_type, params, format, status, created_at)
                  VALUES (?,?,?,?,?,?,'queued',?)`)
        .run(id, tenantId, userId, reportType, JSON.stringify({ ...params, tenantId }), format, new Date().toISOString());
      queue.push(id); pump();
      return present(getRow(id));
    },
    get(id, tenantId, userId) {
      const r = getRow(id);
      return r && r.tenant_id === tenantId && (userId === undefined || r.requested_by === userId) ? present(r) : null;
    },
    list(tenantId, userId, limit = 10) {
      const mine = userId === undefined ? '' : ' AND requested_by=?';
      return db.prepare(`SELECT * FROM export_jobs WHERE tenant_id=?${mine} ORDER BY created_at DESC LIMIT ?`)
        .all(tenantId, ...(mine ? [userId] : []), limit).map(present);
    },
    verifyDownload(id, exp, sig) {
      const e = Number(exp);
      if (!Number.isFinite(e) || e < Date.now() || typeof sig !== 'string') return null;
      const good = Buffer.from(sign(id, e)); const given = Buffer.from(sig);
      if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return null;
      const r = getRow(id);
      if (!r || r.status !== 'done' || r.expires_at < new Date().toISOString() || !r.file_key) return null;
      const p = JSON.parse(r.params);
      return { file: path.join(EXPORT_DIR, r.file_key), name: `${r.report_type}_${p.from}_${p.to}.${r.format}` };
    },
    cleanup() {
      const old = db.prepare("SELECT id, file_key FROM export_jobs WHERE status='done' AND expires_at < ? AND file_key IS NOT NULL").all(new Date().toISOString());
      for (const j of old) { fs.rmSync(path.join(EXPORT_DIR, j.file_key), { force: true }); setRow(j.id, { file_key: null, status: 'expired' }); }
      return old.length;
    },
  };
}

module.exports = { createExporter, REPORTS, FORMATS };
