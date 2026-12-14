// Threads 연동 통합 테스트: 가짜 Threads(Graph) 서버로 OAuth 연결 → 게시글 등록 → 조회수 기록 → 회원 권한을 확인한다.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function startMock() {
  let views = 100;
  const calls = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push(`${req.method} ${u.pathname}`);
      const json = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (u.searchParams.get("access_token") === "BAD") return json({ error: { message: "expired", code: 190 } }, 400);
      if (u.pathname === "/oauth/access_token" && req.method === "POST") {
        const p = new URLSearchParams(body);
        return p.get("code") === "GOODCODE" && p.get("client_secret") === "sec" ? json({ access_token: "SHORT", user_id: "42" }) : json({ error: { message: "bad code" } }, 400);
      }
      if (u.pathname === "/access_token") return u.searchParams.get("access_token") === "SHORT" ? json({ access_token: "LONGTOKEN", expires_in: 5184000 }) : json({ error: { message: "bad" } }, 400);
      if (u.pathname === "/refresh_access_token") return u.searchParams.get("grant_type") === "th_refresh_token" ? json({ access_token: "REFRESHED", expires_in: 5184000 }) : json({ error: { message: "bad" } }, 400);
      if (u.pathname === "/v1.0/me") return json({ id: "42", username: "lifeplanet_official" });
      if (u.pathname === "/v1.0/me/threads") {
        return u.searchParams.get("after") ? json({ data: [{ id: "M2", permalink: "https://www.threads.com/@lifeplanet_official/post/TargetPost1", text: "교보라이프플래닛 게시글", timestamp: "2026-10-20T01:00:00+0000" }] })
          : json({ data: [{ id: "M1", permalink: "https://www.threads.com/@lifeplanet_official/post/Other", text: "다른 글" }], paging: { next: `http://127.0.0.1:${srv.address().port}/v1.0/me/threads?after=X&access_token=LONGTOKEN` } });
      }
      const ins = /^\/v1\.0\/(M\d+)\/insights$/.exec(u.pathname);
      if (ins) { views += 25; return json({ data: [{ name: "views", values: [{ value: views }] }, { name: "likes", values: [{ value: 7 }] }, { name: "replies", values: [{ value: 2 }] }, { name: "reposts", values: [{ value: 1 }] }, { name: "quotes", values: [{ value: 0 }] }] }); }
      json({ error: { message: "not found" } }, 404);
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ srv, base: `http://127.0.0.1:${srv.address().port}`, calls })));
}

