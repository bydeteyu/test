// 메모리 진단 로그: 메모리가 8GB까지 오르는 원인이 Node 데이터(heap)인지
// Chromium 좀비 프로세스(external/RSS)인지 판별하기 위한 로그 전용 모듈. 동작에는 영향 없음.
// MEMLOG=off 로 끌 수 있고, MEMLOG_INTERVAL_MS 로 주기를 바꿀 수 있다(기본 5분).
const fs = require("fs");

// /proc 를 읽어 chromium/chrome 프로세스 개수를 센다(리눅스 전용, 실패하면 null).
function chromiumProcCount() {
  try {
    let n = 0;
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let comm = "";
      try { comm = fs.readFileSync(`/proc/${pid}/comm`, "utf-8"); } catch { continue; }
      if (/chrom(e|ium)/i.test(comm)) n++;
    }
    return n;
  } catch { return null; }
}

const MB = (b) => Math.round(b / 1048576);

function start() {
  if (process.env.MEMLOG === "off") return;
  const every = Number(process.env.MEMLOG_INTERVAL_MS || 5 * 60 * 1000);
  const tick = () => {
    const m = process.memoryUsage();
    const chrome = chromiumProcCount();
    // rss=실제 점유, heapUsed=Node 데이터, external+arrayBuffers=네이티브(크로미움 등), chrome=크로미움 프로세스 수
    console.log(`[mem] rss=${MB(m.rss)}MB heapUsed=${MB(m.heapUsed)}MB heapTotal=${MB(m.heapTotal)}MB external=${MB(m.external)}MB arrayBuffers=${MB(m.arrayBuffers)}MB chromium=${chrome == null ? "?" : chrome}`);
  };
  tick(); // 시작 즉시 한 번
  setInterval(tick, every).unref();
}

module.exports = { start };
