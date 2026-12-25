// Threads(Meta) 게시글 조회수 추적. 공식 Threads API 만 사용한다 — 계정 소유자가 OAuth 로 허용한 계정의 게시글만 읽을 수 있다.
//  1) 프로젝트에 Threads 계정을 연결(OAuth)  2) 게시글 주소를 등록  3) 매일 조회수·좋아요·댓글 등을 기록
// 환경 변수: THREADS_APP_ID, THREADS_APP_SECRET (Meta 개발자 앱), THREADS_REDIRECT_URI(선택, 기본은 현재 주소 + /api/threads/callback)
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const APP_ID = process.env.THREADS_APP_ID || "";
const APP_SECRET = process.env.THREADS_APP_SECRET || "";
const GRAPH = process.env.THREADS_GRAPH_BASE || "https://graph.threads.net"; // 테스트용 override
const AUTH_BASE = process.env.THREADS_AUTH_BASE || "https://threads.net";
const SCOPES = "threads_basic,threads_manage_insights";
const METRICS = ["views", "likes", "replies", "reposts", "quotes", "shares"];
const AUTO_HOUR = Number(process.env.THREADS_AUTO_HOUR || 9); // KST, 기본 오전 9시 (스케줄 UI의 초기 기본값)
const KEEP_DAYS = 400;
// 공개 게시글 페이지 읽기: 허용 호스트(서버가 임의 주소를 열지 못하게 제한). 테스트에서만 THREADS_WEB_ALLOW 로 추가한다.
const WEB_HOSTS = ["threads.com", "www.threads.com", "threads.net", "www.threads.net", ...String(process.env.THREADS_WEB_ALLOW || "").split(",").filter(Boolean)];
const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