test("Threads: 연결 → 게시글 등록 → 조회수 기록 → 회원 권한", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test-"));
  const port = 3800 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_APP_ID: "appid", THREADS_APP_SECRET: "sec", THREADS_GRAPH_BASE: mock.base, THREADS_AUTH_BASE: "https://auth.example", THREADS_REDIRECT_URI: "https://site.example/api/threads/callback" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  const client = () => { let cookie = ""; return { cookie: () => cookie, call: async (m, p, b) => { const r = await fetch(base + p, { method: m, redirect: "manual", headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data, location: r.headers.get("location") }; } }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const admin = client();
    await admin.call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await admin.call("POST", "/api/projects", { name: "교보라이프플래닛" })).data.id;
    const pid2 = (await admin.call("POST", "/api/projects", { name: "다른 프로젝트" })).data.id;

    // 연결 시작: 앱 ID/권한/콜백 주소/state 가 들어간 Meta 로그인 주소로 이동
    const c = await admin.call("GET", `/api/threads/connect?projectId=${pid}`);
    assert.strictEqual(c.status, 302);
    const loc = new URL(c.location);
    assert.strictEqual(loc.origin + loc.pathname, "https://auth.example/oauth/authorize");
    assert.strictEqual(loc.searchParams.get("client_id"), "appid");
    assert.strictEqual(loc.searchParams.get("redirect_uri"), "https://site.example/api/threads/callback");
    assert.match(loc.searchParams.get("scope"), /threads_manage_insights/);
    const state = loc.searchParams.get("state");

    // 잘못된 state 는 거절, 올바른 코드는 계정 저장
    assert.match((await admin.call("GET", "/api/threads/callback?code=GOODCODE&state=forged.sig")).location, /error=/);
    const cb = await admin.call("GET", `/api/threads/callback?code=GOODCODE%23_&state=${encodeURIComponent(state)}`);
    assert.match(cb.location, /connected=lifeplanet_official/);
    const list0 = (await admin.call("GET", `/api/threads?projectId=${pid}`)).data;
    assert.strictEqual(list0.accounts[0].username, "lifeplanet_official");
    assert.ok(!JSON.stringify(list0).includes("LONGTOKEN"), "토큰은 응답에 나가면 안 됨");

    // 게시글 등록(두 번째 페이지에서 찾음) → 첫 조회수 기록
    assert.strictEqual((await admin.call("POST", "/api/threads/posts", { projectId: pid, url: "https://example.com/x" })).status, 400);
    const add = await admin.call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@lifeplanet_official/post/TargetPost1?x=1" });
    assert.strictEqual(add.status, 201);
    assert.strictEqual((await admin.call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@lifeplanet_official/post/TargetPost1" })).status, 409);
    const p = (await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    const day = Object.keys(p.history)[0];
    assert.strictEqual(p.history[day].views, 125);
    assert.strictEqual(p.history[day].likes, 7);

    // 다시 조회하면 같은 날 기록이 갱신됨
    assert.strictEqual((await admin.call("POST", "/api/threads/run", { postId: p.id })).data.ok, 1);
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].history[day].views, 150);

    // 즐겨찾기 토글 → 응답에 favorite 반영
    assert.strictEqual((await admin.call("POST", `/api/threads/posts/${p.id}/favorite`, { favorite: true })).data.favorite, true);
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].favorite, true);
    assert.strictEqual((await admin.call("POST", `/api/threads/posts/${p.id}/favorite`, { favorite: false })).data.favorite, false);

    // 엑셀(CSV) 다운로드: 글 주소(URL) 포함 + BOM
    const csvRes = await fetch(base + `/api/threads/export.csv?projectId=${pid}`, { headers: { cookie: admin.cookie() } });
    assert.strictEqual(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type"), /csv/);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.deepStrictEqual([...csvBuf.subarray(0, 3)], [0xEF, 0xBB, 0xBF], "엑셀 한글용 BOM");
    const csvText = csvBuf.toString("utf-8");
    assert.match(csvText, /글 주소\(URL\)/);
    assert.match(csvText, /post\/TargetPost1/); // 작업한 URL 이 들어 있다

    // 백업 JSON + 복원(기존에 없는 id 만 추가)
    const bk = await admin.call("GET", "/api/threads/backup.json");
    assert.strictEqual(bk.status, 200);
    assert.ok(Array.isArray(bk.data.data.posts) && bk.data.data.posts.length >= 1);
    const imp = await admin.call("POST", "/api/threads/import", { data: { posts: [{ id: "imported-1", projectId: pid2, url: "https://www.threads.com/@x/post/IMPORTED", source: "public", history: {} }, { id: p.id, url: "dup" }] } });
    assert.strictEqual(imp.data.addedPosts, 1); // 새 1개만, 중복 id 는 건너뜀
    assert.ok((await admin.call("GET", `/api/threads?projectId=${pid2}`)).data.posts.some((x) => x.id === "imported-1"));
    assert.strictEqual((await admin.call("POST", "/api/threads/import", { foo: 1 })).status, 400); // posts 배열 없으면 거부

    // 회원: 자기 프로젝트의 Threads 데이터만 읽기, 쓰기/연결은 불가
    await admin.call("POST", "/api/users", { username: "kyobo", password: "kyobopass1", projectIds: [pid] });
    const v = client();
    await v.call("POST", "/api/login", { username: "kyobo", password: "kyobopass1" });
    assert.strictEqual((await v.call("GET", `/api/threads?projectId=${pid}`)).data.posts.length, 1);
    assert.strictEqual((await v.call("GET", `/api/threads?projectId=${pid2}`)).status, 403);
    for (const [m, u, b] of [["POST", "/api/threads/run", { projectId: pid }], ["POST", "/api/threads/stop"], ["POST", "/api/threads/posts", { projectId: pid, url: "x" }], ["DELETE", `/api/threads/posts/${p.id}`], ["POST", `/api/threads/posts/${p.id}/favorite`, { favorite: true }], ["GET", `/api/threads/connect?projectId=${pid}`], ["GET", "/api/threads/config"], ["DELETE", "/api/threads/accounts/x"], ["GET", "/api/threads/backup.json"], ["POST", "/api/threads/import", { posts: [] }], ["GET", "/api/threads/export.csv"]]) assert.strictEqual((await v.call(m, u, b)).status, 403, `${m} ${u}`);
    assert.strictEqual((await admin.call("POST", "/api/threads/stop")).data.idle, true); // 진행 중 아닐 땐 idle
    assert.strictEqual((await v.call("GET", "/threads.html")).status, 200);
    assert.strictEqual((await v.call("GET", "/home.html")).status, 200);
    // 일반 회원은 글 등록 불가
    assert.strictEqual((await v.call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@x/post/Zz" })).status, 403);

    // 대행사(등록 권한) 계정: 등록 가능 + 본인 글만 조회 + 운영 불가
    await admin.call("POST", "/api/users", { username: "agency", password: "agencypass1", projectIds: [pid], canSubmit: true });
    const ag = client();
    await ag.call("POST", "/api/login", { username: "agency", password: "agencypass1" });
    // 대행사: 프로젝트 생성은 불가(관리자가 지정) + 배정받은 프로젝트만 보임
    assert.strictEqual((await ag.call("POST", "/api/projects", { name: "x" })).status, 403);
    const agProjects = (await ag.call("GET", "/api/projects")).data;
    assert.ok(agProjects.some((p) => p.id === pid), "배정받은 프로젝트는 보여야 함");
    assert.ok(!agProjects.some((p) => p.id === pid2), "내 것이 아닌 프로젝트는 안 보여야 함");
    // 자기 프로젝트에 등록 허용 (연결된 계정의 다른 글 'Other' 등록)
    assert.strictEqual((await ag.call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@lifeplanet_official/post/Other" })).status, 201);
    // 다른 프로젝트에는 등록 불가
    assert.strictEqual((await ag.call("POST", "/api/threads/posts", { projectId: pid2, url: "https://www.threads.com/@x/post/Q" })).status, 403);
    // 대행사는 본인이 등록한 글만 보이고(관리자 등록 글 제외), 계정 정보는 숨김
    const agList = (await ag.call("GET", `/api/threads?projectId=${pid}`)).data;
    assert.strictEqual(agList.posts.length, 1);
    assert.match(agList.posts[0].url, /Other/);
    assert.strictEqual(agList.accounts.length, 0);
    // 관리자는 전체(2건) 조회
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts.length, 2);
    // 운영/삭제/즐겨찾기/계정은 불가
    for (const [m, u, b] of [["POST", "/api/threads/run", { projectId: pid }], ["DELETE", `/api/threads/posts/${p.id}`], ["POST", `/api/threads/posts/${p.id}/favorite`, { favorite: true }], ["GET", "/api/threads/config"], ["PATCH", `/api/threads/posts/${p.id}`, { projectId: pid2 }], ["POST", `/api/threads/posts/${p.id}/copy`, { projectId: pid2 }]]) assert.strictEqual((await ag.call(m, u, b)).status, 403, `agency ${m} ${u}`);

    // 관리자: 대행사 글을 다른 프로젝트로 복사 → 원본은 그대로 두고 대상에 사본 추가
    const agPostId = agList.posts[0].id;
    const cp = await admin.call("POST", `/api/threads/posts/${agPostId}/copy`, { projectId: pid2 });
    assert.strictEqual(cp.status, 201);
    assert.notStrictEqual(cp.data.id, agPostId); // 새 id
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts.length, 2); // 원본 유지
    assert.ok((await admin.call("GET", `/api/threads?projectId=${pid2}`)).data.posts.some((x) => x.id === cp.data.id));
    assert.strictEqual((await ag.call("GET", `/api/threads?projectId=${pid}`)).data.posts.length, 1); // 대행사는 원본 그대로 봄
    assert.strictEqual((await admin.call("POST", `/api/threads/posts/${agPostId}/copy`, { projectId: pid2 })).status, 409); // 중복 복사 불가
    // 복사하면 원본에 "복사됨" 표시가 저장되고(두 계정 공통), 수동 해제도 된다
    assert.strictEqual(cp.data.copied, true);
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts.find((x) => x.id === agPostId).copied, true);
    assert.strictEqual((await ag.call("GET", `/api/threads?projectId=${pid}`)).data.posts.find((x) => x.id === agPostId).copied, true); // 대행사도 동일하게 봄
    assert.strictEqual((await admin.call("POST", `/api/threads/posts/${agPostId}/copied`, { copied: false })).data.copied, false);
    assert.strictEqual((await admin.call("GET", `/api/threads?projectId=${pid}`)).data.posts.find((x) => x.id === agPostId).copied, false);

    // 관리자: 링크 수정(url) → url·shortcode 갱신
    assert.strictEqual((await admin.call("PATCH", `/api/threads/posts/${agPostId}`, { url: "https://example.com/x" })).status, 400); // 잘못된 주소
    const ed = await admin.call("PATCH", `/api/threads/posts/${agPostId}`, { url: "https://www.threads.com/@lifeplanet_official/post/EditedCode?z=1" });
    assert.strictEqual(ed.status, 200);
    assert.match(ed.data.url, /\/post\/EditedCode$/);
  } finally { child.kill(); mock.srv.close(); }
});

