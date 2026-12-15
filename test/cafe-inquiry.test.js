// 카페 문의글 찾기: 문의글 판별 + 모니터 CRUD + 다중 실행시각 + 키워드 + 답변함 + 권한
const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("cafe-inquiry: 문의글 판별(질문 신호 있는 제목만)", () => {
  const { isInquiry } = require("../cafe-inquiry");
  // 문의/질문/추천 성격 → true
  for (const t of ["강남 한의원 추천해주세요", "교통사고 한의원 어디가 좋을까요?", "산후조리 잘하는 곳 문의", "다이어트 한약 효과 있나요", "여기 가보신 분 후기 좀", "A vs B 비교 고민되네요"]) assert.strictEqual(isInquiry(t), true, t);
  // 단순 홍보/후기성(질문 신호 없음) → false
  for (const t of ["저희 한의원 이벤트 안내drop", "오늘 진료 받고 왔습니다", "신메뉴 출시 소식"]) assert.strictEqual(isInquiry(t), false, t);
});

test("cafe-inquiry: AI 최종 통과 기준(TRUE_QUESTION & relevance>=2)", () => {
  const { aiPassed } = require("../cafe-inquiry");
  assert.strictEqual(aiPassed({ type: "TRUE_QUESTION", relevance: 2 }), true);
  assert.strictEqual(aiPassed({ type: "TRUE_QUESTION", relevance: 3 }), true);
  assert.strictEqual(aiPassed({ type: "TRUE_QUESTION", relevance: 1 }), false); // 접점 부족
  assert.strictEqual(aiPassed({ type: "RHETORICAL_AD", relevance: 3 }), false); // 광고
  assert.strictEqual(aiPassed({ type: "SIMPLE_VENT", relevance: 3 }), false);   // 푸념
  assert.strictEqual(aiPassed({ error: "AI HTTP 500" }), true); // 판별 실패 시엔 놓치지 않도록 통과
  assert.strictEqual(aiPassed(null), true);                     // AI 미사용
});

