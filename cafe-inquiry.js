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

// 수집 소스: 카페 전용 검색(최신순)을 먼저, 안 나오면 통합검색으로 폴백한다.
// 넓은 주제어는 통합검색엔 카페 글이 거의 안 떠서(뉴스·지식백과 위주), 카페탭이 훨씬 많이 잡는다.
// CAFE_INQUIRY_SEARCH_URL 에 "%q" 포함 템플릿을 주면 그 URL을 1순위로 쓴다(필요 시 파라미터 교체용).
function searchUrls(kw) {
  const q = encodeURIComponent(kw);
  const list = [];
  const custom = process.env.CAFE_INQUIRY_SEARCH_URL;
  if (custom && custom.includes("%q")) list.push(custom.replace(/%q/g, q));
  list.push(`https://search.naver.com/search.naver?ssc=tab.cafe.all&query=${q}&sort=1`); // 카페탭 · 최신순
  list.push(`https://search.naver.com/search.naver?where=article&query=${q}&sort=1&t=0`); // 카페글 검색(구형) · 최신순
  list.push(`https://search.naver.com/search.naver?query=${q}`);                           // 통합검색(폴백)
  return list;
}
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
// 간격(분) 정규화: 0=off(지정 시각 모드), 그 외 10~1440분.
const normInterval = (v) => { const n = Math.floor(Number(v) || 0); return n > 0 ? Math.min(Math.max(n, 10), 1440) : 0; };
// 실제 실행 시각 목록: 간격 반복 모드면 시작시각부터 N분 간격으로 하루치 생성, 아니면 지정 시각 목록.
function effectiveTimes(m) {
  const iv = normInterval(m && m.intervalMin);
  if (iv > 0) {
    const start = normTime(m.startTime) || "00:00";
    let t = Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5));
    const out = [];
    for (let i = 0; i < 200 && t < 24 * 60; i++, t += iv) out.push(`${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`);
    return out.length ? out : ["00:00"];
  }
  return normTimes(m && m.times);
}
const normDay = (v) => (VALID_DAYS.includes(String(v || "").trim().toLowerCase()) || v === "daily" ? String(v).trim().toLowerCase() : "daily");
const resolveWebhook = (url) => (String(url || "").trim() || DEFAULT_SLACK);

// ── 2차 AI 의도 판별 (1차 룰 통과 + 처음 보는 글만 호출) ──
// 제목·카페명·우리 소재를 보고 "진짜 질문글인지"를 맥락으로 판정한다. (Phase A: 본문 없이 제목 기준)
// 키가 없거나 꺼져 있으면 호출하지 않고 1차 결과를 그대로 쓴다(무료 폴백).
//
// 제공자 지원:
//  - Anthropic 기본(api.anthropic.com, /v1/messages): BASE 비우면
//  - OpenAI 호환(Gemini·젠스파크 Genspark Router·OpenAI 등): CAFE_INQUIRY_AI_BASE 설정 시
//    예) Gemini → https://generativelanguage.googleapis.com/v1beta/openai
//        젠스파크 → https://www.genspark.ai/api/v1
// 키: CAFE_INQUIRY_AI_KEY(권장) 또는 ANTHROPIC_API_KEY. 모델: CAFE_INQUIRY_AI_MODEL.
//
// 폴백(2순위): *_AI_KEY2 / *_AI_BASE2 / *_AI_MODEL2 를 설정하면, 1순위가 실패(쿼터 소진·오류·빈 응답)할 때 자동 전환.
//   예) 1순위 Gemini 무료 → 소진되면 2순위 젠스파크.
const AI_KEY = process.env.CAFE_INQUIRY_AI_KEY || process.env.ANTHROPIC_API_KEY || "";
const AI_BASE = (process.env.CAFE_INQUIRY_AI_BASE || "").replace(/\/+$/, ""); // 설정 시 OpenAI 호환 모드
const AI_MODEL = process.env.CAFE_INQUIRY_AI_MODEL || "claude-haiku-5-5"; // 분류용 저가 모델(제공자에 맞게 변경)
const PROVIDERS = [{ key: AI_KEY, base: AI_BASE, model: AI_MODEL }];
if (process.env.CAFE_INQUIRY_AI_KEY2) PROVIDERS.push({ key: process.env.CAFE_INQUIRY_AI_KEY2, base: (process.env.CAFE_INQUIRY_AI_BASE2 || "").replace(/\/+$/, ""), model: process.env.CAFE_INQUIRY_AI_MODEL2 || AI_MODEL });
const AI_ON = !!AI_KEY && process.env.CAFE_INQUIRY_AI !== "off";
const AI_TYPES = new Set(["TRUE_QUESTION", "RHETORICAL_AD", "SIMPLE_VENT"]);
const AI_BATCH = Math.max(1, Number(process.env.CAFE_INQUIRY_AI_BATCH || 12)); // 한 요청에 묶어 판별할 글 수(비용 절감)
// 여러 글을 한 번에 판별 → JSON 배열로 응답. 요청 수(=비용)를 크게 줄인다.
const AI_SYSTEM = [
  "너는 네이버 카페 글이 '실제로 도움을 구하는 질문글'인지 판별하는 분류기다.",
  "입력으로 번호가 매겨진 글 목록, 우리 소재/키워드, 그리고 (있으면) 우리 캠페인 목적/지시가 주어진다. 각 글을 분류해라.",
  "반드시 JSON 배열 하나만 출력한다. 형식: [{\"i\":1,\"type\":\"TRUE_QUESTION|RHETORICAL_AD|SIMPLE_VENT\",\"relevance\":0}, ...] — 모든 번호를 빠짐없이 포함.",
  "type 의미 — TRUE_QUESTION: 진짜 궁금해서 묻는 질문/추천 요청. RHETORICAL_AD: 질문을 가장한 홍보·바이럴·업체 글. SIMPLE_VENT: 질문이 아닌 단순 후기·푸념·일기.",
  "relevance: '우리 캠페인 목적/지시'가 주어지면 그 목적에 맞춰 — 답변 댓글로 우리가 자연스럽게 도움(또는 소개)을 줄 수 있는 접점 정도. 지시가 없으면 우리 소재/키워드 기준. (0=전혀, 1=약간, 2=적합, 3=매우 적합)",
].join("\n");