test("Threads: 환경 변수가 없으면 연결/등록이 막히고 안내만 보인다", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test2-"));
  const port = 4300 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_APP_ID: "", THREADS_APP_SECRET: "" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "admin", password: "adminpass123" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const get = (p) => fetch(base + p, { headers: { cookie }, redirect: "manual" });
    assert.strictEqual((await (await get("/api/threads?projectId=x")).json()).configured, false);
    assert.strictEqual((await get("/api/threads/connect?projectId=x")).status, 400);
  } finally { child.kill(); }
});

test("Threads: OAuth 설정 없이 액세스 토큰만으로 연결 → 등록 → 조회수 기록", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test3-"));
  const port = 4800 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_APP_ID: "", THREADS_APP_SECRET: "", THREADS_GRAPH_BASE: mock.base }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let cookie = "";
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, redirect: "manual", headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    await call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await call("POST", "/api/projects", { name: "교보라이프플래닛" })).data.id;
    assert.strictEqual((await call("POST", "/api/threads/accounts/token", { projectId: pid, token: "short" })).status, 400);
    assert.strictEqual((await call("POST", "/api/threads/accounts/token", { projectId: pid, token: "BAD" })).status, 400);
    const ok = await call("POST", "/api/threads/accounts/token", { projectId: pid, token: "LONGTOKEN-abcdefghijklmnop" });
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(ok.data.username, "lifeplanet_official");
    const list = (await call("GET", `/api/threads?projectId=${pid}`)).data;
    assert.strictEqual(list.accounts.length, 1);
    assert.ok(!JSON.stringify(list).includes("LONGTOKEN"), "토큰은 응답에 나가면 안 됨");
    // OAuth 앱 설정이 없어도 게시글 등록/조회가 된다
    const add = await call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@lifeplanet_official/post/TargetPost1" });
    assert.strictEqual(add.status, 201);
    const p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.strictEqual(Object.values(p.history)[0].views, 125);
    assert.strictEqual((await call("POST", "/api/threads/run", { postId: p.id })).data.ok, 1);
    // 연결 계정 글은 기본적으로 확장(T) 스캔 대상이 아니지만, 지정하면 포함된다(토큰 만료 대비)
    assert.strictEqual(p.extScan, false);
    const extKey = (await call("GET", "/api/threads/ext-key")).data.key;
    assert.strictEqual((await call("POST", "/api/threads/ext-scope", { projectId: pid, postIds: [p.id] })).data.on, 1);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].extScan, true);
    const tk = await (await fetch(base + "/api/threads/ext/tasks", { headers: { "X-Ext-Key": extKey } })).json();
    assert.ok(tk.posts.some((x) => x.id === p.id), "연결 계정 글이 확장 조회 대상에 포함돼야 함");
    // 지정한 글이 확장으로 보고되면(조회 완료) 자동으로 "확장대상 전체"(기본값)로 되돌아간다
    const rep = await (await fetch(base + "/api/threads/ext/report", { method: "POST", headers: { "Content-Type": "application/json", "X-Ext-Key": extKey }, body: JSON.stringify({ postId: p.id, views: 222 }) })).json();
    assert.strictEqual(rep.autoReset, true);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].extScan, false); // 자동 리셋됨
    await call("POST", "/api/threads/ext-scope", { projectId: pid, reset: true }); // 기본값 복원
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].extScan, false);
    // 서버 "전체조회"로 지정 글을 읽어도(조회 완료) 자동으로 기본값으로 되돌아간다
    assert.strictEqual((await call("POST", "/api/threads/ext-scope", { projectId: pid, postIds: [p.id] })).data.on, 1);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].extScan, true);
    await call("POST", "/api/threads/run", { postId: p.id });
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].extScan, false); // 서버 조회로 자동 리셋
    // 토큰 갱신: 새 토큰과 실제 만료일(expires_in)로 바뀐다
    const accId = list.accounts[0].id;
    const rf = await call("POST", `/api/threads/accounts/${accId}/refresh`);
    assert.strictEqual(rf.status, 200);
    assert.ok(Date.parse(rf.data.expiresAt) > Date.now() + 59 * 86400e3);
    assert.ok((await call("GET", `/api/threads?projectId=${pid}`)).data.accounts[0].lastRefreshAt);
    // 같은 계정을 다시 붙여넣어도 중복 계정이 생기지 않는다
    await call("POST", "/api/threads/accounts/token", { projectId: pid, token: "LONGTOKEN-abcdefghijklmnop" });
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.accounts.length, 1);
  } finally { child.kill(); mock.srv.close(); }
});

