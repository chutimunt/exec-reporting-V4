# Reporting & Aggregation Pipeline (รายงานผู้บริหารหลายสาขา)

เว็บตัวอย่างระบบรายงานและสรุปข้อมูลผู้บริหารขนาดใหญ่ เปิดรันใน VS Code ได้ทันที

## เริ่มใช้งาน
1. ติดตั้ง Node.js 22.13 ขึ้นไป (ใช้ SQLite ที่มากับ Node ไม่ต้องติดตั้งไลบรารีฐานข้อมูลเพิ่ม)
2. เปิดโฟลเดอร์นี้ใน VS Code แล้วเปิด Terminal (Ctrl+`)
3. รันคำสั่ง
   ```bash
   npm install
   npm start
   ```
4. เปิด http://localhost:3000 (ครั้งแรกจะสร้างข้อมูลจำลอง ~40,000 ออเดอร์ ใช้เวลาไม่กี่วินาที)

อื่น ๆ: `npm run dev` (รีสตาร์ตอัตโนมัติเมื่อแก้โค้ด), `npm test`, `npm run seed` (สร้างข้อมูลใหม่), กด F5 เพื่อ Debug

## เข้าสู่ระบบและให้คนอื่นดู
- เปิดครั้งแรก Terminal จะแสดงรหัสของบัญชี `admin` (แสดงครั้งเดียว) หรือกำหนดเองด้วย env `ADMIN_PASSWORD`
- ลืมรหัส: `npm run reset-admin`
- admin เพิ่มบัญชีให้คนอื่นได้ที่เมนู **ผู้ใช้**
- เครื่องอื่นใน Wi-Fi เดียวกันเปิดตาม URL ที่ Terminal แสดง (Windows อาจถามเรื่อง Firewall ให้อนุญาตเฉพาะ Private network)
- ถ้าจะเปิดผ่านอินเทอร์เน็ต ต้องมี HTTPS และตั้ง `COOKIE_SECURE=1` (ถ้าอยู่หลัง reverse proxy ตั้ง `TRUST_PROXY=1` ด้วย)

| สิทธิ์ | ดูรายงาน | ส่งออกไฟล์ | ระบบข้อมูล | จัดการผู้ใช้ |
|---|---|---|---|---|
| admin | ทุกสาขา | ได้ | ได้ | ได้ |
| ผู้บริหาร | ทุกสาขา | ได้ | ได้ | – |
| ผู้จัดการสาขา | สาขาตัวเอง | ได้ | – | – |
| ผู้ชม | ทุกสาขาหรือสาขาที่กำหนด | – | – | – |

## เมนู
ภาพรวม · ยอดรายวัน (เลือกวันได้ เทียบเมื่อวานและสัปดาห์ก่อน) · เปรียบเทียบสาขา · ส่งออกไฟล์ · ระบบข้อมูล · ผู้ใช้

## โครงสร้าง
```
server/
  index.js      Express + routes, RBAC, validation, structured log, scheduler
  db.js         schema (ตารางธุรกรรม / ตารางสรุป rpt_* / checkpoint / export_jobs)
  aggregate.js  incremental + full + reconcile (idempotent)
  reports.js    query รายงาน (อ่านตารางสรุปเท่านั้น)
  exporter.js   Export service: queue, batch write (CSV/XLSX/PDF), retry, signed URL, cleanup
  fonts/        ฟอนต์ Sarabun (OFL) สำหรับ PDF ภาษาไทย
  cache.js      TTL cache (เปลี่ยนเป็น Redis ได้)
  seed.js       ข้อมูลจำลองร้านกาแฟ 6 สาขา 120 วัน
public/         หน้าเว็บ (HTML/CSS/JS ล้วน ไม่ต้อง build)
test/           ทดสอบความถูกต้องของ aggregation
```

## ตัวอย่างนี้ตรงกับหัวข้อในภาพอย่างไร
| หลักการ | ในโค้ด |
|---|---|
| แยก Read/Write + Pre-aggregate | รายงานทุกตัวอ่านจาก `rpt_*` ใน `reports.js` |
| Aggregation job แบบ Idempotent | `aggregate.js` คำนวณทั้งวันของกลุ่มที่กระทบใหม่ ไม่ใช้ `+=` มีเทสต์รันซ้ำ |
| Reconcile ตอนกลางคืน | `reconcile()` + scheduler ตี 2 เวลาไทย |
| Export แบบ Async | `exporter.js` คิว, batch, retry 3 ครั้ง, จำกัด 2 งานพร้อมกันต่อ tenant |
| ระวัง N+1 / Index | query เป็น GROUP BY ครั้งเดียว มี index ตรงเงื่อนไข filter |
| Multi-tenancy / Branch scoping | ทุก query มี `tenant_id` + `branch_id IN (...)` จาก scope ของผู้ใช้ |
| Security | validate วันที่และช่วงสูงสุด 366 วัน, rate limit, กัน CSV injection, signed URL |
| Observability | `x-correlation-id`, log JSON, `/health`, `/ready`, แสดงความสดของข้อมูลบนหน้าเว็บ |

## ข้อจำกัดของเดโมนี้ (ต้องทำเพิ่มเมื่อใช้งานจริง)
- ข้อมูลยังเป็นข้อมูลจำลอง ต้องต่อกับระบบขายจริงก่อนใช้งาน
- ใช้ SQLite เพื่อให้รันง่าย ถ้าย้ายไป PostgreSQL ให้เพิ่ม Read Replica, `pg_advisory_lock` กัน job ซ้อน, และ partition ตาราง `orders` ตามเดือน
- Cache อยู่ใน memory ของ process เดียว ใช้หลายเครื่องให้ย้ายไป Redis
- PDF จำกัด 5,000 แถวต่อไฟล์ (รายการออเดอร์ดิบช่วงยาว ๆ ให้ใช้ XLSX/CSV) และ XLSX เขียนแบบ streaming ได้หลักแสนแถว
- ตั้งค่าได้ด้วย env: `PORT`, `DB_FILE`, `AGG_INTERVAL_SEC`, `URL_SECRET`