test("cafe-inquiry: 모니터/시각/키워드/답변함/권한", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cafeinq-"));
  const port = 5400 + Math.floor(Math.random() * 300);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", CAFE_COMMENT_AUTO: "off", CAFE_ALERT_AUTO: "off", CAFE_INQUIRY_AUTO: "off", APP_PASSWORD: "adminpass123", MASTER_PASSWORD: "masterpass123" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  const client = () => { let cookie = ""; return { call: async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; const data = await r.json().catch(() => null); return { status: r.status, data }; } }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const anon = client(), admin = client(), master = client();
    assert.strictEqual((await anon.call("GET", "/api/cafe-inquiry/monitors")).status, 401); // 비로그인 차단
    assert.strictEqual((await admin.call("POST", "/api/login", { username: "admin", password: "adminpass123" })).status, 200);
    assert.strictEqual((await master.call("POST", "/api/login", { username: "master", password: "masterpass123" })).status, 200);
    // 관리자·마스터 모두 접근 가능(회원/비로그인은 차단)
    assert.strictEqual((await admin.call("GET", "/api/cafe-inquiry/monitors")).status, 200);
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors")).status, 200);

    // 생성: 이름 필수, 기본 시각은 지정값 정규화
    assert.strictEqual((await master.call("POST", "/api/cafe-inquiry/monitors", { name: "" })).status, 400);
    const c = await master.call("POST", "/api/cafe-inquiry/monitors", { name: "교통사고 문의", times: ["13:00", "09:00", "09:00", "bad"] });
    assert.strictEqual(c.status, 201);
    const id = c.data.monitor.id;
    assert.deepStrictEqual(c.data.monitor.times, ["09:00", "13:00"]); // 중복·무효 제거 + 정렬
    assert.strictEqual(c.data.monitor.paused, false);
    assert.strictEqual(c.data.monitor.useAi, true);     // 기본 사용(키 없으면 실제론 미동작)
    assert.strictEqual(c.data.monitor.aiActive, false); // 테스트 환경엔 AI 키 없음

    // AI 사용 여부 토글 + 목록 응답의 aiAvailable(키 없음→false)
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors")).data.aiAvailable, false);
    assert.strictEqual((await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { useAi: false })).data.monitor.useAi, false);
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/" + id)).data.useAi, false);

    // 시각 수정(수동 지정): 여러 개
    const p = await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { times: ["08:00", "12:30", "18:00"] });
    assert.deepStrictEqual(p.data.monitor.times, ["08:00", "12:30", "18:00"]);
    assert.strictEqual(p.data.monitor.scheduleLabel.includes("3회"), true);
    // 빈 배열이면 09:00 기본
    assert.deepStrictEqual((await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { times: [] })).data.monitor.times, ["09:00"]);
    // 간격 반복: 00:00부터 180분 간격 → 하루 8회(00:00,03:00,...,21:00)
    const iv = await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { intervalMin: 180, startTime: "00:00" });
    assert.strictEqual(iv.data.monitor.intervalMin, 180);
    assert.deepStrictEqual(iv.data.monitor.times, ["00:00", "03:00", "06:00", "09:00", "12:00", "15:00", "18:00", "21:00"]);
    assert.ok(iv.data.monitor.scheduleLabel.includes("180분 간격"));
    // 간격 해제(0) → 지정 시각 모드로 복귀
    const off = await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { intervalMin: 0, times: ["10:00"] });
    assert.strictEqual(off.data.monitor.intervalMin, 0);
    assert.deepStrictEqual(off.data.monitor.times, ["10:00"]);

    // 키워드 추가/일괄/삭제
    await master.call("POST", "/api/cafe-inquiry/monitors/" + id + "/keywords", { keyword: "교통사고 한의원 추천" });
    await master.call("POST", "/api/cafe-inquiry/monitors/" + id + "/keywords/bulk", { keywords: "자동차보험 한의원, 교통사고 한방\n추나요법 어디" });
    let kd = await master.call("GET", "/api/cafe-inquiry/monitors/" + id + "/keywords");
    assert.strictEqual(kd.data.keywords.length, 4);
    await master.call("DELETE", "/api/cafe-inquiry/monitors/" + id + "/keywords/" + encodeURIComponent("교통사고 한방"));
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/" + id + "/keywords")).data.keywords.length, 3);

    // AI 키워드 추천: AI 키 없으면 400
    assert.strictEqual((await master.call("POST", "/api/cafe-inquiry/monitors/" + id + "/suggest-keywords")).status, 400);

    // 답변함 표시(URL 전역) 토글 + 기록 응답에 answered 포함
    const link = "https://cafe.naver.com/abc/123";
    await master.call("POST", "/api/cafe-inquiry/monitors/" + id + "/answered", { link });
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/" + id + "/history")).data.answered[link], true);
    await master.call("POST", "/api/cafe-inquiry/monitors/" + id + "/answered", { link, answered: false });
    assert.ok(!(await master.call("GET", "/api/cafe-inquiry/monitors/" + id + "/history")).data.answered[link]);

    // 상세는 웹훅 값을 돌려줘야 함(칸 채우기용)
    await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { slackWebhookUrl: "https://hooks.slack.com/services/x" });
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/" + id)).data.slackWebhookUrl, "https://hooks.slack.com/services/x");
    // 추가 지시(캠페인 목적) 저장/조회 — AI 판별 기준으로 쓰임
    await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { instruction: "교보라플 독감미니보험을 자연스럽게 소개할 수 있는 글 우선" });
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/" + id)).data.instruction, "교보라플 독감미니보험을 자연스럽게 소개할 수 있는 글 우선");

    // 키워드 없으면 실행 거부 아님(지금은 키워드 3개라 409/busy 아님) — 키워드 0개 모니터로 400 확인
    const empty = await master.call("POST", "/api/cafe-inquiry/monitors", { name: "빈모니터" });
    assert.strictEqual((await master.call("POST", "/api/cafe-inquiry/monitors/" + empty.data.monitor.id + "/run")).status, 400);

    // 일시중지/재개
    assert.strictEqual((await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { paused: true })).data.monitor.paused, true);
    assert.strictEqual((await master.call("PATCH", "/api/cafe-inquiry/monitors/" + id, { paused: false })).data.monitor.paused, false);

    // 삭제
    await master.call("DELETE", "/api/cafe-inquiry/monitors/" + empty.data.monitor.id);
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors")).data.monitors.length, 1);
    assert.strictEqual((await master.call("GET", "/api/cafe-inquiry/monitors/nope")).status, 404);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