test("Threads: 매일 자동 기록이 서버 스케줄로 실행되고 하루에 한 번만 돈다", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test4-"));
  const port = 5300 + Math.floor(Math.random() * 400);
  // 자동 실행 켬(RANK_AUTO 미설정), 시각 제한 0시, 확인 주기 200ms
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "", RANK_AUTO_HOUR: "0", THREADS_AUTO_INTERVAL_MS: "200", APP_PASSWORD: "adminpass123", THREADS_APP_ID: "", THREADS_APP_SECRET: "", THREADS_GRAPH_BASE: mock.base }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let cookie = "";
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data }; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await sleep(100); } }
    await call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await call("POST", "/api/projects", { name: "p" })).data.id;
    await call("POST", "/api/threads/accounts/token", { projectId: pid, token: "LONGTOKEN-abcdefghijklmnop" });
    // 게시글이 아직 없으면 자동 실행이 오늘 분을 소모하지 않는다 → 등록 후에 실행된다
    await sleep(600);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.lastAutoDate, null);
    await call("POST", "/api/threads/posts", { projectId: pid, url: "https://www.threads.com/@lifeplanet_official/post/TargetPost1" });
    const day = () => Object.keys((x) => x)[0];
    const first = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    const v1 = Object.values(first.history)[0].views; // 등록 시 첫 기록
    let after = null;
    for (let i = 0; i < 30 && !after; i++) { await sleep(200); const d = (await call("GET", `/api/threads?projectId=${pid}`)).data; if (d.lastAutoDate) after = d; }
    assert.ok(after, "자동 기록이 실행되어 lastAutoDate 가 생겨야 함");
    assert.ok(Object.values(after.posts[0].history)[0].views > v1, "자동 기록으로 조회수가 갱신되어야 함");
    const viewsAfter = Object.values(after.posts[0].history)[0].views;
    await sleep(900); // 오늘 분은 이미 했으므로 더 돌지 않는다
    assert.strictEqual(Object.values((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].history)[0].views, viewsAfter);
  } finally { child.kill(); mock.srv.close(); }
});