// 한 제공자 호출(Anthropic 기본 / OpenAI 호환). 본문 텍스트를 돌려준다.
async function callProvider(p, system, user, maxTokens, timeoutMs = 45000) {
  if (p.base) {
    const body = { model: p.model, max_tokens: maxTokens, messages: [{ role: "system", content: system }, { role: "user", content: user }] };
    // Gemini(추론형)는 생각하느라 느려 타임아웃나므로 추론 수준을 낮춘다(OpenAI 호환 reasoning_effort).
    if (/generativelanguage\.googleapis\.com/.test(p.base)) body.reasoning_effort = process.env.CAFE_INQUIRY_GEMINI_EFFORT || "low";
    const r = await fetch(`${p.base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`AI HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
    const data = await r.json();
    const msg = ((data.choices || [])[0] || {}).message || {};
    let content = msg.content;
    if (Array.isArray(content)) content = content.map((c) => (typeof c === "string" ? c : (c.text || c.content || ""))).join("");
    if (!content && msg.reasoning_content) content = msg.reasoning_content; // 일부 추론형 모델
    return content || "";
  }
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": p.key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: p.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`AI HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
  const data = await r.json();
  return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// 한 제공자를 호출하되, 일시 오류(429 한도/5xx/타임아웃)면 한 번 재시도.
async function tryProvider(p, system, user, maxTokens) {
  for (let a = 1; a <= 2; a++) {
    try { return await callProvider(p, system, user, maxTokens); }
    catch (e) { const msg = e.message || ""; if (a < 2 && /HTTP (429|5\d\d)|timeout|aborted|fetch failed|ETIMEDOUT/i.test(msg)) { await sleepMs(1500); continue; } throw e; }
  }
}
// 1순위부터 순서대로 호출. 실패(오류·빈 응답)하면 다음 제공자(폴백)로 자동 전환.
// 모두 실패하면 각 제공자의 사유를 합쳐서 던진다(진단용).
async function aiComplete(system, user, maxTokens) {
  const errs = [];
  for (let i = 0; i < PROVIDERS.length; i++) {
    try {
      const t = await tryProvider(PROVIDERS[i], system, user, maxTokens);
      if (t && t.trim()) return t;
      errs.push(`[${i + 1}순위] 빈 응답`);
    } catch (e) { errs.push(`[${i + 1}순위] ${e.message || "실패"}`); }
  }
  throw new Error(errs.join(" | ") || "AI 호출 실패");
}

// 여러 글을 한 요청으로 판별. posts와 같은 순서의 [{type, relevance}] 배열을 돌려준다.
async function aiClassifyBatch(posts, topics, guide) {
  const list = posts.map((p, i) => `${i + 1}. [카페]${p.cafe || "-"} [제목]${p.title}`).join("\n");
  const goal = String(guide || "").trim() ? `우리 캠페인 목적/지시: ${String(guide).trim()}\n` : "";
  const user = `우리 소재/키워드: ${topics}\n${goal}\n아래 글들을 번호별로 분류해 JSON 배열로만 답해라.\n${list}`;
  // 추론형 모델이 생각 토큰을 많이 쓰면 JSON이 잘리므로 출력 여유를 넉넉히 준다.
  const text = await aiComplete(AI_SYSTEM, user, Math.min(8192, 1200 + posts.length * 80));
  const m = /\[[\s\S]*\]/.exec(text || "");
  if (!m) throw new Error(`AI 응답 파싱 실패: ${(text || "(빈 응답)").replace(/\s+/g, " ").slice(0, 160)}`);
  let arr; try { arr = JSON.parse(m[0]); } catch { throw new Error(`AI JSON 오류: ${m[0].slice(0, 160)}`); }
  const byI = new Map();
  for (const o of (Array.isArray(arr) ? arr : [])) {
    const i = Number(o && o.i);
    if (i >= 1) byI.set(i, { type: AI_TYPES.has(o.type) ? o.type : "SIMPLE_VENT", relevance: Math.max(0, Math.min(3, Number(o.relevance) || 0)) });
  }
  return posts.map((_, idx) => byI.get(idx + 1) || { type: "SIMPLE_VENT", relevance: 0 });
}
// 최종 통과 기준: 진짜 질문 + 접점 2점 이상. (AI 오류 시엔 놓치지 않도록 통과 처리)
const aiPassed = (ai) => !ai || !!ai.error || (ai.type === "TRUE_QUESTION" && ai.relevance >= 2);

// 발견한 글 + 현재 키워드 + 캠페인 목적을 보고 추가/확장 검색 키워드를 추천한다.
async function aiSuggestKeywords(monitor, sampleTitles) {
  const kws = (monitor.keywords || []);
  const guide = String(monitor.instruction || "").trim();
  const sample = (sampleTitles || []).slice(0, 30).map((t, i) => `${i + 1}. ${t}`).join("\n");
  const sys = [
    "너는 네이버 카페에서 '우리가 답변 댓글로 자연스럽게 도울 만한 질문글'을 더 많이 찾기 위한 검색 키워드를 추천하는 도우미다.",
    "사람들이 실제로 검색하거나 카페 글 제목에 쓸 법한 2~5어절 구절로 추천해라(너무 일반적인 한 단어 지양).",
    "캠페인 목적이 있으면 그 목적에 맞는 니즈·상황어 위주로.",
    "반드시 JSON 배열(문자열)만 출력한다: [\"키워드1\",\"키워드2\", ...]. 10개 이내. 기존 키워드와 중복 제외.",
  ].join("\n");
  const user = `현재 키워드: ${kws.join(", ") || "(없음)"}\n캠페인 목적/지시: ${guide || "(없음)"}\n\n최근 발견한 카페 질문글 제목 샘플:\n${sample || "(없음)"}`;
  // 추론형 모델이 생각 토큰을 많이 써 출력이 비지 않도록 넉넉히 준다(판별과 동일).
  const text = await aiComplete(sys, user, 4096);
  const m = /\[[\s\S]*\]/.exec(text || "");
  if (!m) throw new Error(`추천 파싱 실패: ${(text || "(빈 응답)").replace(/\s+/g, " ").slice(0, 160)}`);
  let arr; try { arr = JSON.parse(m[0]); } catch { throw new Error(`추천 JSON 오류: ${m[0].slice(0, 160)}`); }
  const have = new Set(kws.map((s) => s.trim()));
  return [...new Set((Array.isArray(arr) ? arr : []).map((s) => String(s || "").trim()).filter((s) => s && s.length <= 100 && !have.has(s)))].slice(0, 15);
}

function mount(app, { dataDir, auth } = {}) {
  // 아직 정식 서비스 전이라 마스터 계정에게만 노출(일반 관리자 포함 차단)
  const requireMaster = auth && auth.requireMaster ? auth.requireMaster : (req, res, next) => (req.user && (req.user.master || req.user.open) ? next() : res.status(403).json({ error: "forbidden", message: "마스터 계정만 접근할 수 있습니다." }));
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

  // 한 URL을 재시도(차단 백오프)하며 카페글을 파싱한다.
  async function fetchPosts(url) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try { return { posts: parseCafePosts(await fetchHtml(url)), error: null }; }
      catch (e) {
        lastErr = e.message || "확인 실패";
        const blocked = /HTTP (403|429|5\d\d)/.test(lastErr);
        if (attempt < MAX_ATTEMPTS && blocked) await sleep(RETRY_MS);
        else break; // 차단류 아니면 바로 포기
      }
    }
    return { posts: [], error: lastErr };
  }

  // ── 키워드 하나 확인: 카페탭(최신순) → 통합검색 순서로, 카페글이 나오는 첫 소스를 쓴다 ──
  // 7일 범위는 유지(오래된 글 제외). 문의글 선별은 checkMonitor에서(AI 켜짐=AI가 판단, 꺼짐=제목 패턴).
  // counts: raw(원시 카페글) · recent(최근7일) · inq(제목에 질문신호) — 진단용.
  async function checkKeyword(keyword) {
    const urls = searchUrls(keyword);
    let all = [], lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      const r = await fetchPosts(urls[i]);
      if (r.error) lastErr = r.error;
      if (r.posts.length) { all = r.posts; lastErr = null; break; } // 카페글이 나온 첫 소스 채택
      if (i < urls.length - 1) await sleep(DELAY_MS); // 다음 소스로 넘어가기 전 지연
    }
    // 대상: 최근(7일) 또는 날짜 미상(최신순 소스라 대개 새 글)인 글. 날짜 파싱 실패로 전부 탈락하는 걸 방지.
    const kept = all.filter((p) => p.recent || !p.date);
    return { keyword, posts: kept, error: all.length ? null : lastErr, counts: { raw: all.length, recent: kept.length, inq: kept.filter((p) => isInquiry(p.title)).length } };
  }

  // 모니터 1회 확인: 키워드들을 돌며 문의글을 모아, 처음 보는 것만 슬랙으로 알린다.
  async function checkMonitor(monitor, { notify = true } = {}) {
    const ranAt = kst().toISOString().slice(0, 16).replace("T", " ") + " KST";
    const kws = monitor.keywords || [];
    progress = { done: 0, total: kws.length };
    const useAi = AI_ON && monitor.useAi !== false;
    const MAX_PER_KW = Number(process.env.CAFE_INQUIRY_MAX_PER_KEYWORD || 20); // AI 켜졌을 때 키워드당 후보 상한
    const errors = [];
    const keywordStats = []; // 진단: 키워드별 수집 현황
    const byUrl = new Map(); // 이번 실행에서 모은 후보 글(URL 중복 제거)
    for (let i = 0; i < kws.length; i++) {
      const r = await checkKeyword(kws[i]);
      if (r.error) { errors.push({ keyword: kws[i], error: r.error }); keywordStats.push({ keyword: kws[i], error: r.error, raw: 0, recent: 0, inq: 0 }); }
      else {
        keywordStats.push({ keyword: kws[i], ...r.counts });
        // AI 켜짐 → 최근 카페글 전체를 후보로(문의 신호 있는 것 우선, 상한 적용) AI가 판단.
        // AI 꺼짐 → 제목에 질문 신호 있는 글만(패턴).
        const cand = useAi
          ? [...r.posts].sort((a, b) => (isInquiry(b.title) ? 1 : 0) - (isInquiry(a.title) ? 1 : 0)).slice(0, MAX_PER_KW)
          : r.posts.filter((p) => isInquiry(p.title));
        for (const p of cand) if (!byUrl.has(p.link)) byUrl.set(p.link, { ...p, keyword: kws[i] });
      }
      progress.done++;
      if (i < kws.length - 1) await sleep(DELAY_MS);
    }
    const found = [...byUrl.values()];

    // 저장 직전 재로딩(실행 중 변경 대비)
    const db = load();
    const cur = find(db, monitor.id);
    const nowIso = new Date().toISOString();
    // 발견한 글 전체를 기록(웹 화면에 남긴다). 처음 보는 글엔 isNew 표시.
    const posts = found.map((p) => ({ ...p, isNew: !db.seen[p.link] }));
    const fresh = posts.filter((p) => p.isNew);
    for (const p of found) if (!db.seen[p.link]) db.seen[p.link] = nowIso; // 전부 "봤음"으로 기록

    // 2차 AI 판별: 키가 있고 모니터가 켠 경우에만, 처음 보는 글에 한해 호출(비용 절감).
    if (useAi && fresh.length) {
      const topics = (kws || []).slice(0, 30).join(", ");
      const guide = monitor.instruction || "";
      const AI_GAP = Number(process.env.CAFE_INQUIRY_AI_GAP_MS || 800); // 배치 사이 지연(무료 한도 완화)
      for (let i = 0; i < fresh.length; i += AI_BATCH) { // 여러 글을 한 요청으로 묶어 판별(비용 절감)
        const batch = fresh.slice(i, i + AI_BATCH);
        try { const verdicts = await aiClassifyBatch(batch, topics, guide); batch.forEach((p, j) => { p.ai = verdicts[j]; }); }
        catch (e) { batch.forEach((p) => { p.ai = { error: e.message || "AI 판별 실패" }; }); } // 실패해도 글은 통과
        if (i + AI_BATCH < fresh.length) await sleepMs(AI_GAP);
      }
    }
    // 최종 통과: AI 켜짐 → 진짜 질문+접점2↑(또는 AI오류), AI 꺼짐 → 새 글 전부
    const passed = fresh.filter((p) => (useAi ? aiPassed(p.ai) : true));

    const aiError = (posts.find((p) => p.ai && p.ai.error) || {}).ai?.error || null; // 첫 AI 오류(진단용)
    const summary = {
      ranAt, keywordsChecked: kws.length, aiUsed: useAi, aiError,
      found: found.length, newCount: fresh.length, passedCount: passed.length,
      posts, errors, keywordStats, notified: false, notifyError: null,
    };

    // 최종 통과한 새 글이 있으면 슬랙으로 보낸다(없으면 전송 생략, 웹 기록은 항상 남김)
    if (notify && passed.length) {
      const webhook = resolveWebhook(monitor.slackWebhookUrl);
      if (webhook) { try { await sendSlack(webhook, buildDigest(monitor, ranAt, passed)); summary.notified = true; } catch (e) { summary.notifyError = e.message || "슬랙 전송 실패"; } }
      else summary.notifyError = "슬랙 웹훅이 설정되지 않아 전송을 건너뜀";
    }

    const hist = (db.history[monitor.id] ??= []);
    hist.push(summary);
    if (hist.length > MAX_HISTORY) db.history[monitor.id] = hist.slice(-MAX_HISTORY);
    if (cur) cur.lastRunAt = ranAt;
    save(db);
    return summary;
  }

  function buildDigest(monitor, ranAt, passed) {
    const monitorUrl = `${APP_BASE_URL}/cafe-inquiry.html?monitor=${monitor.id}`;
    const lines = [`*[${monitor.name}] 새 카페 문의글 ${passed.length}건 (${ranAt})*`, ""];
    for (const p of passed.slice(0, SLACK_MAX)) {
      const rel = p.ai && typeof p.ai.relevance === "number" ? ` · 접점 ${p.ai.relevance}/3` : "";
      lines.push(`🔴 <${p.link}|${p.title}>`);
      lines.push(`     ${p.cafe ? p.cafe + " · " : ""}${p.date || ""}${p.keyword ? " · 🔎 " + p.keyword : ""}${rel}`);
    }
    if (passed.length > SLACK_MAX) lines.push(`…외 ${passed.length - SLACK_MAX}건 · <${monitorUrl}|전체 보러가기>`);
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
    const iv = normInterval(m.intervalMin);
    const times = effectiveTimes(m);
    const label = iv > 0
      ? `${DAY_LABEL[m.scheduleDay || "daily"] || "매일"} ${normTime(m.startTime) || "00:00"}부터 ${iv}분 간격 (${times.length}회)`
      : `${DAY_LABEL[m.scheduleDay || "daily"] || "매일"} ${times.join(", ")} (${times.length}회)`;
    return {
      id: m.id, name: m.name, keywordCount: (m.keywords || []).length,
      times, scheduleDay: m.scheduleDay || "daily", intervalMin: iv, startTime: normTime(m.startTime) || "00:00",
      scheduleLabel: label,
      paused: !!m.paused,
      useAi: m.useAi !== false, aiActive: AI_ON && m.useAi !== false, // 실제 동작은 키가 있어야
      hasOwnWebhook: !!String(m.slackWebhookUrl || "").trim(),
      slackConfigured: !!resolveWebhook(m.slackWebhookUrl),
      lastRun: last ? { ranAt: last.ranAt, found: last.found, newCount: last.newCount, passedCount: last.passedCount, aiUsed: !!last.aiUsed } : null,
      running: running && runningId === m.id,
    };
  };

  // ── API (마스터 전용) ──
  app.get("/api/cafe-inquiry/monitors", requireMaster, (req, res) => {
    const db = load();
    res.json({ monitors: db.monitors.map((m) => pub(m, db)), running, aiAvailable: !!AI_ON });
  });
  app.post("/api/cafe-inquiry/monitors", requireMaster, (req, res) => {
    const b = req.body || {};
    const name = clean(b.name, 80);
    if (!name) return res.status(400).json({ error: "invalid_input", message: "모니터 이름을 입력하세요." });
    const db = load();
    const m = {
      id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), name,
      slackWebhookUrl: clean(b.slackWebhookUrl, 300), keywords: [], instruction: clean(b.instruction, 1000),
      times: normTimes(b.times), scheduleDay: normDay(b.scheduleDay),
      intervalMin: normInterval(b.intervalMin), startTime: normTime(b.startTime) || "00:00",
      paused: false, useAi: b.useAi !== false, createdAt: new Date().toISOString(),
    };
    db.monitors.push(m);
    save(db);
    res.status(201).json({ monitor: pub(m, db) });
  });
  app.patch("/api/cafe-inquiry/monitors/:id", requireMaster, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const b = req.body || {};
    if (typeof b.name === "string" && b.name.trim()) m.name = clean(b.name, 80);
    if (typeof b.slackWebhookUrl === "string") m.slackWebhookUrl = clean(b.slackWebhookUrl, 300);
    if (typeof b.instruction === "string") m.instruction = clean(b.instruction, 1000);
    if (b.times !== undefined) m.times = normTimes(b.times);
    if (b.intervalMin !== undefined) m.intervalMin = normInterval(b.intervalMin);
    if (b.startTime !== undefined) m.startTime = normTime(b.startTime) || "00:00";
    if (b.scheduleDay !== undefined) m.scheduleDay = normDay(b.scheduleDay);
    if (typeof b.paused === "boolean") m.paused = b.paused;
    if (typeof b.useAi === "boolean") m.useAi = b.useAi;
    save(db);
    res.json({ monitor: pub(m, db) });
  });
  app.delete("/api/cafe-inquiry/monitors/:id", requireMaster, (req, res) => {
    const db = load();
    db.monitors = db.monitors.filter((m) => m.id !== req.params.id);
    delete db.history[req.params.id];
    save(db);
    res.json({ ok: true });
  });

  // 모니터 1개 상세(웹훅 URL 포함 — 수정 화면 칸 채우기용)
  app.get("/api/cafe-inquiry/monitors/:id", requireMaster, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ id: m.id, name: m.name, slackWebhookUrl: m.slackWebhookUrl || "", keywords: m.keywords || [], times: normTimes(m.times), intervalMin: normInterval(m.intervalMin), startTime: normTime(m.startTime) || "00:00", scheduleDay: m.scheduleDay || "daily", paused: !!m.paused, useAi: m.useAi !== false, instruction: m.instruction || "", aiAvailable: !!AI_ON });
  });

  // 키워드
  app.get("/api/cafe-inquiry/monitors/:id/keywords", requireMaster, (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    res.json({ keywords: m.keywords || [] });
  });
  app.post("/api/cafe-inquiry/monitors/:id/keywords", requireMaster, (req, res) => {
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
  app.post("/api/cafe-inquiry/monitors/:id/keywords/bulk", requireMaster, (req, res) => {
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
  app.delete("/api/cafe-inquiry/monitors/:id/keywords/:kw", requireMaster, (req, res) => {
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    m.keywords = (m.keywords || []).filter((k) => k !== req.params.kw);
    save(db);
    res.json({ keywords: m.keywords });
  });

  // AI 키워드 추천: 최근 발견 글 + 목적 + 현재 키워드를 분석해 추가 검색어를 제안
  app.post("/api/cafe-inquiry/monitors/:id/suggest-keywords", requireMaster, async (req, res) => {
    if (!AI_ON) return res.status(400).json({ error: "no_ai", message: "AI 키가 설정되어야 키워드를 추천할 수 있습니다." });
    const db = load();
    const m = find(db, req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const hist = db.history[m.id] || [];
    const titles = [];
    for (let i = hist.length - 1; i >= 0 && titles.length < 40; i--) for (const p of (hist[i].posts || [])) if (p.title) titles.push(p.title); // 최근 실행부터 제목 수집
    try { res.json({ suggestions: await aiSuggestKeywords(m, titles) }); }
    catch (e) { res.status(500).json({ error: "ai_failed", message: e.message || "추천 실패" }); }
  });

  // 지금 확인(백그라운드) + 기록 + 슬랙 테스트
  app.post("/api/cafe-inquiry/monitors/:id/run", requireMaster, (req, res) => {
    if (running) return res.status(409).json({ error: "busy" });
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    if (!(m.keywords || []).length) return res.status(400).json({ error: "no_keywords", message: "검색 키워드를 먼저 추가하세요." });
    runNow(req.params.id).catch((e) => console.error("[cafe-inquiry] run failed:", e.message));
    res.json({ started: m.keywords.length });
  });
  app.get("/api/cafe-inquiry/monitors/:id/history", requireMaster, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    res.json({ history: (db.history[req.params.id] || []).slice().reverse(), answered: db.answered });
  });
  // 문의글 "답변함" 표시(URL 전역). { link, answered:true/false }
  app.post("/api/cafe-inquiry/monitors/:id/answered", requireMaster, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    const link = String((req.body || {}).link || "").trim();
    if (!link) return res.status(400).json({ error: "invalid_input" });
    if ((req.body || {}).answered === false) delete db.answered[link]; else db.answered[link] = true;
    save(db);
    res.json({ ok: true });
  });
  app.delete("/api/cafe-inquiry/monitors/:id/history", requireMaster, (req, res) => {
    const db = load();
    if (!find(db, req.params.id)) return res.status(404).json({ error: "not_found" });
    db.history[req.params.id] = [];
    save(db);
    res.json({ ok: true });
  });
  app.post("/api/cafe-inquiry/monitors/:id/test-slack", requireMaster, async (req, res) => {
    const m = find(load(), req.params.id);
    if (!m) return res.status(404).json({ error: "not_found" });
    const webhook = resolveWebhook(m.slackWebhookUrl);
    if (!webhook) return res.status(400).json({ error: "no_webhook", message: "슬랙 웹훅이 설정되지 않았습니다." });
    try { await sendSlack(webhook, `*[${m.name}]* 카페 문의글 찾기 슬랙 연결 테스트입니다. (${kst().toISOString().slice(0, 16).replace("T", " ")} KST)`); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: "slack_failed", message: e.message }); }
  });

  // AI 연결 테스트: 제공자(1순위·2순위)를 각각 한 번씩 호출해 정상/오류를 보고(새 글 없이도 키 점검)
  app.post("/api/cafe-inquiry/ai-test", requireMaster, async (req, res) => {
    if (!AI_ON) return res.status(400).json({ error: "no_ai", message: "AI 키가 설정되어야 테스트할 수 있습니다." });
    const results = [];
    for (let i = 0; i < PROVIDERS.length; i++) {
      const p = PROVIDERS[i];
      const t0 = Date.now();
      try {
        const txt = await callProvider(p, "너는 테스트 응답기다. 반드시 JSON 하나만: {\"ok\":true}", "ping", 512, 12000);
        results.push({ rank: i + 1, model: p.model, ok: !!(txt && txt.trim()), ms: Date.now() - t0, sample: String(txt || "").replace(/\s+/g, " ").slice(0, 60) });
      } catch (e) { results.push({ rank: i + 1, model: p.model, ok: false, ms: Date.now() - t0, error: String(e.message || "").slice(0, 200) }); }
    }
    res.json({ results });
  });

  app.get("/api/cafe-inquiry/ping", requireMaster, (req, res) => res.json({ running, runningId, done: progress.done, total: progress.total }));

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
        const times = effectiveTimes(m);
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

module.exports = { mount, isInquiry, INQUIRY_RE, aiPassed };
