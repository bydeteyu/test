// 카페글 노출 알림: 모니터 CRUD + 키워드 + 일시중지 + 가져오기(Python/이 앱 형식) + 권한
const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("cafe-alert: 통합검색 파서(제목·카페명·작성일·7일이내)", () => {
  const { parseCafePosts, isRecent } = require("../cafe-alert");
  const html = `<html><body>
    <div><a href="https://cafe.naver.com/koreanmania">코리안매니아</a><span>어제</span>
      <a href="https://cafe.naver.com/koreanmania/12345">남편의 우울증</a>
      <a href="https://cafe.naver.com/koreanmania/12345">아주 긴 본문 미리보기 텍스트입니다 어쩌구저쩌구</a></div>
    <div><a href="https://cafe.naver.com/f-e/cafes/301/articles/999">세로토닌 후기</a>
      <a href="https://cafe.naver.com/myomahealing">근종힐링카페</a><span>2024.11.05.</span></div>
  </body></html>`;
  const posts = parseCafePosts(html);
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(posts[0].title, "남편의 우울증"); // 긴 본문이 아니라 깔끔한 제목
  assert.strictEqual(posts[0].cafe, "코리안매니아");    // 슬러그가 아니라 표시 이름
  assert.strictEqual(posts[0].date, "어제");
  assert.strictEqual(posts[0].recent, true);           // 7일 이내
  assert.strictEqual(posts[0].link, "https://cafe.naver.com/koreanmania/12345");
  assert.strictEqual(posts[1].cafe, "근종힐링카페");
  assert.strictEqual(posts[1].recent, false);          // 오래된 날짜
  // isRecent 경계
  assert.strictEqual(isRecent("3일 전"), true);
  assert.strictEqual(isRecent("7일 전"), true);
  assert.strictEqual(isRecent("8일 전"), false);
  assert.strictEqual(isRecent("2주 전"), false);
  assert.strictEqual(isRecent("방금 전"), true);
  assert.strictEqual(isRecent(""), false);
});