test("Threads: 공개 링크 등록 → 페이지의 조회수 자동 기록 → 못 읽으면 직접 입력", async () => {
  let views = 57, mode = "ok";
  const web = http.createServer((req, res) => {
    if (req.url.startsWith("/share/")) { res.writeHead(302, { location: "/@duck_kkyu/post/BAleszFlmW" }); return res.end(); }
    if (mode === "blocked") { res.writeHead(403); return res.end("no"); }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(mode === "nonum" ? "<html>로그인</html>" : `<html><head><meta property="og:description" content="협찬 후기 &quot;좋아요&quot;"></head><body><h1>스레드</h1><span>조회 ${views.toLocaleString()}회</span></body></html>`);
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test5-"));
  const port = 5800 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_WEB_ALLOW: "127.0.0.1", THREADS_BROWSER: "off" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let cookie = "";
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data }; };
  const url = `http://127.0.0.1:${web.address().port}/@duck_kkyu/post/BAleszFlmW`;
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    await call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await call("POST", "/api/projects", { name: "p" })).data.id;
    assert.strictEqual((await call("POST", "/api/threads/posts", { projectId: pid, url: "https://example.com/@a/post/XYZ" })).status, 400); // 허용 호스트 아님
    const add = await call("POST", "/api/threads/posts", { projectId: pid, url: `http://127.0.0.1:${web.address().port}/share/AbC123/` }); // 공유 링크
    assert.strictEqual(add.status, 201);
    assert.strictEqual(add.data.source, "public");
    assert.strictEqual((await call("POST", "/api/threads/posts", { projectId: pid, url })).status, 409); // 같은 글
    let p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.strictEqual(Object.values(p.history)[0].views, 57);
    assert.ok(p.text.includes("협찬 후기"));
    views = 1234; await call("POST", "/api/threads/run", { projectId: pid });
    p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.strictEqual(Object.values(p.history)[0].views, 1234); // 같은 날은 덮어쓴다
    mode = "nonum"; await call("POST", "/api/threads/run", { postId: p.id });
    p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.match(p.lastError, /조회수를 찾지 못했습니다/);
    assert.strictEqual(Object.values(p.history)[0].views, 1234); // 실패해도 기존 기록 유지
    mode = "blocked"; await call("POST", "/api/threads/run", { postId: p.id });
    assert.match((await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0].lastError, /HTTP 403/);
    assert.strictEqual((await call("POST", `/api/threads/posts/${p.id}/manual`, { views: -1 })).status, 400);
    assert.strictEqual((await call("POST", `/api/threads/posts/${p.id}/manual`, { views: 2000 })).status, 200);
    p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.strictEqual(Object.values(p.history)[0].views, 2000);
    assert.strictEqual(p.lastError, null);
  } finally { child.kill(); web.close(); }
});