// "57", "1,234", "1.2천", "3.4만", "1.2K", "2M" → 숫자
function toCount(num, unit) {
  const n = parseFloat(String(num).replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  const mul = { 천: 1e3, 만: 1e4, 억: 1e8, k: 1e3, m: 1e6 }[String(unit || "").toLowerCase()] || 1;
  return Math.round(n * mul);
}
// 공개 게시글 페이지(HTML)에서 조회수를 찾는다. "조회 57회" / "57 views" / 내장 JSON 의 view_count 순으로 시도.
function parseViews(html) {
  const t = String(html || "");
  let m = /조회\s*(?:수\s*)?([\d][\d,.]*)\s*(천|만|억|[KkMm])?\s*회/.exec(t) || /(?:조회수?\s*)([\d][\d,.]*)\s*(천|만|억|[KkMm])?(?![\d,.]*\s*(?:개|명))/.exec(t);
  if (m) return toCount(m[1], m[2]);
  m = /([\d][\d,.]*)\s*([KkMm])?\s*views?\b/i.exec(t);
  if (m) return toCount(m[1], m[2]);
  m = /"(?:view_count|views_count|impression_count)"\s*:\s*(\d+)/.exec(t);
  return m ? Number(m[1]) : null;
}
const metaOf = (html, prop) => {
  const m = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, "i").exec(html) || new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, "i").exec(html);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&") : "";
};
// Threads 페이지는 글·조회수를 자바스크립트로 나중에 채우므로, 단순 요청으로 못 읽으면 가상 브라우저(Chromium)로 열어 화면에 보이는 글자를 읽는다.
// 한 번에 하나씩만 열어 메모리를 아낀다. THREADS_BROWSER=off 로 끌 수 있고, 실행 파일 위치는 CHROMIUM_PATH(기본 /usr/bin/chromium).
// 화면 글자에서 게시글 본문을 고른다: 아이디·시간·"조회 N회"·메뉴 같은 줄은 건너뛰고 처음 나오는 문장형 줄
function bodyOf(t) {
  const skip = /^[\w.]+$|^\d+\s*(초|분|시간|일|주)|조회|^스레드$|^(추천|검색|메시지|활동|프로필|인사이트|팔로우|팔로잉|저장됨|좋아요|보관함|답글|공유|더 보기|\d+)$/;
  return String(t || "").split("\n").map((x) => x.trim()).find((x) => x.length >= 8 && !skip.test(x) && /[^\x00-\x7F]|\s/.test(x))?.slice(0, 200) || "";
}
// 로그인/가입 안내 페이지의 제목(예: "Threads에 로그인 또는 가입하기")은 실제 본문이 아니므로 제목으로 쓰지 않는다
function isJunkText(s) {
  const t = String(s || "").trim();
  if (!t) return false;
  const low = t.toLowerCase();
  if (/로그인/.test(t) && /가입/.test(t)) return true;
  if (low.includes("log in") && low.includes("sign up")) return true;
  if (low === "threads" || t === "스레드" || low === "instagram") return true;
  return false;
}
// 가상 브라우저(Chromium)는 하나만 띄워 재사용한다. 글마다 새로 실행하면 닫아도
// 좀비 프로세스가 쌓여 메모리가 서서히 늘기 때문이다(한 번에 하나씩 쓰는 건 browserQueue가 보장).
//  - 작업마다 context 만 새로 열고 닫는다(쿠키·저장소 격리는 유지, 브라우저는 재사용).
//  - 일정 시간(기본 30분)이 지나면 브라우저를 통째로 재생성해 장기 누수를 막는다.
//  - 한 작업이 너무 오래 걸리면(멈춤) 타임아웃으로 브라우저를 강제 종료하고 다음에 새로 띄운다.
//  - 마지막 작업 뒤 일정 시간(기본 2분) 아무 요청이 없으면 브라우저를 닫아, 하루 한 번뿐인
//    자동 수집 사이사이에 Chromium 이 메모리를 붙들고 있지 않게 한다(다음 요청 때 다시 띄운다).
let browserQueue = Promise.resolve();
let sharedBrowser = null;
let sharedBrowserAt = 0;
let idleTimer = null;
const BROWSER_MAX_AGE_MS = Number(process.env.THREADS_BROWSER_MAX_AGE_MS || 30 * 60 * 1000);
const BROWSER_JOB_TIMEOUT_MS = Number(process.env.THREADS_BROWSER_TIMEOUT_MS || 60 * 1000);
const BROWSER_IDLE_MS = Number(process.env.THREADS_BROWSER_IDLE_MS || 2 * 60 * 1000);
async function closeSharedBrowser() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const b = sharedBrowser;
  sharedBrowser = null;
  if (b) { try { await b.close(); } catch { /* 이미 죽었을 수 있음 */ } }
}
async function getBrowser() {
  if (sharedBrowser && sharedBrowser.isConnected() && Date.now() - sharedBrowserAt < BROWSER_MAX_AGE_MS) return sharedBrowser;
  await closeSharedBrowser(); // 오래됐거나 끊겼으면 닫고 새로
  let chromium;
  try { ({ chromium } = require("playwright-core")); } catch { throw new Error("가상 브라우저(playwright-core)가 설치되어 있지 않습니다"); }
  const exe = process.env.CHROMIUM_PATH || (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);
  sharedBrowser = await chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  sharedBrowserAt = Date.now();
  sharedBrowser.on("disconnected", () => { sharedBrowser = null; });
  return sharedBrowser;
}
function browserText(url) {
  const job = browserQueue.then(async () => {
    if (process.env.THREADS_BROWSER === "off") throw new Error("가상 브라우저가 꺼져 있습니다");
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } // 새 작업이 들어오면 유휴 종료 예약 취소
    const browser = await getBrowser();
    let ctx = null;
    const timer = setTimeout(() => { closeSharedBrowser().catch(() => {}); }, BROWSER_JOB_TIMEOUT_MS); // 멈춘 작업은 브라우저째 강제 종료
    try {
      ctx = await browser.newContext({ locale: "ko-KR", timezoneId: "Asia/Seoul", userAgent: WEB_UA, viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForFunction(() => /조회\s*\d|\d\s*views?\b/i.test(document.body.innerText), null, { timeout: 15000 }).catch(() => {});
      // 글 아래 버튼(좋아요·답글·리포스트·공유)은 아이콘(svg aria-label) + 숫자 글자. 화면 맨 위(본문)의 첫 번째 것을 읽고, 숫자가 안 보이면 0.
      const acts = await page.evaluate(() => {
        const KEYS = { likes: /^(좋아요|좋아요 취소|likes?|unlike)$/i, replies: /^(답글|댓글|reply|comment)$/i, reposts: /^(리포스트|repost)$/i, shares: /^(공유|공유하기|share)$/i };
        const labelOf = (svg) => (svg.getAttribute("aria-label") || "").trim();
        const all = [...document.querySelectorAll("svg[aria-label]")];
        const labels = [...new Set(all.map(labelOf))].slice(0, 40);
        // 왼쪽 메뉴에도 "좋아요" 아이콘이 있으므로, 좋아요·답글 아이콘이 함께 들어 있는 작은 줄(글 아래 버튼 줄)을 찾는다
        let row = null;
        for (const svg of all.filter((x) => KEYS.likes.test(labelOf(x)))) {
          let el = svg;
          for (let i = 0; i < 8 && el && !row; i++) {
            el = el.parentElement;
            if (el && [...el.querySelectorAll("svg[aria-label]")].some((x) => KEYS.replies.test(labelOf(x))) && el.getBoundingClientRect().height < 100) row = el;
          }
          if (row) break;
        }
        const out = {};
        if (row) {
          for (const [k, re] of Object.entries(KEYS)) {
            const svg = [...row.querySelectorAll("svg[aria-label]")].find((x) => re.test(labelOf(x)));
            if (!svg) continue;
            const btn = svg.closest('[role="button"]');
            let el = btn || svg.parentElement, txt = el ? el.innerText || "" : "";
            for (let i = 0; !btn && i < 2 && el !== row && el && !/\d/.test(txt); i++) { el = el.parentElement; txt = el ? el.innerText || "" : ""; }
            const m = /([\d][\d,.]*)\s*(천|만|억|[KkMm])?/.exec(txt);
            out[k] = m ? [m[1], m[2] || ""] : [null, ""];
          }
        }
        return { out, seen: labels, bar: row ? row.outerHTML.slice(0, 1500) : null };
      });
      const counts = {};
      for (const [k, [n, u]] of Object.entries(acts.out)) counts[k] = n == null ? 0 : toCount(n, u);
      return { text: await page.evaluate(() => document.body.innerText), title: await page.title(), counts, seen: acts.seen, bar: acts.bar };
    } finally {
      clearTimeout(timer);
      if (ctx) { try { await ctx.close(); } catch { /* 브라우저가 이미 닫혔을 수 있음 */ } } // context 만 닫고 브라우저는 재사용
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { closeSharedBrowser().catch(() => {}); }, BROWSER_IDLE_MS); // 유휴 시 브라우저 해제
      if (idleTimer.unref) idleTimer.unref();
    }
  });
  browserQueue = job.catch(() => {});
  return job;
}
async function fetchPublic(url) {
  const u = new URL(url);
  if (!WEB_HOSTS.includes(u.hostname)) throw new Error("Threads 게시글 주소가 아닙니다.");
  const res = await fetch(u, { headers: { "User-Agent": WEB_UA, "Accept-Language": "ko-KR,ko;q=0.9", Accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`공개 페이지를 열지 못했습니다(HTTP ${res.status}). 숫자를 직접 입력할 수 있습니다.`);
  const html = await res.text();
  let views = parseViews(html), counts = {}, text = (metaOf(html, "og:description") || metaOf(html, "og:title")).slice(0, 200), why = "";
  if (isJunkText(text)) text = ""; // 로그인 안내 페이지 제목은 버린다
  if (views == null) {
    try {
      const b = await browserText(u.href);
      views = parseViews(b.text);
      counts = b.counts || {};
      if (!text) text = bodyOf(b.text);
    } catch (e) { why = ` · 브라우저 읽기 실패: ${e.message.split("\n")[0].slice(0, 120)}`; }
  }
  if (views == null) throw new Error(`공개 페이지에서 조회수를 찾지 못했습니다(로그인이 필요하거나 화면 구조가 다릅니다${why}). 숫자를 직접 입력할 수 있습니다.`);
  return { views, text, counts };
}

// 공유 링크(/share/코드)는 게시글 주소(/@계정/post/코드)로 이동하는 짧은 주소 → 따라가서 실제 주소를 얻는다
async function resolveShare(url) {
  let u;
  try { u = new URL(String(url || "").trim()); } catch { return url; }
  if (!WEB_HOSTS.includes(u.hostname) || !/^\/share\//.test(u.pathname)) return url;
  try {
    const res = await fetch(u, { headers: { "User-Agent": WEB_UA, "Accept-Language": "ko-KR,ko;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(20000) });
    const m = /\/post\/[A-Za-z0-9_-]+/.exec(res.url) || /\/@[\w.]+\/post\/[A-Za-z0-9_-]+/.exec(await res.text().catch(() => ""));
    if (/\/post\//.test(res.url)) return res.url;
    return m ? new URL(m[0], u.origin).href : url;
  } catch { return url; }
}

function mount(app, { dataDir, schedules }) {
  if (schedules) schedules.register("threads", "순위 체크 (Threads)", AUTO_HOUR);
  const hourOf = () => (schedules ? schedules.getHour("threads") : AUTO_HOUR);
  const file = path.join(dataDir, "threads.json");
  const load = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : { accounts: [], posts: [], meta: {} };
  };
  const save = (d) => fs.writeFileSync(file, JSON.stringify(d, null, 2), { mode: 0o600 }); // 토큰이 들어 있어 소유자만 읽게 한다
  const configured = () => !!(APP_ID && APP_SECRET);
  const redirectUri = (req) => process.env.THREADS_REDIRECT_URI || `${req.protocol}://${req.get("host")}/api/threads/callback`;
  const stateKey = () => crypto.createHash("sha256").update("threads-state:" + APP_SECRET).digest();
  const sign = (s) => crypto.createHmac("sha256", stateKey()).update(s).digest("base64url");
  const requireAdmin = (req, res, next) => (req.user && req.user.role === "admin" ? next() : res.status(403).json({ error: "forbidden" }));
  // 대행사(등록 권한) 또는 관리자만 게시글 등록 가능
  const requireSubmit = (req, res, next) => (req.user && (req.user.role === "admin" || req.user.canSubmit) ? next() : res.status(403).json({ error: "forbidden" }));
  // 확장(T)이 이 글을 열어 읽을 대상인가? 기본값: 공개 링크 글은 대상, 연결 계정 글은 비대상(서버가 API로 읽음).
  // 관리자가 "선택만 확장대상"으로 지정하면 소스와 무관하게 extScan(true/false)으로 덮어쓴다.
  // 확장(T)은 모든 프로젝트를 통틀어 한 번에 돈다. 그래서 대상 판정도 전역으로 한다:
  // - 어떤 글이든 "확장 대상"으로 명시 지정(extScan===true)된 게 하나라도 있으면 → 그 지정된 글만 대상
  // - 지정이 하나도 없으면(기본) → 공개 링크 글 전체가 대상(연결 계정 글은 서버 API가 읽음)
  const anyExplicitScan = (db) => db.posts.some((p) => p.extScan === true);
  const scanTarget = (p, explicit) => (explicit ? p.extScan === true : p.source === "public" && !p.extOff);
  const needConfig = (req, res, next) => (configured() ? next() : res.status(400).json({ error: "not_configured", message: "서버 환경 변수 THREADS_APP_ID / THREADS_APP_SECRET 이 설정되어 있지 않습니다." }));

  async function graph(method, url, params = {}) {
    const isGet = method === "GET";
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(isGet ? `${url}${url.includes("?") ? "&" : "?"}${qs}` : url, {
      method,
      headers: isGet ? {} : { "Content-Type": "application/x-www-form-urlencoded" },
      body: isGet ? undefined : qs,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status, code: data?.error?.code });
    }
    return data;
  }

  // ---- 게시글 주소 → 게시글 ID ----
  const shortcodeOf = (url) => (/\/post\/([A-Za-z0-9_-]+)/.exec(String(url || "")) || [])[1] || null;
  async function findMedia(account, shortcode) {
    let next = `${GRAPH}/v1.0/me/threads`;
    let params = { fields: "id,permalink,text,timestamp", limit: "100", access_token: account.token };
    for (let page = 0; page < 20 && next; page++) {
      const d = await graph("GET", next, params);
      const hit = (d.data || []).find((m) => shortcodeOf(m.permalink) === shortcode);
      if (hit) return hit;
      next = d.paging?.next || null;
      params = {}; // next 주소에 이미 모든 값이 들어 있다
    }
    return null;
  }

  // ---- 조회수 기록 ----
  const metricValue = (m) => (m.values && m.values[0] ? m.values[0].value : m.total_value ? m.total_value.value : null);
  async function fetchInsights(account, mediaId) {
    const d = await graph("GET", `${GRAPH}/v1.0/${mediaId}/insights`, { metric: METRICS.join(","), access_token: account.token });
    const out = {};
    for (const m of d.data || []) if (METRICS.includes(m.name)) out[m.name] = metricValue(m);
    return out;
  }
  async function refreshPost(db, post) {
    if (post.source === "public") {
      try {
        const r = await fetchPublic(post.url);
        const h = (post.history ??= {});
        h[today()] = { ...(h[today()] || {}), views: r.views, ...r.counts }; // 확장 프로그램이 기록한 좋아요·댓글을 지우지 않는다
        if (isJunkText(post.text)) post.text = ""; // 예전에 로그인 안내 문구가 제목으로 저장된 글은 비운다
        if ((!post.text || /^[\w.]+$/.test(post.text)) && r.text && !isJunkText(r.text)) post.text = r.text; // 예전에 아이디가 제목으로 잡힌 글도 고친다
        post.lastError = null;
        return true;
      } catch (e) { post.lastError = e.name === "TimeoutError" ? "공개 페이지 응답 시간이 초과되었습니다" : e.message; return false; }
    }
    const acc = db.accounts.find((a) => a.id === post.accountId);
    if (!acc) { post.lastError = "연결된 계정이 없습니다"; return false; }
    try {
      const ins = await fetchInsights(acc, post.mediaId);
      (post.history ??= {})[today()] = ins;
      const dates = Object.keys(post.history).sort();
      for (const d of dates.slice(0, Math.max(0, dates.length - KEEP_DAYS))) delete post.history[d];
      post.lastError = null;
      acc.error = null;
      return true;
    } catch (e) {
      post.lastError = e.code === 190 || e.status === 401 ? "계정 연결이 만료되었습니다. 다시 연결하세요" : e.message;
      if (e.code === 190 || e.status === 401) acc.error = "expired";
      return false;
    }
  }
  let running = false;
  let cancelScan = false; // "멈춤" 요청 플래그
  async function runAll(filter = () => true) {
    if (running) return { busy: true };
    running = true; cancelScan = false;
    try {
      const db = load();
      let ok = 0, fail = 0, clearedPending = false, stopped = false;
      for (const p of db.posts.filter(filter)) {
        if (cancelScan) { stopped = true; break; } // 멈춤 요청 시 다음 글부터 중단(여기까지는 저장)
        if (await refreshPost(db, p)) { ok++; if (p.extPending) { delete p.extPending; clearedPending = true; } } // 지정 글이 조회되면 대기 해제
        else fail++;
      }
      // "확장(T) 대상"으로 지정한 글이 전부 조회되면 자동으로 "확장대상 전체"(기본값)로 되돌린다 (중단 시엔 유지)
      if (!stopped && clearedPending && !db.posts.some((x) => x.extPending)) {
        for (const x of db.posts) { delete x.extScan; delete x.extOff; delete x.extPending; }
      }
      save(db);
      return { ok, fail, stopped };
    } finally { running = false; cancelScan = false; }
  }

  // ---- 토큰 갱신(장기 토큰은 약 60일 만료) ----
  // 갱신하면 만료가 다시 60일로 늘어나고 응답의 expires_in 으로 실제 만료일을 알 수 있다. (발급 후 24시간이 지나야 갱신 가능)
  // 일주일마다 갱신해 항상 만료일이 한참 남아 있게 한다.
  const REFRESH_EVERY_MS = 7 * 86400e3;
  async function refreshAccount(a) {
    try {
      const d = await graph("GET", `${GRAPH}/refresh_access_token`, { grant_type: "th_refresh_token", access_token: a.token });
      a.token = d.access_token || a.token;
      a.expiresAt = new Date(Date.now() + (d.expires_in || 5184000) * 1000).toISOString();
      a.lastRefreshAt = new Date().toISOString();
      a.error = null;
      a.refreshError = null;
      return { ok: true };
    } catch (e) {
      a.refreshError = e.message;
      if (e.code === 190 || e.status === 401) a.error = "expired"; // 이미 만료됨 → 다시 연결 필요
      return { ok: false, message: e.message };
    }
  }
  async function refreshTokens() {
    const db = load();
    let changed = false;
    for (const a of db.accounts) {
      const last = new Date(a.lastRefreshAt || a.createdAt || 0).getTime();
      const nearExpiry = a.expiresAt && new Date(a.expiresAt).getTime() - Date.now() < 10 * 86400e3;
      if (Date.now() - last < REFRESH_EVERY_MS && !nearExpiry) continue;
      await refreshAccount(a);
      changed = true;
    }
    if (changed) save(db);
  }

  // ---- API ----
  const publicAccount = (a) => ({ id: a.id, projectId: a.projectId, username: a.username, expiresAt: a.expiresAt, lastRefreshAt: a.lastRefreshAt || null, refreshError: a.refreshError || null, error: a.error || null });
  app.get("/api/threads/config", requireAdmin, (req, res) => res.json({ configured: configured(), redirectUri: redirectUri(req), scopes: SCOPES.split(",") }));

  app.get("/api/threads", (req, res) => {
    const pid = String(req.query.projectId || "");
    const db = load();
    // 대행사(등록 권한) 계정은 자기가 등록한 글만 본다
    const onlyMine = req.user && req.user.role !== "admin" && req.user.canSubmit;
    res.json({
      configured: configured(),
      accounts: onlyMine ? [] : db.accounts.filter((a) => !pid || a.projectId === pid).map(publicAccount),
      posts: (() => { const explicit = anyExplicitScan(db); return db.posts.filter((p) => (!pid || p.projectId === pid) && (!onlyMine || p.createdBy === req.user.username)).map((p) => { const { id, projectId, url, text, postedAt, history, lastError, source, extAt, createdAt, favorite, copied } = p; return { id, projectId, url, text: isJunkText(text) ? "" : text, postedAt, source: source || "api", extAt: extAt || null, history: history || {}, lastError: lastError || null, createdAt: createdAt || null, favorite: !!favorite, copied: !!copied, extScan: scanTarget(p, explicit) }; }); })(),
      running,
      lastAutoDate: db.meta.lastAutoDate || null,
    });
  });

  app.get("/api/threads/connect", requireAdmin, needConfig, (req, res) => {
    const projectId = String(req.query.projectId || "");
    if (!projectId) return res.status(400).json({ error: "invalid_input" });
    const body = b64({ p: projectId, n: crypto.randomBytes(8).toString("hex"), e: Date.now() + 15 * 60 * 1000 });
    const q = new URLSearchParams({ client_id: APP_ID, redirect_uri: redirectUri(req), scope: SCOPES, response_type: "code", state: `${body}.${sign(body)}` });
    res.redirect(`${AUTH_BASE}/oauth/authorize?${q}`);
  });

  app.get("/api/threads/callback", requireAdmin, needConfig, async (req, res) => {
    const back = (msg) => res.redirect(`/threads.html?${msg}`);
    try {
      if (req.query.error) return back("error=" + encodeURIComponent(req.query.error_description || req.query.error));
      const [body, sig] = String(req.query.state || "").split(".");
      if (!body || !sig || sig.length !== sign(body).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(body)))) return back("error=" + encodeURIComponent("잘못된 요청입니다(state). 다시 연결해 주세요."));
      const st = JSON.parse(Buffer.from(body, "base64url").toString("utf-8"));
      if (st.e < Date.now()) return back("error=" + encodeURIComponent("연결 시간이 지났습니다. 다시 연결해 주세요."));
      const code = String(req.query.code || "").replace(/#_$/, "");
      const short = await graph("POST", `${GRAPH}/oauth/access_token`, { client_id: APP_ID, client_secret: APP_SECRET, code, grant_type: "authorization_code", redirect_uri: redirectUri(req) });
      const long = await graph("GET", `${GRAPH}/access_token`, { grant_type: "th_exchange_token", client_secret: APP_SECRET, access_token: short.access_token });
      const me = await graph("GET", `${GRAPH}/v1.0/me`, { fields: "id,username", access_token: long.access_token });
      const db = load();
      const existing = db.accounts.find((a) => a.userId === String(me.id) && a.projectId === st.p);
      const acc = existing || { id: crypto.randomUUID(), projectId: st.p, userId: String(me.id), createdAt: new Date().toISOString() };
      Object.assign(acc, { username: me.username, token: long.access_token, expiresAt: new Date(Date.now() + (long.expires_in || 5184000) * 1000).toISOString(), error: null });
      if (!existing) db.accounts.push(acc);
      save(db);
      back("connected=" + encodeURIComponent(me.username || ""));
    } catch (e) {
      back("error=" + encodeURIComponent(`Threads 연결 실패: ${e.message}`));
    }
  });

  // 토큰으로 연결: Meta 앱의 "사용자 토큰 생성기"에서 받은 장기 액세스 토큰을 붙여넣는다(OAuth 콜백 주소 설정이 필요 없다).
  app.post("/api/threads/accounts/token", requireAdmin, async (req, res) => {
    const projectId = String((req.body || {}).projectId || "");
    const token = String((req.body || {}).token || "").trim();
    if (!projectId || token.length < 20) return res.status(400).json({ error: "invalid_input", message: "프로젝트와 액세스 토큰을 입력하세요." });
    try {
      const me = await graph("GET", `${GRAPH}/v1.0/me`, { fields: "id,username", access_token: token });
      const db = load();
      const existing = db.accounts.find((a) => a.userId === String(me.id) && a.projectId === projectId);
      const acc = existing || { id: crypto.randomUUID(), projectId, userId: String(me.id), createdAt: new Date().toISOString() };
      // 생성기 토큰은 장기 토큰(약 60일). 만료 10일 전부터 서버가 자동 갱신한다.
      Object.assign(acc, { username: me.username, token, expiresAt: new Date(Date.now() + 60 * 86400e3).toISOString(), error: null, via: "token" });
      if (!existing) db.accounts.push(acc);
      save(db);
      res.status(201).json({ username: me.username });
    } catch (e) {
      res.status(400).json({ error: "bad_token", message: `토큰을 확인하지 못했습니다: ${e.message}` });
    }
  });

  // 지금 갱신: 토큰 갱신이 동작하는지 바로 확인(발급 후 24시간이 지나야 성공)
  app.post("/api/threads/accounts/:id/refresh", requireAdmin, async (req, res) => {
    const db = load();
    const a = db.accounts.find((x) => x.id === req.params.id);
    if (!a) return res.status(404).json({ error: "not_found" });
    const r = await refreshAccount(a);
    save(db);
    if (!r.ok) return res.status(400).json({ error: "refresh_failed", message: `갱신하지 못했습니다: ${r.message}` });
    res.json({ ok: true, expiresAt: a.expiresAt });
  });

  app.delete("/api/threads/accounts/:id", requireAdmin, (req, res) => {
    const db = load();
    db.accounts = db.accounts.filter((a) => a.id !== req.params.id);
    db.posts = db.posts.filter((p) => p.accountId !== req.params.id);
    save(db);
    res.json({ ok: true });
  });

  app.post("/api/threads/posts", requireSubmit, async (req, res) => {
    const { projectId } = req.body || {};
    // 대행사 계정은 자신에게 허용된 프로젝트에만 등록 가능
    if (req.user.role !== "admin" && !(req.user.projectIds || []).includes(String(projectId))) return res.status(403).json({ error: "forbidden" });
    const url = await resolveShare((req.body || {}).url);
    const code = shortcodeOf(url);
    if (!projectId || !code) return res.status(400).json({ error: "invalid_url", message: "Threads 게시글 주소(…/post/코드 또는 공유 링크)를 입력하세요. 공유 링크를 열지 못했다면 브라우저 주소창에 나타난 주소를 붙여넣어 보세요." });
    const db = load();
    if (db.posts.some((p) => p.projectId === projectId && p.shortcode === code)) return res.status(409).json({ error: "exists", message: "이미 등록된 게시글입니다." });
    let found = null, account = null;
    for (const a of db.accounts.filter((x) => x.projectId === projectId && !x.error)) {
      try { found = await findMedia(a, code); } catch { /* 이 계정에서 못 찾으면 공개 링크로 등록 */ }
      if (found) { account = a; break; }
    }
    const base = { id: crypto.randomUUID(), projectId, shortcode: code, history: {}, createdAt: new Date().toISOString(), createdBy: req.user.username };
    let post;
    if (found) post = { ...base, accountId: account.id, url: found.permalink || String(url), mediaId: found.id, text: String(found.text || "").slice(0, 200), postedAt: found.timestamp || null };
    else {
      let u;
      try { u = new URL(String(url)); } catch { /* 아래에서 처리 */ }
      if (!u || !WEB_HOSTS.includes(u.hostname)) return res.status(400).json({ error: "invalid_url", message: "threads.com 게시글 주소를 입력하세요." });
      post = { ...base, source: "public", url: u.origin + u.pathname, text: "", postedAt: null };
    }
    db.posts.push(post);
    // 첫 조회수는 최대 4초만 기다린다. 그 안에 끝나면 바로 기록하고, 더 걸리면(브라우저 큐가 밀리는 등) 백그라운드로 넘겨 등록을 즉시 끝낸다.
    const reading = refreshPost(db, post).catch((e) => { post.lastError = e.message; return false; });
    const done = await Promise.race([reading.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))]);
    save(db);
    res.status(201).json({ id: post.id, source: post.source || "api", lastError: done ? post.lastError : null, pending: !done });
    if (!done) { // 아직 조회가 안 끝났으면 끝난 뒤 결과를 반영해 다시 저장한다
      reading.then(() => { const cur = load(); const t = cur.posts.find((p) => p.id === post.id); if (t) { t.history = post.history; t.text = post.text; t.lastError = post.lastError; t.postedAt = post.postedAt; save(cur); } }).catch(() => {});
    }
  });

  // 숫자 직접 입력(공개 링크로 등록한 글): 자동으로 못 읽을 때 오늘 조회수를 손으로 기록한다.
  app.post("/api/threads/posts/:id/manual", requireAdmin, (req, res) => {
    const db = load();
    const p = db.posts.find((x) => x.id === req.params.id);
    const views = Number((req.body || {}).views);
    if (!p || p.source !== "public") return res.status(404).json({ error: "not_found" });
    if (!Number.isInteger(views) || views < 0) return res.status(400).json({ error: "invalid_input", message: "조회수는 0 이상의 정수로 입력하세요." });
    (p.history ??= {})[today()] = { views };
    p.lastError = null;
    save(db);
    res.json({ ok: true });
  });

  app.post("/api/threads/posts/:id/favorite", requireAdmin, (req, res) => {
    const db = load();
    const p = db.posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    p.favorite = !!(req.body || {}).favorite;
    save(db);
    res.json({ ok: true, favorite: p.favorite });
  });

  // 게시글 수정 (관리자 전용): 링크(url) 또는 프로젝트(projectId) 변경
  app.patch("/api/threads/posts/:id", requireAdmin, async (req, res) => {
    const db = load();
    const p = db.posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    const body = req.body || {};
    if (body.url != null) {
      const url = await resolveShare(String(body.url));
      const code = shortcodeOf(url);
      if (!code) return res.status(400).json({ error: "invalid_url", message: "Threads 게시글 주소(…/post/코드 또는 공유 링크)를 입력하세요." });
      if (db.posts.some((x) => x.id !== p.id && x.projectId === p.projectId && x.shortcode === code)) return res.status(409).json({ error: "exists", message: "같은 프로젝트에 이미 등록된 게시글입니다." });
      let u; try { u = new URL(String(url)); } catch { /* 아래에서 처리 */ }
      if (!u || !WEB_HOSTS.includes(u.hostname)) return res.status(400).json({ error: "invalid_url", message: "threads.com 게시글 주소를 입력하세요." });
      p.url = u.origin + u.pathname;
      p.shortcode = code;
      p.lastError = null;
      save(db);
      return res.json({ ok: true, url: p.url });
    }
    const pid = String(body.projectId || "").trim();
    if (!pid) return res.status(400).json({ error: "invalid_input", message: "변경할 내용을 지정하세요." });
    p.projectId = pid;
    save(db);
    res.json({ ok: true, projectId: pid });
  });

  // 게시글을 다른 프로젝트로 복사 (관리자 전용) — 대행사가 등록한 글(원본 유지)을 실제 프로젝트에도 추가할 때
  app.post("/api/threads/posts/:id/copy", requireAdmin, (req, res) => {
    const db = load();
    const p = db.posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    const pid = String((req.body || {}).projectId || "").trim();
    if (!pid) return res.status(400).json({ error: "invalid_input", message: "복사할 프로젝트를 지정하세요." });
    if (pid === p.projectId) return res.status(400).json({ error: "invalid_input", message: "같은 프로젝트입니다." });
    if (db.posts.some((x) => x.projectId === pid && x.shortcode === p.shortcode)) return res.status(409).json({ error: "exists", message: "해당 프로젝트에 이미 등록된 게시글입니다." });
    const copy = { ...p, id: crypto.randomUUID(), projectId: pid, favorite: false, copied: false, history: { ...(p.history || {}) }, createdAt: new Date().toISOString(), createdBy: req.user.username };
    db.posts.push(copy);
    p.copied = true; // 원본에 "복사함" 표시(두 계정 모두 보이도록 저장) — 중복 복사 방지
    save(db);
    res.status(201).json({ id: copy.id, projectId: pid, copied: true });
  });

  // "복사함" 표시 수동 토글(관리자 전용) — 잘못 표시됐을 때 해제용
  app.post("/api/threads/posts/:id/copied", requireAdmin, (req, res) => {
    const db = load();
    const p = db.posts.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    p.copied = !!(req.body || {}).copied;
    save(db);
    res.json({ ok: true, copied: p.copied });
  });

  app.delete("/api/threads/posts/:id", requireAdmin, (req, res) => {
    const db = load();
    db.posts = db.posts.filter((p) => p.id !== req.params.id);
    save(db);
    res.json({ ok: true });
  });

  // ---- Chrome 확장 프로그램 연동: 담당자 PC 의 로그인된 Chrome 이 글을 열어 좋아요·댓글까지 읽어 보낸다 ----
  // 확장 프로그램은 로그인 쿠키 대신 전용 키(X-Ext-Key)로 인증한다. 키는 관리자가 화면에서 확인·재발급한다.
  const extKey = (db) => (db.meta.extKey ||= crypto.randomBytes(24).toString("hex"));
  const extAuth = (req, res, next) => {
    const db = load();
    const given = Buffer.from(String(req.get("x-ext-key") || ""));
    const want = Buffer.from(extKey(db));
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).json({ error: "bad_key", message: "확장 프로그램 키가 올바르지 않습니다." });
    next();
  };
  app.get("/api/threads/ext-key", requireAdmin, (req, res) => { const db = load(); const k = extKey(db); save(db); res.json({ key: k }); });
  app.post("/api/threads/ext-key", requireAdmin, (req, res) => { const db = load(); db.meta.extKey = crypto.randomBytes(24).toString("hex"); save(db); res.json({ key: db.meta.extKey }); });
  app.get("/api/threads/ext/tasks", extAuth, (req, res) => {
    const db = load();
    // 확장 스캔 대상인 글만 (기본: 공개 링크 글 + 관리자가 지정한 연결 계정 글)
    const explicit = anyExplicitScan(db);
    res.json({ date: today(), posts: db.posts.filter((p) => scanTarget(p, explicit)).map((p) => ({ id: p.id, url: p.url })) });
  });

  // 확장 조회 대상 지정 (관리자 전용): 해당 프로젝트에서 체크한 글만 확장 스캔 대상으로 남기고 나머지는 제외 (공개·연결 계정 모두 가능)
  app.post("/api/threads/ext-scope", requireAdmin, (req, res) => {
    const db = load();
    const body = req.body || {};
    // "확장대상 전체": 모든 프로젝트의 확장 지정을 전부 해제한다
    if (body.reset) { for (const p of db.posts) { delete p.extScan; delete p.extOff; delete p.extPending; } save(db); return res.json({ ok: true, count: db.posts.filter((p) => p.source === "public").length, allProjects: true }); }
    const pid = String(body.projectId || "").trim();
    if (!pid) return res.status(400).json({ error: "invalid_input", message: "프로젝트를 지정하세요." });
    const ps = db.posts.filter((p) => p.projectId === pid);
    const ids = Array.isArray(body.postIds) ? body.postIds.map(String) : [];
    if (!ids.length) return res.status(400).json({ error: "invalid_input", message: "대상으로 지정할 글을 먼저 체크하세요." });
    let on = 0;
    // 지정한 글엔 extPending(이번 조회 라운드 대기) 표시 → 전부 보고되면 자동으로 기본값으로 되돌린다
    for (const p of ps) { p.extScan = ids.includes(p.id); delete p.extOff; if (p.extScan) { p.extPending = true; on++; } else delete p.extPending; }
    save(db);
    res.json({ ok: true, on });
  });
  app.post("/api/threads/ext/report", extAuth, (req, res) => {
    const db = load();
    const explicit = anyExplicitScan(db);
    const p = db.posts.find((x) => x.id === String((req.body || {}).postId || "") && scanTarget(x, explicit));
    if (!p) return res.status(404).json({ error: "not_found" });
    const num = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
    const got = {};
    for (const k of ["views", "likes", "replies", "reposts", "shares"]) { const v = num((req.body || {})[k]); if (v != null) got[k] = v; }
    if (!Object.keys(got).length) return res.status(400).json({ error: "invalid_input", message: "기록할 숫자가 없습니다." });
    const h = (p.history ??= {});
    h[today()] = { ...(h[today()] || {}), ...got };
    const t = String((req.body || {}).text || "").trim().slice(0, 200);
    if (isJunkText(p.text)) p.text = "";
    if (t && !isJunkText(t) && (!p.text || /^[\w.]+$/.test(p.text))) p.text = t; // 본문이 아직 없는 글만 채운다(이미 있는 제목은 유지)
    p.lastError = null;
    p.extAt = new Date().toISOString();
    // "확장(T) 대상" 지정 조회가 끝났는지 확인: 이 글이 대기중이었고, 남은 대기 글이 없으면
    // 자동으로 "확장대상 전체"(기본값)로 되돌린다.
    const wasPending = !!p.extPending;
    delete p.extPending;
    let autoReset = false;
    if (wasPending && !db.posts.some((x) => x.extPending)) {
      for (const x of db.posts) { delete x.extScan; delete x.extOff; delete x.extPending; }
      autoReset = true;
    }
    save(db);
    res.json({ ok: true, saved: got, autoReset });
  });
  // 확장 프로그램 설치 파일(zip) 내려받기: extension/ 폴더를 묶어 보낸다
  app.get("/api/threads/extension.zip", requireAdmin, async (req, res) => {
    const JSZip = require("jszip");
    const dir = path.join(__dirname, "extension");
    const zip = new JSZip();
    for (const f of fs.readdirSync(dir)) zip.file(`threads-extension/${f}`, fs.readFileSync(path.join(dir, f)));
    res.set({ "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="threads-extension.zip"' });
    res.send(await zip.generateAsync({ type: "nodebuffer" }));
  });

  // 진단(관리자): 서버가 공개 페이지로 실제로 받는 내용을 요약해 보여준다(조회수를 못 읽을 때 원인 확인용)
  app.get("/api/threads/debug", requireAdmin, async (req, res) => {
    try {
      // n=2 처럼 번호를 주면 등록된 공개 글의 n번째 주소를 쓴다(주소를 복사하지 않아도 진단 가능)
      const pub = load().posts.filter((p) => p.source === "public");
      const u = new URL(req.query.n ? (pub[Number(req.query.n) - 1] || {}).url : String(req.query.url || ""));
      if (!WEB_HOSTS.includes(u.hostname)) return res.status(400).json({ error: "invalid_url" });
      if (req.query.browser) {
        const b = await browserText(u.href);
        return res.json({ mode: "browser", title: b.title, parsedViews: parseViews(b.text), counts: b.counts, iconLabels: b.seen, actionBar: b.bar, length: b.text.length, text: b.text.slice(0, 1500) });
      }
      const r = await fetch(u, { headers: { "User-Agent": WEB_UA, "Accept-Language": "ko-KR,ko;q=0.9", Accept: "text/html" }, redirect: "follow", signal: AbortSignal.timeout(20000) });
      const html = await r.text();
      const around = (re) => [...html.matchAll(re)].slice(0, 8).map((m) => html.slice(Math.max(0, m.index - 80), m.index + 120).replace(/\s+/g, " "));
      res.json({ status: r.status, finalUrl: r.url, length: html.length, title: (/<title[^>]*>([^<]*)/i.exec(html) || [])[1] || "", ogTitle: metaOf(html, "og:title"), ogDescription: metaOf(html, "og:description").slice(0, 200), parsedViews: parseViews(html), viewMentions: around(/조회|views?\b|view_count|impression/gi), loginWall: /login|log in|로그인/i.test(html.slice(0, 20000)), head: html.slice(0, 300) });
    } catch (e) { res.status(400).json({ error: "fetch_failed", message: e.message }); }
  });

  app.post("/api/threads/run", requireAdmin, async (req, res) => {
    const { projectId, postId, postIds } = req.body || {};
    const ids = Array.isArray(postIds) ? new Set(postIds.map(String)) : null; // 체크한 글만 조회
    const r = await runAll((p) => (ids ? ids.has(p.id) : postId ? p.id === postId : !projectId || p.projectId === projectId));
    if (r.busy) return res.status(409).json({ error: "busy" });
    res.json(r);
  });

  // 진행 중인 조회 멈춤 (관리자 전용): 현재 글까지만 기록하고 다음부터 중단
  app.post("/api/threads/stop", requireAdmin, (req, res) => {
    if (!running) return res.json({ ok: false, idle: true });
    cancelScan = true;
    res.json({ ok: true });
  });

  // 매일 KST AUTO_HOUR 시 이후 첫 확인 시점에 전체 게시글 기록 + 토큰 갱신 (순위 체크와 같은 스케줄)
  if (process.env.RANK_AUTO !== "off") {
    setInterval(async () => {
      try {
        const kst = new Date(Date.now() + 9 * 3600e3);
        if (running || kst.getUTCHours() < hourOf()) return;
        const db = load();
        if (db.meta.lastAutoDate === today() || !db.posts.length) return;
        db.meta.lastAutoDate = today();
        save(db);
        await refreshTokens();
        await runAll();
      } catch (e) { console.error("[threads] auto run failed:", e.message); }
    }, Number(process.env.THREADS_AUTO_INTERVAL_MS || 10 * 60 * 1000)).unref(); // 테스트에서만 짧게 바꾼다
  }

  // ---- 데이터 백업(JSON) ----
  app.get("/api/threads/backup.json", requireAdmin, (req, res) => {
    res.set("Content-Disposition", `attachment; filename="threads-backup-${today()}.json"`);
    res.type("application/json").send(JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), data: load() }, null, 2));
  });
  app.post("/api/threads/import", requireAdmin, (req, res) => {
    const body = req.body || {};
    const incoming = body.data && typeof body.data === "object" ? body.data : body; // {version,data} 또는 원본 모두 허용
    if (!incoming || !Array.isArray(incoming.posts)) return res.status(400).json({ error: "invalid", message: "백업 파일 형식이 올바르지 않습니다(posts 배열이 없음)." });
    const db = load();
    const have = new Set(db.posts.map((p) => p.id));
    let addedPosts = 0;
    for (const p of incoming.posts) if (p && p.id && !have.has(p.id)) { db.posts.push(p); have.add(p.id); addedPosts++; }
    const haveAcc = new Set(db.accounts.map((a) => a.id));
    let addedAccounts = 0;
    for (const a of (incoming.accounts || [])) if (a && a.id && !haveAcc.has(a.id)) { db.accounts.push(a); haveAcc.add(a.id); addedAccounts++; }
    save(db);
    res.json({ ok: true, addedPosts, addedAccounts }); // 기존에 없는 id 만 추가(안전 병합)
  });

  // ---- 엑셀(CSV) 다운로드: 작업한 글 주소(URL) 포함 ----
  app.get("/api/threads/export.csv", requireAdmin, (req, res) => {
    const db = load();
    const pid = String(req.query.projectId || "");
    let projects = [];
    try { projects = (JSON.parse(fs.readFileSync(path.join(dataDir, "db.json"), "utf-8")).projects) || []; } catch { /* 이름 못 읽으면 ID 로 */ }
    const pname = (id) => (projects.find((p) => p.id === id) || {}).name || id || "";
    const csvCell = (v) => { const s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const head = ["프로젝트", "게시글", "글 주소(URL)", "소스", "등록일", "최근 조회일", "조회수", "좋아요", "댓글", "리포스트"];
    const rows = [head];
    for (const p of db.posts.filter((x) => !pid || x.projectId === pid)) {
      const dates = Object.keys(p.history || {}).sort();
      const last = dates[dates.length - 1];
      const h = (last && p.history[last]) || {};
      rows.push([pname(p.projectId), p.text || p.url || "", p.url || "", p.source === "public" ? "공개 링크" : "연결 계정", (p.createdAt || "").slice(0, 10), last || "", h.views ?? "", h.likes ?? "", h.replies ?? "", h.reposts ?? ""]);
    }
    const csv = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n"); // BOM: 엑셀 한글 깨짐 방지
    const fname = `스레드_${pid ? pname(pid) || "프로젝트" : "전체"}_${today()}.csv`.replace(/[\\/:*?"<>|]/g, "_");
    res.set("Content-Disposition", `attachment; filename="threads.csv"; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.type("text/csv; charset=utf-8").send(csv);
  });

  return { exportData: () => load(), importData: (d) => save(d), file };
}

module.exports = { mount, parseViews, bodyOf, isJunkText };
