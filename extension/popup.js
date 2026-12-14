const $ = (s) => document.querySelector(s);
async function show() {
  const c = await chrome.storage.local.get(["server", "lastRunDate", "lastStatus"]);
  const s = c.lastStatus;
  $("#st").textContent = !c.server ? "설정이 필요합니다(설정 버튼)." : `서버: ${c.server}\n마지막 실행: ${c.lastRunDate || "아직 없음"}` + (s ? `\n성공 ${s.ok} · 실패 ${s.fail}${s.noLogin ? ` · 로그인 필요 ${s.noLogin}` : ""}${s.stopped ? " · 멈춤" : ""}${s.errors && s.errors.length ? "\n" + s.errors.slice(0, 3).join("\n") : ""}` : "");
  $("#st").style.whiteSpace = "pre-wrap";
}
// 실행 중이면 "지금 실행"을 숨기고 "멈춤"을 보여준다(팝업을 닫았다 열어도 상태 유지)
function setRunning(on) {
  $("#run").hidden = on;
  $("#stop").hidden = !on;
  if (!on) { $("#stop").disabled = false; $("#stop").textContent = "■ 멈춤"; }
}
async function refreshState() {
  try { const st = await chrome.runtime.sendMessage({ type: "state" }); setRunning(!!(st && st.running)); } catch { /* 서비스워커 깨우는 중 */ }
  show();
}
$("#opt").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("#run").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "run" }); // 백그라운드에서 실행(팝업을 닫아도 계속됨)
  setRunning(true);
});
$("#stop").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "stop" });
  $("#stop").disabled = true; $("#stop").textContent = "멈추는 중… (현재 글까지)";
});
$("#test").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const out = $("#out"); out.hidden = false;
  try { const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["reader.js"] }).then(() => chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => readThreadsPage() })); out.textContent = JSON.stringify(r.result, null, 2); }
  catch (e) { out.textContent = "이 탭은 읽을 수 없습니다: " + e.message; }
});
setInterval(refreshState, 1500); // 실행이 끝나면 버튼이 자동으로 "지금 실행"으로 돌아온다
refreshState();