test("parseViews: 여러 표기에서 조회수를 읽는다", () => {
  const { parseViews } = require("../threads");
  assert.strictEqual(parseViews("<span>스레드</span><span>조회 57회</span>"), 57);
  assert.strictEqual(parseViews("조회 1,234회"), 1234);
  assert.strictEqual(parseViews("조회 1.2천회"), 1200);
  assert.strictEqual(parseViews("조회 3.4만회"), 34000);
  assert.strictEqual(parseViews("12.5K views"), 12500);
  assert.strictEqual(parseViews('{"view_count":881}'), 881);
  assert.strictEqual(parseViews("<html>로그인</html>"), null);
});

test("Threads: 자바스크립트로 조회수를 채우는 페이지는 가상 브라우저로 읽는다", async (t) => {
  const exe = process.env.CHROMIUM_PATH || ["/usr/bin/chromium", "/opt/pw-browsers/chromium-1194/chrome-linux/chrome"].find((f) => fs.existsSync(f));
  if (!exe) return t.skip("Chromium 이 없는 환경");
  const web = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<html><body><div id="r">로딩…</div><script>setTimeout(()=>{document.getElementById("r").innerHTML=new TextDecoder().decode(Uint8Array.from(atob("PG5hdj48YT48c3ZnIHN0eWxlPSJ3aWR0aDoyMHB4O2hlaWdodDoyMHB4IiBhcmlhLWxhYmVsPSLsoovslYTsmpQiPjwvc3ZnPiDsoovslYTsmpQ8L2E+PC9uYXY+PGgxPuyKpOugiOuTnDwvaDE+PHNwYW4+7KGw7ZqMIDc37ZqMPC9zcGFuPjxwPuuzuOusuCDquIDsnoXri4jri6Qg67O466y4IOq4gOyeheuLiOuLpDwvcD48ZGl2IHN0eWxlPSJkaXNwbGF5OmZsZXg7Z2FwOjhweCI+PGRpdiByb2xlPSJidXR0b24iPjxzdmcgc3R5bGU9IndpZHRoOjIwcHg7aGVpZ2h0OjIwcHgiIGFyaWEtbGFiZWw9Iuyii+yVhOyalCDst6jshowiPjwvc3ZnPjxzcGFuPjI8L3NwYW4+PC9kaXY+PGRpdiByb2xlPSJidXR0b24iPjxzdmcgc3R5bGU9IndpZHRoOjIwcHg7aGVpZ2h0OjIwcHgiIGFyaWEtbGFiZWw9IuuLteq4gCI+PC9zdmc+PHNwYW4+MSwyMzQ8L3NwYW4+PC9kaXY+PGRpdiByb2xlPSJidXR0b24iPjxzdmcgc3R5bGU9IndpZHRoOjIwcHg7aGVpZ2h0OjIwcHgiIGFyaWEtbGFiZWw9IuumrO2PrOyKpO2KuCI+PC9zdmc+PC9kaXY+PGRpdiByb2xlPSJidXR0b24iPjxzdmcgc3R5bGU9IndpZHRoOjIwcHg7aGVpZ2h0OjIwcHgiIGFyaWEtbGFiZWw9IuqzteycoCI+PC9zdmc+PHNwYW4+Mzwvc3Bhbj48L2Rpdj48L2Rpdj4="),(c)=>c.charCodeAt(0)))},400)</script></body></html>');
  });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test6-"));
  const port = 6300 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_WEB_ALLOW: "127.0.0.1", CHROMIUM_PATH: exe }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let cookie = "";
  const call = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    await call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await call("POST", "/api/projects", { name: "p" })).data.id;
    const add = await call("POST", "/api/threads/posts", { projectId: pid, url: `http://127.0.0.1:${web.address().port}/@a/post/JsPage1` });
    assert.strictEqual(add.status, 201);
    const p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.strictEqual(p.lastError, null);
    const h = Object.values(p.history)[0];
    assert.strictEqual(h.views, 77);
    assert.deepStrictEqual([h.likes, h.replies, h.reposts, h.shares], [2, 1234, 0, 3]); // 숫자가 안 보이는 리포스트는 0
  } finally { child.kill(); web.close(); }
});

