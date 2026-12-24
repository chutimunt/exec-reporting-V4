// Cache ในหน่วยความจำ (ตัวอย่าง) — ใช้งานจริงเปลี่ยนเป็น Redis โดยคง interface เดิม
const store = new Map();

module.exports = {
  get(key) {
    const hit = store.get(key);
    if (!hit) return undefined;
    if (hit.exp < Date.now()) { store.delete(key); return undefined; }
    return hit.value;
  },
  set(key, value, ttlMs = 60_000) {
    store.set(key, { value, exp: Date.now() + ttlMs });
  },
  clear() { store.clear(); },
  size() { return store.size; },
};
