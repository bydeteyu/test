// 카페글 노출 알림: 감시 키워드로 네이버 통합검색을 확인해 노출되는 카페글을 모아
// 모니터별 슬랙 웹훅으로 알린다. (Community Monitoring(Python) 앱에서 work2naeil로 통합)
//  - 모니터 = { 이름 + 감시 키워드 목록 + 슬랙 웹훅 + 실행 시각(모니터마다 따로) }
//  - 네이버 검색은 순위 체크(rank-tracker/core.js)의 통합검색 조회를 재사용(브라우저 없이 HTTP)
//  - 모니터마다 자기 시각에 매일(또는 지정 요일) 1회 자동 실행, 동시 실행은 전역 락으로 직렬화
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const cheerio = require("cheerio");
const { fetchHtml } = require("./rank-tracker/core");

// ── 네이버 통합검색 HTML에서 카페글(제목·카페명·작성일)을 뽑는다 (원본 Python 로직 포팅) ──
const ARTICLE_NEW = /cafe\.naver\.com\/f-e\/cafes\/(\d+)\/articles\/(\d+)/;
const ARTICLE_OLD = /cafe\.naver\.com\/(?!f-e\/)([^/?#]+)\/(\d+)/;
const CAFE_HOME = /cafe\.naver\.com\/(?!f-e\/)([^/?#]+)\/?(?:[?#]|$)/;
const DATE_RE = /(\d{4}\.\s?\d{1,2}\.\s?\d{1,2}\.?|(?:방금|어제|그저께)\s*전?|\d+\s*(?:분|시간|일|주|개월|달|년)\s*전)/;
const HIDDEN_RE = /새\s*창\s*열림|동영상\s*재생|바로가기|더보기/g;
const DATE_FULL = new RegExp("^(?:" + DATE_RE.source + ")$");

function articleKey(href) {
  let m = ARTICLE_NEW.exec(href); if (m) return { key: `new:${m[1]}/${m[2]}`, slug: null, id: m[2] };
  m = ARTICLE_OLD.exec(href); if (m) return { key: `old:${m[1]}/${m[2]}`, slug: m[1], id: m[2] };
  return null;
}
const visibleText = ($, el) => { const c = $(el).clone(); c.find(".blind, [aria-hidden='true']").remove(); return c.text().replace(HIDDEN_RE, "").replace(/\s+/g, " ").trim(); };
const cleanTitle = (t) => String(t || "").replace(/\s+/g, " ").trim().replace(/[.…]{2,}$/, "").trim();
const isDateish = (t) => { const s = (t || "").trim().replace(/\.$/, ""); return !s || DATE_FULL.test(s) || /^[\d.]+$/.test(s); };
function findCafeInfo($, el) {
  for (const node of $(el).parents().toArray().slice(0, 7)) {
    let found = null;
    $(node).find("a[href]").each((_, a) => { if (found) return; const h = String($(a).attr("href") || ""); const hm = CAFE_HOME.exec(h); if (hm && !articleKey(h)) { const name = visibleText($, a); if (name) found = { name, slug: hm[1] }; } });
    if (found) return found;
  }
  return { name: "", slug: "" };
}
function findDate($, el) {
  for (const node of $(el).parents().toArray().slice(0, 6)) { const m = DATE_RE.exec($(node).text().replace(/\s+/g, " ")); if (m) return m[1].trim(); }
  return "";
}
function isRecent(d) { // 작성일이 7일 이내면 true
  if (!d) return false;
  if (/방금|어제|그저께/.test(d)) return true;
  let m;
  if (/(\d+)\s*(분|시간)\s*전/.test(d)) return true;
  if ((m = /(\d+)\s*일\s*전/.exec(d))) return +m[1] <= 7;
  if ((m = /(\d+)\s*주\s*전/.exec(d))) return +m[1] <= 1;
  if (/개월|달|년/.test(d)) return false;
  if ((m = /(\d{4})\.\s?(\d{1,2})\.\s?(\d{1,2})/.exec(d))) { const days = (Date.now() - new Date(+m[1], +m[2] - 1, +m[3]).getTime()) / 86400000; return days >= 0 && days <= 7; }
  return false;
}
function parseCafePosts(html) {
  const $ = cheerio.load(html);
  const best = new Map(), order = [];
  $("a[href]").each((_, el) => {
    const href = String($(el).attr("href") || "");
    const ak = articleKey(href);
    if (!ak) return;
    const title = cleanTitle(visibleText($, el));
    if (!title || title.length < 2) return;
    const info = findCafeInfo($, el);
    const slug = ak.slug || info.slug || "";
    const link = slug && ak.id ? `https://cafe.naver.com/${slug}/${ak.id}` : (/^https?:/.test(href) ? href : "https://" + href);
    const cand = { title, cafe: info.name || slug || "", date: findDate($, el), link };
    if (!best.has(ak.key)) { best.set(ak.key, cand); order.push(ak.key); }
    else { const cur = best.get(ak.key); if (isDateish(cur.title) && !isDateish(cand.title)) cur.title = cand.title; if (!cur.cafe && cand.cafe) cur.cafe = cand.cafe; if (!cur.date && cand.date) cur.date = cand.date; }
  });
  return order.map((k) => { const p = best.get(k); return { ...p, recent: isRecent(p.date) }; });
}
const SEARCH_URL = (kw) => `https://search.naver.com/search.naver?query=${encodeURIComponent(kw)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_ATTEMPTS = Number(process.env.CAFE_ALERT_ATTEMPTS || 3);      // 키워드당 최대 시도
const RETRY_MS = Number(process.env.CAFE_ALERT_RETRY_MS || 8000);       // 403/429 후 재시도 대기
const DELAY_MS = Number(process.env.CAFE_ALERT_DELAY_MS || 3000);       // 키워드 사이 지연
const APP_BASE_URL = (process.env.APP_BASE_URL || "https://test-production-f232.up.railway.app").replace(/\/+$/, "");
const DEFAULT_SLACK = process.env.SLACK_WEBHOOK_URL || "";
const VALID_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const DAY_LABEL = { daily: "매일", mon: "매주 월요일", tue: "매주 화요일", wed: "매주 수요일", thu: "매주 목요일", fri: "매주 금요일", sat: "매주 토요일", sun: "매주 일요일" };

const kst = () => new Date(Date.now() + 9 * 3600e3);
const todayKST = () => kst().toISOString().slice(0, 10);
const nowHM = () => `${String(kst().getUTCHours()).padStart(2, "0")}:${String(kst().getUTCMinutes()).padStart(2, "0")}`;
const dowKST = () => VALID_DAYS[(kst().getUTCDay() + 6) % 7]; // getUTCDay: 0=일 → mon..sun

const clean = (s, n = 200) => String(s == null ? "" : s).trim().slice(0, n);
function normTime(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
  if (m) { const h = +m[1], mi = +m[2]; if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`; }
  return "10:00";
}
const normDay = (v) => (VALID_DAYS.includes(String(v || "").trim().toLowerCase()) || v === "daily" ? String(v).trim().toLowerCase() : "daily");
const resolveWebhook = (url) => (String(url || "").trim() || DEFAULT_SLACK);

function mount(app, { dataDir, schedules } = {}) {
  const requireAdmin = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" }));
  const file = path.join(dataDir || ".", "cafe-alert.json");
  const MAX_HISTORY = 30;
  function load() {
    let db;
    try { if (fs.existsSync(file)) db = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { /* 새로 시작 */ }
    db = db || { monitors: [], history: {}, meta: {} };
    // "확인됨"은 URL 전역 기준(원본 Python 앱과 동일): 같은 글이 여러 모니터/키워드에 떠도 한 번만.
    db.readUrls = db.readUrls && typeof db.readUrls === "object" ? db.readUrls : {};
    // 구버전(모니터별 read) 호환: 남아 있던 링크들을 전역 확인 목록으로 접는다.
    if (db.read && typeof db.read === "object") {
      for (const id of Object.keys(db.read)) for (const link of Object.keys(db.read[id] || {})) db.readUrls[link] = true;
    }
    return db;
  }
  function save(db) { fs.writeFileSync(file, JSON.stringify(db, null, 2)); }
  const find = (db, id) => db.monitors.find((m) => m.id === id);

  let running = false;
  let runningId = null;
  let progress = { done: 0, total: 0 }; // "지금 확인" 진행률

  // 공유 스케줄에 이 앱의 모니터 시각을 "사용 중"으로 알린다. 중지된 모니터는 실제로 안 돌므로 제외(그 시간대는 재사용 가능).
  if (schedules && schedules.setExtraTimes) schedules.setExtraTimes(() => load().monitors.filter((m) => !m.paused).map((m) => ({ id: m.id, label: m.name, time: m.scheduleTime || "10:00" })));
  // 이미 사용 중인 실행 시각 목록(HH:MM). excludeId(수정 중 모니터)는 제외. 순위·스레드·카페댓글 + 실행 중 모니터만 포함(중지는 제외).
  function occupiedTimes(excludeId) {
    if (schedules && schedules.occupied) return schedules.occupied(excludeId);
    return load().monitors.filter((m) => m.id !== excludeId && !m.paused).map((m) => ({ id: m.id, label: m.name, time: m.scheduleTime || "10:00" }));
  }
  const isTaken = (time, excludeId) => occupiedTimes(excludeId).some((o) => o.time === time);
  // 겹치지 않는 첫 30분 슬롯(없으면 "10:00")
  function firstFreeTime() {
    for (let h = 7; h < 24; h++) for (const mm of ["00", "30"]) { const t = `${String(h).padStart(2, "0")}:${mm}`; if (!isTaken(t, null)) return t; }
    return "10:00";
  }

  // ── 노출 확인: 키워드마다 통합검색의 카페글을 모은다 ──
  // 네이버가 연속 요청을 403/429로 막으므로, 키워드 하나당 재시도(백오프)하고 키워드 사이엔 지연을 둔다.
  async function checkKeyword(keyword) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try { return { keyword, posts: parseCafePosts(await fetchHtml(SEARCH_URL(keyword))), error: null }; }
      catch (e) {
        lastErr = e.message || "확인 실패";
        const blocked = /HTTP (403|429|5\d\d)/.test(lastErr);
        if (attempt < MAX_ATTEMPTS && blocked) await sleep(RETRY_MS); // 차단류만 재시도
        else if (!blocked) break; // 그 외 오류는 바로 포기
      }
    }
    return { keyword, posts: [], error: lastErr };
  }

  async function checkMonitor(monitor, { notify = true } = {}) {
    const ranAt = kst().toISOString().slice(0, 16).replace("T", " ") + " KST";
    const results = [];
    const kws = monitor.keywords || [];
    progress = { done: 0, total: kws.length };
    for (let i = 0; i < kws.length; i++) {
      results.push(await checkKeyword(kws[i]));
      progress.done++;
      if (i < kws.length - 1) await sleep(DELAY_MS); // 키워드 사이 지연(차단 방지)
    }
    const totalHits = results.reduce((n, r) => n + (r.error ? 0 : r.posts.length), 0);
    const summary = { ranAt, keywordsChecked: (monitor.keywords || []).length, totalHits, results, notified: false, notifyError: null };
    if (notify && (monitor.keywords || []).length) {
      const webhook = resolveWebhook(monitor.slackWebhookUrl);
      if (webhook) {
        try { await sendSlack(webhook, buildDigest(monitor, ranAt, results)); summary.notified = true; }
        catch (e) { summary.notifyError = e.message || "슬랙 전송 실패"; }
      } else summary.notifyError = "슬랙 웹훅이 설정되지 않아 전송을 건너뜀";
    }
    // 저장 직전 재로딩(실행 중 변경 대비)
    const db = load();
    const hist = (db.history[monitor.id] ??= []);
    hist.push(summary);
    if (hist.length > MAX_HISTORY) db.history[monitor.id] = hist.slice(-MAX_HISTORY);
    const cur = find(db, monitor.id);
    if (cur) cur.lastAutoDate = todayKST();
    save(db);
    return summary;
  }

  function buildDigest(monitor, ranAt, results) {
    const totalHits = results.reduce((n, r) => n + (r.error ? 0 : r.posts.length), 0);
    const monitorUrl = `${APP_BASE_URL}/cafe-alert.html?monitor=${monitor.id}`;
    const lines = [`*[${monitor.name}] 네이버 카페글 노출 알림 (${ranAt})*`, `총 ${results.length}개 키워드 확인 · ${totalHits}건 노출`, ""];
    for (const r of results) {
      if (r.error) { lines.push(`⚠️ *${r.keyword}* — 확인 실패: ${r.error}`); continue; }
      if (!r.posts.length) { lines.push(`⬜ *${r.keyword}* — 통합검색 노출 없음`); continue; }
      lines.push(`✅ *${r.keyword}* — ${r.posts.length}건 노출`);
      for (const p of r.posts.slice(0, 5)) lines.push(`    ${p.recent ? "🔴" : "•"} <${p.link}|${p.title}>${p.cafe ? ` (${p.cafe}${p.date ? " · " + p.date : ""})` : (p.date ? ` (${p.date})` : "")}`);
      if (r.posts.length > 5) lines.push(`    …외 ${r.posts.length - 5}건 · <${monitorUrl}|전체 보러가기>`);
    }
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
    return {
      id: m.id, name: m.name, keywordCount: (m.keywords || []).length,
      scheduleTime: m.scheduleTime || "10:00", scheduleDay: m.scheduleDay || "daily",
      scheduleLabel: `${DAY_LABEL[m.scheduleDay || "daily"] || "매일"} ${m.scheduleTime || "10:00"}`,
      paused: !!m.paused, hasOwnWebhook: !!String(m.slackWebhookUrl || "").trim(),
      slackConfigured: !!resolveWebhook(m.slackWebhookUrl),
      lastRun: last ? { ranAt: last.ranAt, totalHits: last.totalHits } : null,
      running: running && runningId === m.id,
    };
  };

  // ── API (관리자 전용) ──
  app.get("/api/cafe-alert/monitors", requireAdmin, (req, res) => {
    const db = load();
    res.json({ monitors: db.monitors.map((m) => pub(m, db)), running });
  });
  app.post("/api/cafe-alert/monitors", requireAdmin, (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 80);
    if (!name) return res.status(400).json({ error: "invalid_input", message: "모니터 이름을 입력하세요." });
    const db = load();
    // 실행 시각은 지정값(겹치면 거부)이거나, 없으면 겹치지 않는 첫 슬롯을 자동 배정
    let scheduleTime = b.scheduleTime !== undefined ? normTime(b.scheduleTime) : firstFreeTime();
    if (b.scheduleTime !== undefined && isTaken(scheduleTime, null)) return res.status(409).json({ error: "conflict", message: `${scheduleTime}는 이미 다른 프로그램/모니터가 사용 중입니다. 다른 시각을 선택하세요.` });
    const m = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), name, slackWebhookUrl: clean(b.slackWebhookUrl, 300), keywords: [], scheduleTime, scheduleDay: normDay(b.scheduleDay), paused: false, createdAt: new Date().toISOString() };
    db.monitors.push(m);
    save(db);
    res.status(201).json({ monitor: pub(m, db) });
  });
  app.patch("/api/cafe-alert/monitors/:id", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const b = req.body || {};
    if (typeof b.name === "string" && b.name.trim()) m.name = clean(b.name, 80);
    if (typeof b.slackWebhookUrl === "string") m.slackWebhookUrl = clean(b.slackWebhookUrl, 300);
    if (b.scheduleTime !== undefined) { const t = normTime(b.scheduleTime); if (t !== m.scheduleTime && isTaken(t, m.id)) return res.status(409).json({ error: "conflict", message: `${t}는 이미 다른 프로그램/모니터가 사용 중입니다. 다른 시각을 선택하세요.` }); m.scheduleTime = t; }
    if (b.scheduleDay !== undefined) m.scheduleDay = normDay(b.scheduleDay);
    if (typeof b.paused === "boolean") {
      const resuming = b.paused === false && m.paused; // 중지→재개
      m.paused = b.paused;
      if (resuming && isTaken(m.scheduleTime, m.id)) m.scheduleTime = firstFreeTime(); // 재개 시 시각이 겹치면 빈 시간대로 자동 재배정
    }
    save(db);
    res.json({ monitor: pub(m, db) });
  });
  app.delete("/api/cafe-alert/monitors/:id", requireAdmin, (req, res) => {
    const db = load();
    db.monitors = db.monitors.filter((m) => m.id !== req.params.id);
    delete db.history[req.params.id];
    save(db);
    res.json({ ok: true });
  });

  // 모니터 1개 상세(슬랙 웹훅 URL 포함 — 관리자 화면에서 값을 보고 수정할 수 있게)
  app.get("/api/cafe-alert/monitors/:id", requireAdmin, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ id: m.id, name: m.name, slackWebhookUrl: m.slackWebhookUrl || "", keywords: m.keywords || [], scheduleTime: m.scheduleTime || "10:00", scheduleDay: m.scheduleDay || "daily", paused: !!m.paused });
  });

  // 키워드
  app.get("/api/cafe-alert/monitors/:id/keywords", requireAdmin, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ keywords: m.keywords || [] });
  });
  app.post("/api/cafe-alert/monitors/:id/keywords", requireAdmin, (req, res) => {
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
  app.post("/api/cafe-alert/monitors/:id/keywords/bulk", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const list = String((req.body || {}).keywords || "").replace(/\n/g, ",").split(",").map((k) => clean(k, 100)).filter(Boolean);
    if (!list.length) return res.status(400).json({ error: "invalid_input", message: "키워드를 입력하세요." });
    (m.keywords ??= []);
    for (const k of list) if (!m.keywords.includes(k)) m.keywords.push(k);
    save(db);
    res.json({ keywords: m.keywords });
  });
  app.delete("/api/cafe-alert/monitors/:id/keywords/:kw", requireAdmin, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    m.keywords = (m.keywords || []).filter((k) => k !== req.params.kw);
    save(db);
    res.json({ keywords: m.keywords });
  });

  // 지금 확인(백그라운드) + 히스토리 + 슬랙 테스트
  app.post("/api/cafe-alert/monitors/:id/run", requireAdmin, (req, res) => {
    if (running) return res.status(409).json({ error: "busy" });
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    if (!(m.keywords || []).length) return res.status(400).json({ error: "no_keywords", message: "감시 키워드를 먼저 추가하세요." });
    runNow(req.params.id).catch((e) => console.error("[cafe-alert] run failed:", e.message));
    res.json({ started: m.keywords.length });
  });
  app.get("/api/cafe-alert/monitors/:id/history", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    res.json({ history: (db.history[req.params.id] || []).slice().reverse(), read: db.readUrls });
  });
  // 노출 글 "확인됨" 표시(URL 전역 기준). { link, read:true/false }
  app.post("/api/cafe-alert/monitors/:id/read", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    const link = String((req.body || {}).link || "").trim();
    if (!link) return res.status(400).json({ error: "invalid_input" });
    if ((req.body || {}).read === false) delete db.readUrls[link]; else db.readUrls[link] = true;
    save(db);
    res.json({ ok: true });
  });
  app.delete("/api/cafe-alert/monitors/:id/history", requireAdmin, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    db.history[req.params.id] = [];
    save(db);
    res.json({ ok: true });
  });
  app.post("/api/cafe-alert/monitors/:id/test-slack", requireAdmin, async (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const webhook = resolveWebhook(m.slackWebhookUrl);
    if (!webhook) return res.status(400).json({ error: "no_webhook", message: "슬랙 웹훅이 설정되지 않았습니다." });
    try { await sendSlack(webhook, `*[${m.name}]* 슬랙 연결 테스트입니다. (${kst().toISOString().slice(0, 16).replace("T", " ")} KST)`); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: "slack_failed", message: e.message }); }
  });

  // 백업/복원 + 이전(Community Monitoring Python 앱에서 옮겨오기)
  app.get("/api/cafe-alert/backup", requireAdmin, (req, res) => {
    res.set("Content-Disposition", `attachment; filename="cafe-alert-backup-${todayKST()}.json"`);
    res.type("application/json").send(JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), data: load() }, null, 2));
  });
  // Python(snake_case) 또는 이 앱(camelCase) 백업 모두 받아 모니터를 추가한다(기존 id는 건너뜀).
  app.post("/api/cafe-alert/import", requireAdmin, (req, res) => {
    const b = req.body || {};
    // 허용 형태: {data:{monitors:[...]}} | {monitors:[...]} | [ ... ](Python /api/monitors/export)
    const arr = Array.isArray(b) ? b : Array.isArray(b.monitors) ? b.monitors : Array.isArray(b.data && b.data.monitors) ? b.data.monitors : null;
    // "확인됨" URL 목록(원본 Python /api/read-marks 의 {urls:[...]}, 또는 read_marks/readUrls 맵)도 함께 받는다.
    const d = b.data && typeof b.data === "object" ? b.data : {};
    const readSrc = b.urls ?? b.readUrls ?? b.read_marks ?? b.read ?? d.urls ?? d.readUrls ?? d.read_marks ?? d.read ?? null;
    const readLinks = Array.isArray(readSrc) ? readSrc : (readSrc && typeof readSrc === "object" ? Object.keys(readSrc) : []);
    if (!arr && !readLinks.length) return res.status(400).json({ error: "invalid", message: "가져올 모니터 또는 확인 목록을 찾을 수 없습니다(백업 파일 형식 확인)." });
    const db = load();
    let reads = 0;
    for (const u of readLinks) { const link = String(u || "").trim(); if (link && !db.readUrls[link]) { db.readUrls[link] = true; reads++; } }
    const have = new Set(db.monitors.map((m) => m.id));
    let added = 0;
    for (const src of (arr || [])) {
      if (!src || typeof src !== "object") continue;
      if (src.id && have.has(src.id)) continue; // 같은 id가 이미 있으면 건너뜀(중복 방지)
      const id = src.id || crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const m = {
        id, name: clean(src.name, 80) || "가져온 모니터",
        slackWebhookUrl: clean(src.slackWebhookUrl ?? src.slack_webhook_url, 300),
        keywords: Array.isArray(src.keywords) ? [...new Set(src.keywords.map((k) => clean(k, 100)).filter(Boolean))] : [],
        scheduleTime: normTime(src.scheduleTime ?? src.schedule_time),
        scheduleDay: normDay(src.scheduleDay ?? src.schedule_day),
        paused: !!src.paused, createdAt: src.createdAt || src.created_at || new Date().toISOString(),
      };
      db.monitors.push(m); have.add(id); added++;
    }
    save(db);
    res.json({ ok: true, added, reads, total: db.monitors.length });
  });

  app.get("/api/cafe-alert/ping", requireAdmin, (req, res) => res.json({ running, runningId, done: progress.done, total: progress.total })); // 상태·진행률 폴링용
  // 이미 사용 중인 실행 시각(시각 선택 드롭다운에서 비활성 처리용). ?exclude=<수정 중 모니터 id>
  app.get("/api/cafe-alert/occupied", requireAdmin, (req, res) => res.json({ occupied: occupiedTimes(req.query.exclude || null) }));

  // ── 모니터별 스케줄: 매 분 확인해 "자기 시각 이후, 오늘 아직 안 돈" 모니터를 1개씩 실행 ──
  if (process.env.CAFE_ALERT_AUTO !== "off") {
    setInterval(async () => {
      if (running) return;
      const db = load();
      const date = todayKST(), hm = nowHM(), dow = dowKST();
      const due = db.monitors.find((m) => !m.paused && (m.keywords || []).length && m.lastAutoDate !== date
        && (m.scheduleDay === "daily" || m.scheduleDay === dow) && (m.scheduleTime || "10:00") <= hm);
      if (!due) return;
      running = true; runningId = due.id;
      try { await checkMonitor(find(load(), due.id), { notify: true }); }
      catch (e) { console.error("[cafe-alert] auto run failed:", e.message); }
      finally { running = false; runningId = null; }
    }, Number(process.env.CAFE_ALERT_INTERVAL_MS || 60 * 1000)).unref();
  }

  return { checkMonitor, buildDigest };
}

module.exports = { mount, parseCafePosts, isRecent };