test("bodyOf: 아이디·시간·조회수 줄을 건너뛰고 본문을 고른다", () => {
  const { bodyOf } = require("../threads");
  assert.strictEqual(bodyOf("스레드\n조회 289회\nkangaroo.22260327\n3시간\n오랜만에 괜찮은 앱테크 발견!\n추천"), "오랜만에 괜찮은 앱테크 발견!");
  assert.strictEqual(bodyOf("kangaroo.22260327\n조회 5회"), "");
});

test("isJunkText: 로그인/가입 안내 제목은 본문으로 쓰지 않는다", () => {
  const { isJunkText } = require("../threads");
  assert.strictEqual(isJunkText("Threads에 로그인 또는 가입하기"), true);
  assert.strictEqual(isJunkText("Log in or sign up to Threads"), true);
  assert.strictEqual(isJunkText("Threads"), true);
  assert.strictEqual(isJunkText("스레드"), true);
  assert.strictEqual(isJunkText("오랜만에 괜찮은 앱테크 발견!"), false); // 실제 본문은 유지
  assert.strictEqual(isJunkText(""), false);
});

test("Threads: 확장 프로그램 키로 대상 조회·숫자 보고, 키 없으면 거부, 서버 조회가 확장 숫자를 지우지 않는다", async () => {
  const web = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<html><body>조회 50회</body></html>"); });
  await new Promise((r) => web.listen(0, "127.0.0.1", r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test7-"));
  const port = 6800 + Math.floor(Math.random() * 400);
  const child = spawn("node", [path.join(__dirname, "..", "server.js")], { env: { ...process.env, PORT: String(port), DATA_DIR: dir, RANK_AUTO: "off", APP_PASSWORD: "adminpass123", THREADS_WEB_ALLOW: "127.0.0.1", THREADS_BROWSER: "off" }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  let cookie = "";
  const call = async (m, p, b, h = {}) => { const r = await fetch(base + p, { method: m, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}), ...h }, body: b ? JSON.stringify(b) : undefined }); const sc = r.headers.get("set-cookie"); if (sc && p === "/api/login") cookie = sc.split(";")[0]; let data = null; try { data = await r.json(); } catch { /* */ } return { status: r.status, data, res: r }; };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(base + "/healthz"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    // 로그인 전: 키 없는 확장 요청은 401, 관리자 화면 API 는 로그인 필요
    assert.strictEqual((await call("GET", "/api/threads/ext/tasks")).status, 401);
    assert.strictEqual((await call("GET", "/api/threads/ext-key")).status, 401);
    await call("POST", "/api/login", { username: "admin", password: "adminpass123" });
    const pid = (await call("POST", "/api/projects", { name: "p" })).data.id;
    const key = (await call("GET", "/api/threads/ext-key")).data.key;
    assert.ok(key && key.length >= 32);
    const add = await call("POST", "/api/threads/posts", { projectId: pid, url: `http://127.0.0.1:${web.address().port}/@a/post/ExtPost1` });
    const id = add.data.id;
    // 쿠키 없이 키만으로 접근
    let saved = cookie; cookie = "";
    assert.strictEqual((await call("GET", "/api/threads/ext/tasks", null, { "X-Ext-Key": "wrong" })).status, 401);
    cookie = saved;
    const add2 = await call("POST", "/api/threads/posts", { projectId: pid, url: `http://127.0.0.1:${web.address().port}/@a/post/ExtPost2` });
    const id2 = add2.data.id;
    saved = cookie; cookie = "";
    let tasks = await call("GET", "/api/threads/ext/tasks", null, { "X-Ext-Key": key });
    assert.strictEqual(tasks.status, 200);
    assert.deepStrictEqual(tasks.data.posts.map((p) => p.id).sort(), [id, id2].sort()); // 기본: 공개 글 모두
    // 확장 조회 대상을 id 하나로 지정 → ext/tasks 는 id 만, 다른 글은 제외(extScan=false)
    cookie = saved;
    assert.strictEqual((await call("POST", "/api/threads/ext-scope", { projectId: pid, postIds: [id] })).data.on, 1);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts.find((p) => p.id === id2).extScan, false);
    assert.strictEqual((await call("GET", `/api/threads?projectId=${pid}`)).data.posts.find((p) => p.id === id).extScan, true);
    saved = cookie; cookie = "";
    tasks = await call("GET", "/api/threads/ext/tasks", null, { "X-Ext-Key": key });
    assert.deepStrictEqual(tasks.data.posts.map((p) => p.id), [id]);
    // 전체로 되돌리면 다시 모두 대상
    cookie = saved;
    await call("POST", "/api/threads/ext-scope", { reset: true });
    await call("DELETE", "/api/threads/posts/" + id2);
    saved = cookie; cookie = "";
    tasks = await call("GET", "/api/threads/ext/tasks", null, { "X-Ext-Key": key });
    assert.deepStrictEqual(tasks.data.posts.map((p) => p.id), [id]);
    assert.strictEqual((await call("POST", "/api/threads/ext/report", { postId: id }, { "X-Ext-Key": key })).status, 400);
    assert.strictEqual((await call("POST", "/api/threads/ext/report", { postId: "nope", views: 1 }, { "X-Ext-Key": key })).status, 404);
    assert.strictEqual((await call("POST", "/api/threads/ext/report", { postId: id, views: 55, likes: 2, replies: 3, reposts: 0, text: "확장이 읽은 본문" }, { "X-Ext-Key": key })).status, 200);
    cookie = saved;
    let p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.deepStrictEqual(Object.values(p.history)[0], { views: 55, likes: 2, replies: 3, reposts: 0 });
    assert.ok(p.extAt);
    assert.strictEqual(p.text, "확장이 읽은 본문"); // 본문이 없던 글은 확장이 보낸 본문으로 채워진다
    await call("POST", "/api/threads/run", { postIds: [id] }); // 서버 조회(조회수만)가 확장이 넣은 좋아요·댓글을 지우면 안 된다
    p = (await call("GET", `/api/threads?projectId=${pid}`)).data.posts[0];
    assert.deepStrictEqual(Object.values(p.history)[0], { views: 50, likes: 2, replies: 3, reposts: 0 });
    // 키 재발급 → 예전 키는 무효
    const key2 = (await call("POST", "/api/threads/ext-key")).data.key;
    assert.notStrictEqual(key2, key);
    cookie = "";
    assert.strictEqual((await call("GET", "/api/threads/ext/tasks", null, { "X-Ext-Key": key })).status, 401);
    cookie = saved;
    // 설치 파일 zip
    const z = await fetch(base + "/api/threads/extension.zip", { headers: { cookie } });
    assert.strictEqual(z.status, 200);
    const JSZip = require("jszip");
    const names = Object.keys((await JSZip.loadAsync(Buffer.from(await z.arrayBuffer()))).files);
    assert.ok(names.includes("threads-extension/manifest.json") && names.includes("threads-extension/reader.js"));
  } finally { child.kill(); web.close(); }
});
