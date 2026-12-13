// 카페 문의글 찾기: 주제·니즈어 키워드로 네이버 통합검색을 확인해, 최근 올라온
// "문의/질문/추천" 성격의 카페글을 골라낸다. 처음 보는 글만(중복 제거) 슬랙으로 알려
// 답변으로 자연스럽게 참여할 수 있게 돕는다. (work2naeil 내 신규 프로그램)
//  - 모니터 = { 이름 + 주제 키워드 + 슬랙 웹훅 + 실행 시각 여러 개(수동 지정) }
//  - 문의글 판별 = 제목의 질문 신호(추천/문의/어디/있을까요/? 등) 패턴 매칭
//  - 새 글만 알림 = 이미 본 글 URL을 전역으로 기억해, 다음 확인 때 처음 보는 것만
//  - 파싱/네이버 조회는 카페글 노출 알림(cafe-alert)의 로직을 재사용(브라우저 없이 HTTP)
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseCafePosts, isRecent } = require("./cafe-alert");
const { fetchHtml } = require("./rank-tracker/core");

// ── 문의글 판별: 제목에 아래 "질문/의뢰 신호"가 있으면 문의글로 본다 ──
const INQUIRY_RE = /(추천|문의|여쭤|여쭙|질문|어디(?:가|서|에|로|야|를)?|어느|어떤|어때요?|괜찮(?:나요|을까|은가|은지)|있나요|있을까|있는\s*곳|하는\s*곳|잘\s*하는|잘하는곳|알려\s*주|가르쳐\s*주|궁금|고민|찾고\s*있|찾습니다|찾아요|해보신\s*분|받아보신\s*분|다녀오신|가보신|후기\s*(?:좀|있)|좋을까요?|좋은\s*곳|어떨까요?|비교|\bvs\b|부탁\s*드|해\s*주실\s*분|도와\s*주세요|조언|정보\s*(?:좀|공유)|\?)/i;
const isInquiry = (title) => INQUIRY_RE.test(String(title || ""));

const SEARCH_URL = (kw) => `https://search.naver.com/search.naver?query=${encodeURIComponent(kw)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_ATTEMPTS = Number(process.env.CAFE_INQUIRY_ATTEMPTS || 3);  // 키워드당 최대 시도
const RETRY_MS = Number(process.env.CAFE_INQUIRY_RETRY_MS || 8000);   // 403/429 후 재시도 대기
const DELAY_MS = Number(process.env.CAFE_INQUIRY_DELAY_MS || 3000);   // 키워드 사이 지연(차단 방지)
const MAX_SEEN = Number(process.env.CAFE_INQUIRY_MAX_SEEN || 5000);   // 기억할 URL 최대 수
const SLACK_MAX = 20;                                                  // 슬랙 한 번에 나열할 새 글 최대
const APP_BASE_URL = (process.env.APP_BASE_URL || "https://test-production-f232.up.railway.app").replace(/\/+$/, "");
const DEFAULT_SLACK = process.env.SLACK_WEBHOOK_URL || "";
const VALID_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_LABEL = { daily: "매일", mon: "매주 월요일", tue: "매주 화요일", wed: "매주 수요일", thu: "매주 목요일", fri: "매주 금요일", sat: "매주 토요일", sun: "매주 일요일" };
const MAX_TIMES = 24; // 모니터당 실행 시각 최대 개수

const kst = () => new Date(Date.now() + 9 * 3600e3);
const todayKST = () => kst().toISOString().slice(0, 10);
const nowHM = () => `${String(kst().getUTCHours()).padStart(2, "0")}:${String(kst().getUTCMinutes()).padStart(2, "0")}`;
const dowKST = () => VALID_DAYS[(kst().getUTCDay() + 6) % 7];

const clean = (s, n = 200) => String(s == null ? "" : s).trim().slice(0, n);
function normTime(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
  if (m) { const h = +m[1], mi = +m[2]; if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`; }
  return null;
}
// 실행 시각 목록 정규화: 유효한 HH:MM만, 중복 제거, 정렬, 최대 개수 제한. 비면 ["09:00"].
function normTimes(v) {
  const arr = Array.isArray(v) ? v : (typeof v === "string" ? v.split(/[\s,]+/) : []);
  const out = [...new Set(arr.map(normTime).filter(Boolean))].sort();
  return out.length ? out.slice(0, MAX_TIMES) : ["09:00"];
}
const normDay = (v) => (VALID_DAYS.includes(String(v || "").trim().toLowerCase()) || v === "daily" ? String(v).trim().toLowerCase() : "daily");
const resolveWebhook = (url) => (String(url || "").trim() || DEFAULT_SLACK);

