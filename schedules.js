// 모니터링 자동 실행 시각(KST)을 한 곳에서 관리한다.
// 각 프로그램(순위 체크·스레드·카페 댓글 등)이 register()로 자신을 등록하고,
// 스케줄러는 getHour()로 "지금 설정된 시각"을 매번 읽는다.
// 핵심 규칙: 한 시각은 한 프로그램만 쓸 수 있다(중복 금지) → 동시 실행으로 메모리가 몰리는 것을 막는다.
// 저장: DATA_DIR/schedules.json 의 { hours: { [programId]: 0~23 } }
const fs = require("fs");
const path = require("path");

function mount(app, { dataDir } = {}) {
  const file = path.join(dataDir, "schedules.json");
  const registry = []; // { id, label, defaultHour } — 등록 순서 유지

  function load() {
    try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { /* 새로 시작 */ }
    return { hours: {} };
  }
  function save(d) { try { fs.writeFileSync(file, JSON.stringify(d, null, 2)); } catch { /* 저장 실패는 무시 */ } }

  function register(id, label, defaultHour) {
    if (!registry.some((r) => r.id === id)) registry.push({ id, label, defaultHour: Number(defaultHour) || 0 });
  }
  function getHour(id) {
    const h = load().hours[id];
    if (Number.isInteger(h) && h >= 0 && h <= 23) return h;
    const r = registry.find((x) => x.id === id);
    return r ? r.defaultHour : null;
  }
  const programsView = () => registry.map((r) => ({ id: r.id, label: r.label, hour: getHour(r.id) }));

  const requireAdmin = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" }));

  app.get("/api/schedules", requireAdmin, (req, res) => res.json({ programs: programsView() }));
  app.post("/api/schedules", requireAdmin, (req, res) => {
    const b = req.body || {};
    const id = String(b.id || "");
    const hour = Number(b.hour);
    if (!registry.some((r) => r.id === id)) return res.status(404).json({ error: "not_found", message: "알 수 없는 프로그램입니다." });
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return res.status(400).json({ error: "invalid_input", message: "0~23 사이 시각을 선택하세요." });
    const conflict = registry.find((r) => r.id !== id && getHour(r.id) === hour); // 같은 시각을 쓰는 다른 프로그램
    if (conflict) return res.status(409).json({ error: "conflict", message: `${hour}시는 이미 "${conflict.label}"에서 사용 중입니다. 다른 시각을 선택하세요.` });
    const d = load();
    (d.hours ??= {})[id] = hour;
    save(d);
    res.json({ ok: true, programs: programsView() });
  });

  return { register, getHour };
}

module.exports = { mount };
