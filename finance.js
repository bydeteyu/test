// 경영관리(입출금 관리): 수입/지출 내역을 기록하고 월별 합계·잔액을 본다.
// 마스터 계정(auth.requireMaster)만 접근할 수 있다. 일반 관리자(admin)는 페이지·API 모두 차단.
// 데이터 보호: ① 삭제는 "숨김"일 뿐 실제로 지우지 않고(복구 가능) ② 모든 추가/수정/삭제/복구를 finance-log.jsonl 에 덧붙여 기록하며
// ③ 쓰기 전에 하루 1회 finance-backups/ 에 스냅샷을 남기고 ④ 전체 백업 파일(JSON)을 내려받을 수 있다. 파일은 DATA_DIR(영구 볼륨)에 저장된다.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // KST
const intOf = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : null; };
const clean = (s, n = 200) => String(s == null ? "" : s).trim().slice(0, n);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function summarize(entries) {
  let income = 0, expense = 0;
  for (const e of entries) { if (e.type === "in") income += e.amount || 0; else expense += e.amount || 0; }
  return { income, expense, net: income - expense };
}

// 월(YYYY-MM)의 직전 달
const prevMonth = (m) => { const [y, mo] = m.split("-").map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`; };

// 구분+분류+거래처 단위로 이번 달과 비교 기준(전월, 전월이 없으면 가장 최근에 기록된 달)을 비교한다.
// 예: 인건비·병득 10월 6,000,000 → 11월 6,500,000 = +500,000
//     인건비·양기웅 10월 없음, 5월 3,500,000(최근) → 11월 4,200,000 = +700,000
function compareMonths(entries, month) {
  const pm = prevMonth(month);
  const groups = new Map(); // key -> { type, category, counterparty, months: Map(YYYY-MM -> 합계) }
  for (const e of entries) {
    const m = e.date.slice(0, 7);
    if (m > month) continue; // 선택한 달 이후는 제외
    const key = [e.type, e.category || "", e.counterparty || ""].join("\u0001");
    let g = groups.get(key);
    if (!g) { g = { type: e.type, category: e.category || "", counterparty: e.counterparty || "", months: new Map() }; groups.set(key, g); }
    g.months.set(m, (g.months.get(m) || 0) + (e.amount || 0));
  }
  const items = [];
  for (const g of groups.values()) {
    const current = g.months.get(month) || 0;
    const previous = g.months.get(pm) || 0;
    // 전월 기록이 없으면 그 이전 달 중 가장 최근에 기록된 달을 비교 기준으로 쓴다
    let recent = null, recentMonth = null;
    if (!previous) {
      const priors = [...g.months.keys()].filter((m) => m < month).sort(); // 오름차순
      if (priors.length) { recentMonth = priors[priors.length - 1]; recent = g.months.get(recentMonth); }
    }
    if (!(current > 0 || previous > 0)) continue; // 이번 달·전월 둘 다 없으면 표시 안 함
    const base = previous || recent || 0;
    const baseMonth = previous ? pm : recentMonth;
    items.push({ type: g.type, category: g.category, counterparty: g.counterparty, current, previous, recent, recentMonth, base, baseMonth, diff: current - base });
  }
  items.sort((a, b) => (a.type === b.type ? (a.category + a.counterparty).localeCompare(b.category + b.counterparty, "ko") : a.type === "out" ? -1 : 1));
  return { previousMonth: pm, items };
}

function mount(app, { dataDir, auth } = {}) {
  const requireMaster = auth ? auth.requireMaster : (req, res, next) => next();
  const file = path.join(dataDir || ".", "finance.json");
  const logFile = path.join(dataDir || ".", "finance-log.jsonl");
  const snapDir = path.join(dataDir || ".", "finance-backups");
  const load = () => { try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { /* 새로 시작 */ } return { entries: [] }; };
  // 하루 첫 쓰기 전에 직전 상태를 스냅샷으로 보관(최근 90개 유지), 저장은 임시 파일 → 교체 방식으로 중간에 끊겨도 깨지지 않게 한다.
  function snapshot() {
    try {
      if (!fs.existsSync(file)) return;
      fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
      const dst = path.join(snapDir, `finance-${today()}.json`);
      if (!fs.existsSync(dst)) fs.copyFileSync(file, dst);
      const olds = fs.readdirSync(snapDir).filter((f) => /^finance-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const f of olds.slice(0, Math.max(0, olds.length - 90))) fs.unlinkSync(path.join(snapDir, f));
    } catch { /* 스냅샷 실패가 저장을 막지는 않는다 */ }
  }
  function save(db) {
    snapshot();
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  // 되돌릴 수 없는 작업(영구 삭제) 직전의 데이터를 시각이 붙은 별도 파일로 보관
  function safetyCopy(tag) {
    try {
      if (!fs.existsSync(file)) return;
      fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
      fs.copyFileSync(file, path.join(snapDir, `finance-before-${tag}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
    } catch { /* 보관 실패가 작업을 막지는 않는다 */ }
  }
  const record = (req, action, before, after) => {
    const row = { at: new Date().toISOString(), by: (req.user && req.user.username) || "", action, id: (after || before || {}).id, before: before || null, after: after || null };
    try { fs.appendFileSync(logFile, JSON.stringify(row) + "\n", { mode: 0o600 }); } catch { /* 기록 실패는 무시 */ }
  };
  const readLog = () => { try { return fs.readFileSync(logFile, "utf-8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
  // 분류/거래처 드롭다운 목록. 아직 저장된 목록이 없으면(기존 데이터) 입력된 값들로 시작한다.
  const uniq = (a) => [...new Set(a.filter(Boolean))];
  const getOptions = (db) => db.options || { categories: uniq(db.entries.map((e) => e.category)), counterparties: uniq(db.entries.map((e) => e.counterparty)) };
  const KINDS = { category: "categories", counterparty: "counterparties" };
  function ensureOption(db, kind, name) {
    const o = (db.options = getOptions(db));
    if (name && !o[KINDS[kind]].includes(name)) o[KINDS[kind]].push(name);
  }
  const sorted = (list) => list.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (a.createdAt < b.createdAt ? 1 : -1)));

  // 페이지: 마스터가 아니면 홈으로 (정적 파일 서빙보다 먼저 등록됨)
  app.get(["/finance.html", "/finance"], (req, res, next) => (auth && !auth.isMaster(req) ? res.redirect("/home.html") : next()));

  app.get("/api/finance", requireMaster, (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? req.query.month : null;
    const all = load().entries.filter((e) => !e.deletedAt); // 삭제(숨김) 처리된 내역은 목록·합계에서 제외
    const list = sorted(month ? all.filter((e) => e.date.startsWith(month)) : all);
    res.json({ entries: list, summary: summarize(list), total: summarize(all), compare: month ? compareMonths(all, month) : null });
  });

  // 분류·거래처 드롭다운 목록 (추가/제거). 제거해도 이미 기록된 내역은 바뀌지 않는다.
  app.get("/api/finance/options", requireMaster, (req, res) => res.json(getOptions(load())));
  app.post("/api/finance/options", requireMaster, (req, res) => {
    const kind = req.body && req.body.kind, name = clean(req.body && req.body.name, 40);
    if (!KINDS[kind] || !name) return res.status(400).json({ error: "invalid_input", message: "추가할 이름을 입력하세요." });
    const db = load();
    const had = getOptions(db)[KINDS[kind]].includes(name);
    ensureOption(db, kind, name);
    if (!had) { save(db); record(req, "option_add", null, { id: `option:${kind}:${name}`, kind, name }); }
    res.status(had ? 200 : 201).json(db.options || getOptions(db));
  });
  app.delete("/api/finance/options", requireMaster, (req, res) => {
    const kind = req.query.kind, name = clean(req.query.name, 40);
    if (!KINDS[kind]) return res.status(400).json({ error: "invalid_input" });
    const db = load();
    const o = (db.options = getOptions(db));
    if (o[KINDS[kind]].includes(name)) { o[KINDS[kind]] = o[KINDS[kind]].filter((x) => x !== name); save(db); record(req, "option_remove", { id: `option:${kind}:${name}`, kind, name }, null); }
    res.json(o);
  });
  // 분류·거래처 이름 수정(변경): 목록뿐 아니라 이미 기록된 내역(삭제된 것 포함)의 값도 함께 바꾼다.
  app.patch("/api/finance/options", requireMaster, (req, res) => {
    const b = req.body || {};
    const kind = b.kind, max = kind === "counterparty" ? 80 : 40;
    const from = clean(b.from, max), to = clean(b.to, max);
    if (!KINDS[kind] || !from || !to) return res.status(400).json({ error: "invalid_input", message: "수정할 이름을 입력하세요." });
    const db = load();
    const o = (db.options = getOptions(db));
    const listKey = KINDS[kind];
    if (!o[listKey].includes(from)) return res.status(404).json({ error: "not_found", message: "목록에 없는 이름입니다." });
    if (from === to) return res.json({ ...o, changed: 0 });
    o[listKey] = o[listKey].map((x) => (x === from ? to : x)).filter((x, i, a) => a.indexOf(x) === i); // 이름 변경 + 중복 병합(순서 유지)
    const field = kind === "category" ? "category" : "counterparty";
    let changed = 0;
    for (const e of db.entries) if ((e[field] || "") === from) { e[field] = to; changed++; } // 기록된 내역의 값도 함께 변경
    save(db);
    record(req, "option_rename", { id: `option:${kind}:${from}`, kind, name: from }, { id: `option:${kind}:${to}`, kind, name: to, entries: changed });
    res.json({ ...o, changed });
  });

  // 삭제(숨김)된 내역 목록 — 여기서 복구할 수 있다
  app.get("/api/finance/deleted", requireMaster, (req, res) => res.json({ entries: sorted(load().entries.filter((e) => e.deletedAt)) }));

  // 변경 기록(최신순). 추가/수정/삭제/복구마다 누가 언제 무엇을 바꿨는지 남는다.
  app.get("/api/finance/log", requireMaster, (req, res) => res.json({ log: readLog().reverse().slice(0, Math.min(500, Number(req.query.limit) || 100)) }));

  // 전체 백업 파일(JSON): 삭제된 내역과 변경 기록까지 모두 포함
  app.get("/api/finance/backup", requireMaster, (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="finance-backup-${today()}.json"`);
    res.send(JSON.stringify({ exportedAt: new Date().toISOString(), entries: load().entries, log: readLog() }, null, 2));
  });

  app.get("/api/finance/csv", requireMaster, (req, res) => {
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["날짜", "구분", "금액", "분류", "거래처", "메모"].map(q).join(",")];
    for (const e of sorted(load().entries.filter((x) => !x.deletedAt)).reverse()) rows.push([e.date, e.type === "in" ? "입금" : "출금", e.amount, e.category, e.counterparty, e.note].map(q).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="finance.csv"');
    res.send("﻿" + rows.join("\r\n"));
  });

  function readBody(b, base = {}) {
    const out = { ...base };
    if (b.type !== undefined) { if (b.type !== "in" && b.type !== "out") return { error: "구분은 입금/출금 중 하나여야 합니다." }; out.type = b.type; }
    if (b.amount !== undefined) { const n = intOf(b.amount); if (n == null || n <= 0) return { error: "금액을 0보다 큰 숫자로 입력하세요." }; out.amount = n; }
    if (b.date !== undefined) { if (!DATE_RE.test(String(b.date))) return { error: "날짜 형식이 올바르지 않습니다." }; out.date = b.date; }
    if (b.category !== undefined) out.category = clean(b.category, 40);
    if (b.counterparty !== undefined) out.counterparty = clean(b.counterparty, 80);
    if (b.note !== undefined) out.note = clean(b.note, 300);
    return { value: out };
  }

  app.post("/api/finance", requireMaster, (req, res) => {
    const b = req.body || {};
    if (b.type === undefined || b.amount === undefined) return res.status(400).json({ error: "invalid_input", message: "구분과 금액을 입력하세요." });
    const r = readBody({ date: today(), ...b }, { id: crypto.randomUUID(), category: "", counterparty: "", note: "", createdAt: new Date().toISOString() });
    if (r.error) return res.status(400).json({ error: "invalid_input", message: r.error });
    const db = load();
    db.entries.push(r.value);
    ensureOption(db, "category", r.value.category);
    ensureOption(db, "counterparty", r.value.counterparty);
    save(db);
    record(req, "create", null, r.value);
    res.status(201).json({ entry: r.value });
  });

  app.patch("/api/finance/:id", requireMaster, (req, res) => {
    const db = load();
    const i = db.entries.findIndex((x) => x.id === req.params.id && !x.deletedAt);
    if (i < 0) return res.status(404).json({ error: "not_found" });
    const before = db.entries[i];
    const r = readBody(req.body || {}, before);
    if (r.error) return res.status(400).json({ error: "invalid_input", message: r.error });
    db.entries[i] = r.value;
    save(db);
    record(req, "update", before, r.value);
    res.json({ entry: r.value });
  });

  app.delete("/api/finance/:id", requireMaster, (req, res) => {
    const db = load();
    const e = db.entries.find((x) => x.id === req.params.id && !x.deletedAt);
    if (!e) return res.json({ ok: true, removed: 0 });
    const before = { ...e };
    e.deletedAt = new Date().toISOString(); // 실제로 지우지 않고 숨김 처리 (복구 가능)
    e.deletedBy = (req.user && req.user.username) || "";
    save(db);
    record(req, "delete", before, e);
    res.json({ ok: true, removed: 1 });
  });

  // 영구 삭제: 이미 "삭제된 내역"에 있는 것만 가능. 복구할 수 없으므로 직전 상태를 별도 스냅샷으로 남기고 변경 기록에도 남긴다.
  app.delete("/api/finance/:id/purge", requireMaster, (req, res) => {
    const db = load();
    const e = db.entries.find((x) => x.id === req.params.id && x.deletedAt);
    if (!e) return res.status(404).json({ error: "not_found", message: "삭제된 내역에서만 영구 삭제할 수 있습니다." });
    safetyCopy("purge");
    db.entries = db.entries.filter((x) => x.id !== e.id);
    save(db);
    record(req, "purge", { ...e }, null);
    res.json({ ok: true });
  });

  // 변경 기록 초기화: 기존 기록 파일은 finance-backups/ 로 옮겨 보관하고, 새 기록은 "초기화" 한 줄로 시작한다.
  app.post("/api/finance/log/reset", requireMaster, (req, res) => {
    const n = readLog().length;
    try {
      if (fs.existsSync(logFile)) {
        fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
        fs.renameSync(logFile, path.join(snapDir, `finance-log-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`));
      }
    } catch (e) { return res.status(500).json({ error: "reset_failed", message: "기록 파일을 보관하지 못해 초기화하지 않았습니다." }); }
    record(req, "log_reset", null, { id: "log", cleared: n });
    res.json({ ok: true, cleared: n });
  });

  app.post("/api/finance/:id/restore", requireMaster, (req, res) => {
    const db = load();
    const e = db.entries.find((x) => x.id === req.params.id && x.deletedAt);
    if (!e) return res.status(404).json({ error: "not_found" });
    const before = { ...e };
    delete e.deletedAt; delete e.deletedBy;
    save(db);
    record(req, "restore", before, e);
    res.json({ entry: e });
  });

  return { load };
}

module.exports = { mount, summarize };