test("cafe-alert: 모니터/키워드/가져오기/권한", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cafealert-"));
  const port = 5100 + Math.floor(Math.random() * 300);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", CAFE_COMMENT_AUTO: "off", CAFE_ALERT_AUTO: "off", APP_PASSWORD: "adminpass123" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  const client = () => { let cookie = ""; return { call: async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; const data = await r.json().catch(() => null); return { status: r.status, data }; } }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const anon = client(), admin = client();
    assert.strictEqual((await anon.call("GET", "/api/cafe-alert/monitors")).status, 401); // 비로그인 차단
    assert.strictEqual((await admin.call("POST", "/api/login", { username: "admin", password: "adminpass123" })).status, 200);

    assert.strictEqual((await admin.call("POST", "/api/cafe-alert/monitors", { name: "" })).status, 400); // 이름 필수
    const c = await admin.call("POST", "/api/cafe-alert/monitors", { name: "뷰티플한방", scheduleTime: "12:30" });
    assert.strictEqual(c.status, 201);
    const id = c.data.monitor.id;
    assert.strictEqual(c.data.monitor.scheduleTime, "12:30");
    assert.strictEqual(c.data.monitor.paused, false);

    // 키워드 추가 + 일괄 + 삭제
    await admin.call("POST", `/api/cafe-alert/monitors/${id}/keywords`, { keyword: "수원한방병원 추천" });
    const bulk = await admin.call("POST", `/api/cafe-alert/monitors/${id}/keywords/bulk`, { keywords: "A클리닉, B한의원\nC병원" });
    assert.deepStrictEqual(bulk.data.keywords, ["수원한방병원 추천", "A클리닉", "B한의원", "C병원"]);
    const del = await admin.call("DELETE", `/api/cafe-alert/monitors/${id}/keywords/${encodeURIComponent("B한의원")}`);
    assert.ok(!del.data.keywords.includes("B한의원"));

    // 일시중지 토글 + 설정 변경
    assert.strictEqual((await admin.call("PATCH", `/api/cafe-alert/monitors/${id}`, { paused: true })).data.monitor.paused, true);
    assert.strictEqual((await admin.call("PATCH", `/api/cafe-alert/monitors/${id}`, { scheduleDay: "mon", scheduleTime: "14:30" })).data.monitor.scheduleLabel, "매주 월요일 14:30");
    // 실행 시각 중복 방지: 순위 체크(기본 09:00)·카페 댓글(11:00) 등 다른 프로그램이 쓰는 시각은 거부
    assert.strictEqual((await admin.call("PATCH", `/api/cafe-alert/monitors/${id}`, { scheduleTime: "09:00" })).status, 409);
    assert.strictEqual((await admin.call("PATCH", `/api/cafe-alert/monitors/${id}`, { scheduleTime: "11:00" })).status, 409);
    const occ = (await admin.call("GET", `/api/cafe-alert/occupied?exclude=${id}`)).data.occupied.map((o) => o.time);
    assert.ok(occ.includes("09:00") && occ.includes("11:00")); // 다른 프로그램 시각이 사용 중 목록에 포함

    // 목록
    const list = (await admin.call("GET", "/api/cafe-alert/monitors")).data.monitors;
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].keywordCount, 3);

    // 노출 글 "확인됨" 표시(링크 단위)
    await admin.call("POST", `/api/cafe-alert/monitors/${id}/read`, { link: "https://cafe.naver.com/x/1" });
    assert.strictEqual((await admin.call("GET", `/api/cafe-alert/monitors/${id}/history`)).data.read["https://cafe.naver.com/x/1"], true);
    await admin.call("POST", `/api/cafe-alert/monitors/${id}/read`, { link: "https://cafe.naver.com/x/1", read: false });
    assert.ok(!(await admin.call("GET", `/api/cafe-alert/monitors/${id}/history`)).data.read["https://cafe.naver.com/x/1"]);

    // 가져오기: Python 내보내기(snake_case) 형식 — 배열 그대로
    const imp = await admin.call("POST", "/api/cafe-alert/import", [
      { id: "py1", name: "SNB한의원", slack_webhook_url: "https://hooks.slack.com/services/x", keywords: ["k1", "k2"], schedule_time: "13:30", schedule_day: "daily" },
    ]);
    assert.strictEqual(imp.data.added, 1);
    assert.strictEqual(imp.data.total, 2);
    const snb = (await admin.call("GET", "/api/cafe-alert/monitors")).data.monitors.find((m) => m.id === "py1");
    assert.strictEqual(snb.name, "SNB한의원");
    assert.strictEqual(snb.scheduleLabel, "매일 13:30");
    assert.strictEqual(snb.keywordCount, 2);
    assert.strictEqual(snb.hasOwnWebhook, true);
    const detail = (await admin.call("GET", "/api/cafe-alert/monitors/py1")).data; // 상세는 웹훅 값을 돌려줘야 함(칸 채우기용)
    assert.strictEqual(detail.slackWebhookUrl, "https://hooks.slack.com/services/x");
    assert.strictEqual(detail.keywords.length, 2);
    // 같은 id 재가져오기는 건너뜀
    assert.strictEqual((await admin.call("POST", "/api/cafe-alert/import", { monitors: [{ id: "py1", name: "중복" }] })).data.added, 0);
    assert.strictEqual((await admin.call("POST", "/api/cafe-alert/import", { nope: 1 })).status, 400);

    // "확인됨" 이전: 원본 Python /api/read-marks 의 {urls:[...]} 형식을 그대로 받는다
    const rimp = await admin.call("POST", "/api/cafe-alert/import", { urls: ["https://cafe.naver.com/y/7", "https://cafe.naver.com/y/8"] });
    assert.strictEqual(rimp.data.reads, 2);
    assert.strictEqual((await admin.call("GET", `/api/cafe-alert/monitors/${id}/history`)).data.read["https://cafe.naver.com/y/7"], true);
    // URL 전역 기준: 다른 모니터(py1)에서도 같은 URL이 확인됨으로 보여야 한다
    assert.strictEqual((await admin.call("GET", "/api/cafe-alert/monitors/py1/history")).data.read["https://cafe.naver.com/y/7"], true);
    // 이미 있는 URL 재가져오기는 0건(중복 방지)
    assert.strictEqual((await admin.call("POST", "/api/cafe-alert/import", { urls: ["https://cafe.naver.com/y/7"] })).data.reads, 0);
    // read_marks 맵({url:{...}}) 형식도 수용
    assert.strictEqual((await admin.call("POST", "/api/cafe-alert/import", { read_marks: { "https://cafe.naver.com/y/9": { title: "t" } } })).data.reads, 1);

    // 백업 다운로드
    const bk = await fetch(base + "/api/cafe-alert/backup", { headers: { cookie: "" } });
    // (쿠키 없이는 401이어야 함)
    assert.strictEqual(bk.status, 401);

    // 삭제
    assert.strictEqual((await admin.call("DELETE", `/api/cafe-alert/monitors/${id}`)).status, 200);
    assert.strictEqual((await admin.call("GET", "/api/cafe-alert/monitors")).data.monitors.length, 1);
    assert.strictEqual((await admin.call("GET", `/api/cafe-alert/monitors/${id}/keywords`)).status, 404);

    // 중지된 모니터 시각은 사용 중에서 제외 + 재개 시 겹치면 자동 재배정
    const A = (await admin.call("POST", "/api/cafe-alert/monitors", { name: "A", scheduleTime: "08:00" })).data.monitor;
    await admin.call("PATCH", `/api/cafe-alert/monitors/${A.id}`, { paused: true }); // A 중지 → 08:00 비워짐
    assert.ok(!(await admin.call("GET", "/api/cafe-alert/occupied")).data.occupied.map((o) => o.time).includes("08:00"));
    const B = (await admin.call("POST", "/api/cafe-alert/monitors", { name: "B", scheduleTime: "08:00" })).data.monitor; // A가 중지라 08:00 사용 가능
    assert.strictEqual(B.scheduleTime, "08:00");
    const resumed = (await admin.call("PATCH", `/api/cafe-alert/monitors/${A.id}`, { paused: false })).data.monitor; // A 재개 → 08:00 겹침 → 재배정
    assert.strictEqual(resumed.paused, false);
    assert.notStrictEqual(resumed.scheduleTime, "08:00");
  } finally { child.kill(); }
});