function mount(app, { dataDir } = {}) {
  const requireAdmin = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" }));
  const file = path.join(dataDir || ".", "cafe-inquiry.json");
  const MAX_HISTORY = 20;

  function load() {
    let db;
    try { if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { /* 새로 시작 */ }
    db = db || { monitors: [], history: {}, meta: {} };
    db.seen = db.seen && typeof db.seen === "object" ? db.seen : {};         // 이미 본 글 URL → 처음 본 시각
    db.answered = db.answered && typeof db.answered === "object" ? db.answered : {}; // 답변 완료 표시(URL 전역)
    return db;
  }
  function save(db) {
    // seen 이 너무 커지면 오래된 것부터 버린다
    const keys = Object.keys(db.seen);
    if (keys.length > MAX_SEEN) {
      keys.sort((a, b) => (db.seen[a] || "").localeCompare(db.seen[b] || ""));
      for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete db.seen[k];
    }
    fs.writeFileSync(file, JSON.stringify(db, null, 2));
  }
  const find = (db, id) => db.monitors.find((m) => m.id === id);

  let running = false;
  let runningId = null;
  let progress = { done: 0, total: 0 };

  // ── 키워드 하나 확인: 통합검색 → 카페글 파싱 → 최근(7일) + 문의글만 ──
  async function checkKeyword(keyword) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const posts = parseCafePosts(await fetchHtml(SEARCH_URL(keyword)))
          .filter((p) => p.recent && isInquiry(p.title));
        return { keyword, posts, error: null };
      } catch (e) {
        lastErr = e.message || "확인 실패";
        const blocked = /HTTP (403|429|5\d\d)/.test(lastErr);
        if (attempt < MAX_ATTEMPTS && blocked) await sleep(RETRY_MS);
        else if (!blocked) break;
      }
    }
    return { keyword, posts: [], error: lastErr };
  }

  // 모니터 1회 확인: 키워드들을 돌며 문의글을 모아, 처음 보는 것만 슬랙으로 알린다.
  async function checkMonitor(monitor, { notify = true } = {}) {
    const ranAt = kst().toISOString().slice(0, 16).replace("T", " ") + " KST";
    const kws = monitor.keywords || [];
    progress = { done: 0, total: kws.length };
    const errors = [];
    const byUrl = new Map(); // 이번 실행에서 모은 문의글(URL 중복 제거)
    for (let i = 0; i < kws.length; i++) {
      const r = await checkKeyword(kws[i]);
      if (r.error) errors.push({ keyword: kws[i], error: r.error });
      for (const p of r.posts) if (!byUrl.has(p.link)) byUrl.set(p.link, { ...p, keyword: kws[i] });
      progress.done++;
      if (i < kws.length - 1) await sleep(DELAY_MS);
    }
    const found = [...byUrl.values()];

    // 저장 직전 재로딩(실행 중 변경 대비)
    const db = load();
    const cur = find(db, monitor.id);
    const seeded = !!(cur && cur.seeded);
    // 처음 보는 글만 선별
    const fresh = found.filter((p) => !db.seen[p.link]);
    const nowIso = new Date().toISOString();
    for (const p of found) if (!db.seen[p.link]) db.seen[p.link] = nowIso; // 전부 "봤음"으로 기록

    const summary = {
      ranAt, keywordsChecked: kws.length,
      found: found.length, newCount: fresh.length,
      seeded, posts: fresh, errors, notified: false, notifyError: null,
    };

    // 최초 실행은 기준선만 잡고 과거 글 폭주를 막는다(알림 생략)
    if (!seeded) {
      summary.baseline = true;
      if (cur) cur.seeded = true;
      if (notify) {
        const webhook = resolveWebhook(monitor.slackWebhookUrl);
        if (webhook) { try { await sendSlack(webhook, `*[${monitor.name}] 카페 문의글 찾기 — 기준선 설정 완료 (${ranAt})*\n기존 문의글 ${found.length}건을 기록했어요. 지금부터 *새로 올라오는 문의글만* 알립니다.`); summary.notified = true; } catch (e) { summary.notifyError = e.message; } }
      }
    } else if (notify && fresh.length) {
      const webhook = resolveWebhook(monitor.slackWebhookUrl);
      if (webhook) { try { await sendSlack(webhook, buildDigest(monitor, ranAt, fresh)); summary.notified = true; } catch (e) { summary.notifyError = e.message || "슬랙 전송 실패"; } }
      else summary.notifyError = "슬랙 웹훅이 설정되지 않아 전송을 건너뜀";
    }

    const hist = (db.history[monitor.id] ??= []);
    hist.push(summary);
    if (hist.length > MAX_HISTORY) db.history[monitor.id] = hist.slice(-MAX_HISTORY);
    if (cur) cur.lastRunAt = ranAt;
    save(db);
    return summary;
  }

  function buildDigest(monitor, ranAt, fresh) {
    const monitorUrl = `${APP_BASE_URL}/cafe-inquiry.html?monitor=${monitor.id}`;
    const lines = [`*[${monitor.name}] 새 카페 문의글 ${fresh.length}건 (${ranAt})*`, ""];
    for (const p of fresh.slice(0, SLACK_MAX)) {
      lines.push(`🔴 <${p.link}|${p.title}>`);
      lines.push(`     ${p.cafe ? p.cafe + " · " : ""}${p.date || ""}${p.keyword ? " · 🔎 " + p.keyword : ""}`);
    }
    if (fresh.length > SLACK_MAX) lines.push(`…외 ${fresh.length - SLACK_MAX}건 · <${monitorUrl}|전체 보러가기>`);
    return lines.join("\n");
  }

  async function sendSlack(webhook, text) {
    const r = await fetch(webhook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`슬랙 전송 실패(HTTP ${r.status})`);
  }

  async function runNow(id) {
    if (running) return { busy: true };
    const monitor = find(load(), id);
    if (!monitor || !(monitor.keywords || []).length) return { empty: true };
    running = true; runningId = id;
    try { await checkMonitor(monitor, { notify: true }); }
    finally { running = false; runningId = null; }
    return { ok: true };
  }

  const pub = (m, db) => {
    const hist = (db.history[m.id] || []);
    const last = hist[hist.length - 1] || null;
    const times = normTimes(m.times);
    return {
      id: m.id, name: m.name, keywordCount: (m.keywords || []).length,
      times, scheduleDay: m.scheduleDay || "daily",
      scheduleLabel: `${DAY_LABEL[m.scheduleDay || "daily"] || "매일"} ${times.join(", ")} (${times.length}회)`,
      paused: !!m.paused, seeded: !!m.seeded,
      hasOwnWebhook: !!String(m.slackWebhookUrl || "").trim(),
      slackConfigured: !!resolveWebhook(m.slackWebhookUrl),
      lastRun: last ? { ranAt: last.ranAt, found: last.found, newCount: last.newCount, baseline: !!last.baseline } : null,
      running: running && runningId === m.id,
    };
  };

  // ── API (관리자 전용) ──
  app.get("/api/cafe-inquiry/monitors", requireAdmin, (req, res) => {
    const db = load();
    res.json({ monitors: db.monitors.map((m) => pub(m, db)), running });
  });
  app.post("/api/cafe-inquiry/monitors", requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 80);
    if (!name) return res.status(400).json({ error: "invalid_input", message: "모니터 이름을 입력하세요." });
    const db = load();
    const m = {
      id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), name,
      slackWebhookUrl: clean(b.slackWebhookUrl, 300), keywords: [],
      times: normTimes(b.times), scheduleDay: normDay(b.scheduleDay),
      paused: false, seeded: false, createdAt: new Date().toISOString(),
    };
    db.monitors.push(m);
    save(db);
    res.status(201).json({ monitor: pub(m, db) });
  });
  app.patch("/api/cafe-inquiry/monitors/:id", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const b = req.body || {};
    if (typeof b.name === "string" && b.name.trim()) m.name = clean(b.name, 80);
    if (typeof b.slackWebhookUrl === "string") m.slackWebhookUrl = clean(b.slackWebhookUrl, 300);
    if (b.times !== undefined) m.times = normTimes(b.times);
    if (b.scheduleDay !== undefined) m.scheduleDay = normDay(b.scheduleDay);
    if (typeof b.paused === "boolean") m.paused = b.paused;
    save(db);
    res.json({ monitor: pub(m, db) });
  });
  app.delete("/api/cafe-inquiry/monitors/:id", requireAdmin, (req, res) => {
    const db = load();
    db.monitors = db.monitors.filter((m) => m.id !== req.params.id);
    delete db.history[req.params.id];
    save(db);
    res.json({ ok: true });
  });

  // 모니터 1개 상세(웹훅 URL 포함 — 수정 화면 칸 채우기용)
  app.get("/api/cafe-inquiry/monitors/:id", requireAdmin, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ id: m.id, name: m.name, slackWebhookUrl: m.slackWebhookUrl || "", keywords: m.keywords || [], times: normTimes(m.times), scheduleDay: m.scheduleDay || "daily", paused: !!m.paused, seeded: !!m.seeded });
  });

  // 키워드
  app.get("/api/cafe-inquiry/monitors/:id/keywords", requireAdmin, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ keywords: m.keywords || [] });
  });
  app.post("/api/cafe-inquiry/monitors/:id/keywords", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const kw = clean((req.body || {}).keyword, 100);
    if (!kw) return res.status(400).json({ error: "invalid_input", message: "키워드를 입력하세요." });
    (m.keywords ??= []);
    if (!m.keywords.includes(kw)) m.keywords.push(kw);
    save(db);
    res.json({ keywords: m.keywords });
  });
  app.post("/api/cafe-inquiry/monitors/:id/keywords/bulk", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const raw = String((req.body || {}).keywords || "");
    const add = [...new Set(raw.split(/[\n,]+/).map((k) => clean(k, 100)).filter(Boolean))];
    (m.keywords ??= []);
    for (const k of add) if (!m.keywords.includes(k)) m.keywords.push(k);
    save(db);
    res.json({ keywords: m.keywords });
  });
  app.delete("/api/cafe-inquiry/monitors/:id/keywords/:kw", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    m.keywords = (m.keywords || []).filter((k) => k !== req.params.kw);
    save(db);
    res.json({ keywords: m.keywords });
  });

  // 지금 확인(백그라운드) + 기록 + 슬랙 테스트
  app.post("/api/cafe-inquiry/monitors/:id/run", requireAdmin, (req, res) => {
    if (running) return res.status(409).json({ error: "busy" });
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    if (!(m.keywords || []).length) return res.status(400).json({ error: "no_keywords", message: "검색 키워드를 먼저 추가하세요." });
    runNow(req.params.id).catch((e) => console.error("[cafe-inquiry] run failed:", e.message));
    res.json({ started: m.keywords.length });
  });
  app.get("/api/cafe-inquiry/monitors/:id/history", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    res.json({ history: (db.history[req.params.id] || []).slice().reverse(), answered: db.answered });
  });
  // 문의글 "답변함" 표시(URL 전역). { link, answered:true/false }
  app.post("/api/cafe-inquiry/monitors/:id/answered", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    const link = String((req.body || {}).link || "").trim();
    if (!link) return res.status(400).json({ error: "invalid_input" });
    if ((req.body || {}).answered === false) delete db.answered[link]; else db.answered[link] = true;
    save(db);
    res.json({ ok: true });
  });
  app.delete("/api/cafe-inquiry/monitors/:id/history", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    db.history[req.params.id] = [];
    save(db);
    res.json({ ok: true });
  });
  app.post("/api/cafe-inquiry/monitors/:id/test-slack", requireAdmin, async (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const webhook = resolveWebhook(m.slackWebhookUrl);
    if (!webhook) return res.status(400).json({ error: "no_webhook", message: "슬랙 웹훅이 설정되지 않았습니다." });
    try { await sendSlack(webhook, `*[${m.name}]* 카페 문의글 찾기 슬랙 연결 테스트입니다. (${kst().toISOString().slice(0, 16).replace("T", " ")} KST)`); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: "slack_failed", message: e.message }); }
  });

  app.get("/api/cafe-inquiry/ping", requireAdmin, (req, res) => res.json({ running, runningId, done: progress.done, total: progress.total }));

  // ── 스케줄: 매 분, 각 모니터의 "지정 시각들" 중 지금 시각과 같고 오늘 그 시각에 아직 안 돈 것을 실행 ──
  if (process.env.CAFE_INQUIRY_AUTO !== "off") {
    setInterval(async () => {
      if (running) return;
      const db = load();
      const date = todayKST(), hm = nowHM(), dow = dowKST();
      let target = null, hitTime = null;
      for (const m of db.monitors) {
        if (m.paused || !(m.keywords || []).length) continue;
        if (!(m.scheduleDay === "daily" || m.scheduleDay === dow)) continue;
        const times = normTimes(m.times);
        if (!times.includes(hm)) continue;
        m.lastRuns = m.lastRuns || {};
        if (m.lastRuns[hm] === date) continue; // 오늘 이 시각엔 이미 실행함
        target = m; hitTime = hm; break;
      }
      if (!target) return;
      // 먼저 실행 표시를 저장해 중복 실행을 막는다
      target.lastRuns[hitTime] = date; save(db);
      running = true; runningId = target.id;
      try { await checkMonitor(find(load(), target.id), { notify: true }); }
      catch (e) { console.error("[cafe-inquiry] auto run failed:", e.message); }
      finally { running = false; runningId = null; }
    }, Number(process.env.CAFE_INQUIRY_INTERVAL_MS || 60 * 1000)).unref();
  }

  return { checkMonitor, buildDigest };
}

module.exports = { mount, isInquiry, INQUIRY_RE };
