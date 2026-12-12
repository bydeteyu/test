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

  // 노출 알림 모니터처럼 분 단위(HH:MM) 시각을 쓰는 하위 작업도 "사용 중 시각"에 포함시키기 위한 공급자.
  let extraProvider = null;
  const setExtraTimes = (fn) => { extraProvider = fn; };
  const hhmm = (h) => `${String(h).padStart(2, "0")}:00`;
  // excludeId 를 뺀, 지금 사용 중인 모든 실행 시각 [{id, time:"HH:MM", label}] (프로그램 HH:00 + 하위 작업 HH:MM)
  function occupied(excludeId) {
    const out = [];
    for (const r of registry) if (r.id !== excludeId) { const h = getHour(r.id); if (h != null) out.push({ id: r.id, label: r.label, time: hhmm(h) }); }
    if (extraProvider) { try { for (const e of extraProvider() || []) if (e && e.id !== excludeId && e.time) out.push({ id: e.id, label: e.label || "", time: e.time }); } catch { /* 공급자 오류 무시 */ } }
    return out;
  }

  const requireAdmin = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" }));

  app.get("/api/schedules", requireAdmin, (req, res) => res.json({ programs: programsView(), occupied: occupied(null) }));
  app.post("/api/schedules", requireAdmin, (req, res) => {
    const b = req.body || {};
    const id = String(b.id || "");
    const hour = Number(b.hour);
    if (!registry.some((r) => r.id === id)) return res.status(404).json({ error: "not_found", message: "알 수 없는 프로그램입니다." });
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return res.status(400).json({ error: "invalid_input", message: "0~23 사이 시각을 선택하세요." });
    const conflict = occupied(id).find((o) => o.time === hhmm(hour)); // 같은 시각을 쓰는 다른 프로그램/모니터
    if (conflict) return res.status(409).json({ error: "conflict", message: `${hour}시는 이미 "${conflict.label}"에서 사용 중입니다. 다른 시각을 선택하세요.` });
    const d = load();
    (d.hours ??= {})[id] = hour;
    save(d);
    res.json({ ok: true, programs: programsView() });
  });

  return { register, getHour, occupied, setExtraTimes };
}

module.exports = { mount };
