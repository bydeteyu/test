// 프로그램 목록(앱 메뉴) — 새 프로그램을 만들면 아래 PROGRAMS 에 한 줄만 추가하면
// 모든 화면의 좌측 상단 메뉴와 홈 화면 카드에 자동으로 나타난다.
//   id: 고유 이름 · icon: 이모지 · title: 이름 · desc: 한 줄 설명 · href: 주소 · adminOnly: true 면 관리자에게만, masterOnly: true 면 마스터에게만 표시
(function () {
  const PROGRAMS = [
    { id: "rank", icon: "🏆", title: "순위 체크 (Naver 카페)", desc: "키워드 검색 → 통합·카페 순위와 콘텐츠 조회수를 매일 기록하고, 차트와 엑셀로 확인합니다.", href: "/rank.html" },
    { id: "threads", icon: "🧵", title: "순위 체크 (Threads)", desc: "연결한 Threads 계정의 게시글 조회수·좋아요·댓글을 매일 기록하고 증감 차트로 확인합니다.", href: "/threads.html" },
    { id: "cafecomment", icon: "💬", title: "카페 댓글 체크", desc: "등록한 카페 글에 지정한 작성자의 댓글이 유지되는지, 카페 검색 순위와 함께 매일 확인합니다.", href: "/cafe-comments.html", adminOnly: true },
    { id: "cafealert", icon: "🔔", title: "카페글 노출 알림", desc: "감시 키워드로 네이버 통합검색 노출을 모니터별 시각에 확인해 슬랙으로 알립니다.", href: "/cafe-alert.html", adminOnly: true },
    { id: "cafeinquiry", icon: "🙋", title: "카페 문의글 찾기", desc: "주제·니즈어로 네이버 카페에 새로 올라온 문의·추천 글을 찾아, 처음 보는 글만 슬랙으로 알립니다. (시범 운영 · 마스터 전용)", href: "/cafe-inquiry.html", masterOnly: true },
    { id: "partners", icon: "🤝", title: "업체 관리", desc: "파트너별 예치금(선금)을 충전하고 작업마다 차감해 잔액을 관리합니다. 요율(비용 조건·단가)은 자유롭게 수정합니다.", href: "/partners.html", adminOnly: true },
    { id: "research", icon: "🔍", title: "키워드 리서치 보드", desc: "클라이언트별 키워드 리서치·평가·채택, 카페 모니터링과 AI 키워드 확장을 관리합니다.", href: "/", adminOnly: true },
    { id: "experiments", icon: "🧪", title: "실험 노트", desc: "가설·진행·결과를 표에 간단히 적고 엑셀(CSV)로 내려받습니다.", href: "/experiments.html", adminOnly: true },
    { id: "finance", icon: "💰", title: "경영관리", desc: "입금·출금 내역을 기록하고 월별 합계와 잔액을 확인합니다. 마스터 계정 전용입니다.", href: "/finance.html", masterOnly: true },
    { id: "admin", icon: "👥", title: "계정 관리", desc: "회원 계정을 만들고 볼 수 있는 프로젝트를 지정합니다.", href: "/admin.html", adminOnly: true },
    // 새 프로그램은 여기에 추가: { id: "new", icon: "📈", title: "이름", desc: "설명", href: "/new.html" },
  ];

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let mePromise = null;
  const getMe = () => (mePromise ??= fetch("/api/me").then((r) => (r.status === 401 ? (location.href = "/login.html", null) : r.json())).catch(() => ({ role: "admin" })));
  const visible = (me) => PROGRAMS.filter((p) => {
    if (p.adminOnly && me && me.role === "viewer") return false;
    if (p.masterOnly && !(me && me.master)) return false; // 마스터 전용 프로그램
    // 회원은 계정에 허용된 순위체크 도구만 (tools 없으면 모두 허용)
    if (me && me.role === "viewer" && (p.id === "rank" || p.id === "threads") && Array.isArray(me.tools) && !me.tools.includes(p.id)) return false;
    return true;
  });

  const CSS = `
  #appbar{position:sticky;top:0;z-index:50;display:flex;align-items:center;gap:12px;background:#1A1C2E;color:#fff;padding:0 18px;height:52px;margin:-20px -16px 18px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  #appbar .menu-btn{display:flex;align-items:center;gap:8px;background:transparent;border:0;color:#fff;font:inherit;font-weight:700;font-size:.95rem;cursor:pointer;padding:8px 10px;border-radius:9px}
  #appbar .menu-btn:hover,#appbar .menu-btn[aria-expanded="true"]{background:rgba(255,255,255,.12)}
  #appbar .cur{color:#9aa0b8;font-size:.9rem}
  #appbar .sp{flex:1}
  #appbar .who{font-size:.8rem;color:#aab0c8;white-space:nowrap}#appbar .who a{color:#fff;margin-left:10px}
  #appmenu{position:fixed;top:52px;left:0;right:0;bottom:0;z-index:49;background:rgba(14,16,28,.55);display:none}
  #appmenu.open{display:block}
  #appmenu .panel{max-width:760px;margin:0 0 0 12px;background:#fff;color:#1A1C2E;border-radius:0 0 16px 16px;box-shadow:0 12px 32px rgba(0,0,0,.28);padding:16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
  #appmenu a.item{display:flex;flex-direction:column;gap:5px;text-decoration:none;color:inherit;background:#F1F2F6;border:2px solid transparent;border-radius:14px;padding:14px 15px}
  #appmenu a.item:hover{background:#E6F7EC}
  #appmenu a.item.cur{border-color:#03A94D;background:#E6F7EC}
  #appmenu .ico{font-size:1.6rem;line-height:1}#appmenu .t{font-weight:700;font-size:.95rem}#appmenu .d{font-size:.76rem;color:#6A6F85;line-height:1.45}
  @media (prefers-color-scheme: dark){:root:not([data-theme="light"]) #appmenu .panel{background:#1E212E;color:#ECEEF6}:root:not([data-theme="light"]) #appmenu a.item{background:#2A2E40}:root:not([data-theme="light"]) #appmenu a.item:hover,:root:not([data-theme="light"]) #appmenu a.item.cur{background:#17382A}:root:not([data-theme="light"]) #appmenu .d{color:#9AA0B8}}
  `;

  // 화면 맨 위에 앱 바를 만든다. 왼쪽 버튼을 누르면 프로그램 목록이 펼쳐진다. currentId: 지금 화면의 프로그램 id
  async function mountBar(currentId) {
    const style = document.createElement("style");
    style.textContent = CSS;
    document.head.appendChild(style);
    const cur = PROGRAMS.find((p) => p.id === currentId);
    const bar = document.createElement("div");
    bar.id = "appbar";
    bar.innerHTML = `<button class="menu-btn" id="menuBtn" type="button" aria-expanded="false" aria-controls="appmenu">☰ <span>프로그램</span></button><span class="cur">${cur ? esc(cur.icon + " " + cur.title) : ""}</span><span class="sp"></span><span class="who" id="appwho"></span>`;
    document.body.prepend(bar);
    const menu = document.createElement("div");
    menu.id = "appmenu";
    document.body.appendChild(menu);
    const btn = bar.querySelector("#menuBtn");
    const toggle = (open) => { menu.classList.toggle("open", open); btn.setAttribute("aria-expanded", String(open)); };
    btn.addEventListener("click", () => toggle(!menu.classList.contains("open")));
    menu.addEventListener("click", (e) => { if (e.target === menu) toggle(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") toggle(false); });
    const me = await getMe();
    menu.innerHTML = `<div class="panel">${visible(me).map((p) => `<a class="item${p.id === currentId ? " cur" : ""}" href="${esc(p.href)}"><span class="ico">${p.icon}</span><span class="t">${esc(p.title)}</span><span class="d">${esc(p.desc)}</span></a>`).join("")}</div>`;
    const who = bar.querySelector("#appwho");
    if (me && !me.openMode) {
      who.innerHTML = `${esc(me.name || me.username || "")} (${me.role === "viewer" ? "회원" : me.master && !me.openMode ? "마스터" : "관리자"}) <a href="#" id="appLogout">로그아웃</a>`;
      who.querySelector("#appLogout").addEventListener("click", async (e) => { e.preventDefault(); await fetch("/api/logout", { method: "POST" }); location.href = "/login.html"; });
    }
  }

  // 모니터링 자동 실행 시각 선택 컨트롤. 다른 프로그램이 쓰는 시각은 비활성(선택 불가)으로 표시해 중복을 막는다.
  // selector: 컨트롤을 넣을 요소, programId: 이 화면의 프로그램 id (서버 register id 와 같아야 함)
  async function scheduleControl(selector, programId) {
    const host = document.querySelector(selector);
    if (!host) return;
    const me = await getMe();
    if (me && me.role === "viewer") return; // 회원에게는 숨김(관리 설정)
    let data;
    try { data = await fetch("/api/schedules").then((r) => (r.ok ? r.json() : null)); } catch { data = null; }
    if (!data || !Array.isArray(data.programs)) return;
    if (!host.querySelector("style[data-sched]")) {
      const st = document.createElement("style");
      st.setAttribute("data-sched", "1");
      st.textContent = ".sched-ctl{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:.85rem}.sched-ctl select{padding:6px 8px;border-radius:7px}.sched-ctl .sched-msg{color:#03A94D;font-weight:600}.sched-ctl .sched-note{flex-basis:100%;color:#6A6F85;font-size:.78rem}";
      host.appendChild(st);
    }
    const render = () => {
      const used = {}; let myHour = null, myLabel = programId;
      for (const p of data.programs) { if (p.id === programId) { myHour = p.hour; myLabel = p.label; } }
      // 다른 프로그램 + 카페 노출 알림 모니터가 쓰는 '정각(HH:00)' 시각을 비활성 처리 (분 단위 시각은 정각이 아니므로 제외)
      for (const o of (data.occupied || [])) { if (o.id === programId) continue; const mm = /^(\d{2}):00$/.exec(o.time || ""); if (mm) used[+mm[1]] = o.label || "다른 모니터"; }
      const opts = Array.from({ length: 24 }, (_, h) => {
        const taken = used[h];
        const t = `${String(h).padStart(2, "0")}시${taken ? ` · ${taken} 사용 중` : ""}`;
        return `<option value="${h}"${h === myHour ? " selected" : ""}${taken ? " disabled" : ""}>${esc(t)}</option>`;
      }).join("");
      host.innerHTML = `<div class="sched-ctl">⏰ <b>${esc(myLabel)}</b> 자동 확인 시각(KST): <select id="schedSel">${opts}</select><span class="sched-msg" id="schedMsg"></span><div class="sched-note">한 시각은 한 프로그램만 쓸 수 있어 모니터링이 겹치지 않습니다.</div></div>`;
      host.querySelector("#schedSel").addEventListener("change", async (e) => {
        const hour = Number(e.target.value);
        try {
          const r = await fetch("/api/schedules", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: programId, hour }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.message || "변경에 실패했습니다.");
          data = await fetch("/api/schedules").then((x) => x.json()); render(); const m = host.querySelector("#schedMsg"); if (m) m.textContent = "✓ 저장됨";
        } catch (err) { const m = host.querySelector("#schedMsg"); if (m) { m.style.color = "#AE4430"; m.textContent = err.message; } }
      });
    };
    render();
  }

  window.Programs = { list: PROGRAMS, visible, getMe, mountBar, esc, scheduleControl };
})();
