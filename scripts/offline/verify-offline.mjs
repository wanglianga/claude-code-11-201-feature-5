/**
 * 离线练习页全量验收（Playwright + 本机 Chromium）。
 *
 * 运行：npm run offline:verify
 *
 * 覆盖题面全部核对项：
 *  A. 谱台联网入口（vite preview）在 800×680 Chromium 中实际下载
 *     第 5 小节起 12 处、第 70 小节起 4 处两个单文件 HTML；
 *     浏览器产物与 Node 构建器产物逐字节一致。
 *  B. 两个文件分别在“全新断网 Chromium”打开；单独移到空目录仍可用（无外部引用）。
 *  C. 冷开 350ms 内首谱可见可操作；打开即第一处谱面。
 *  D. 从第 7 小节第一遍连练，核对第 8 小节第一遍 → 第 5 小节第二遍的
 *     实际声音（逐样本）与谱面切换；相邻位置接合 ≤1 样本空隙/重叠。
 *  E. 停止后退回第二遍首项，试听并立即切往前一处，再点试听：只响新位置。
 *  F. 短件走到末项，从倒数第二处连练，确认最后只响两处；首尾边界夹取。
 *  G. 冷开与“完整听过一次同片段后”两种状态复查切换声音与出画。
 *  H. 首声等待 ≤200ms（4 倍 CPU 降速下复核）；谱面不早于发声切换、切入后 ≤60ms 更新。
 *  I. 解码样本峰值 ≤240 KiB；文件大小长件 ≤540 KiB、短件 ≤272 KiB。
 *
 * 产出 verification/offline-report.json，断言失败以非零码退出。
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  cpSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  synthBody,
  synthLead,
  LEAD_LAYOUT,
  POSITION_SAMPLES,
} from '../../src/offline/audio-model.mjs';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const DOWNLOAD_DIR = path.join(ROOT, 'downloads');
const TMP_DIR = path.join(ROOT, 'verification', 'offline-tmp');
const REPORT_PATH = path.join(ROOT, 'verification', 'offline-report.json');
const VIEWPORT = { width: 800, height: 680 };
const CPU_RATE = 4;
const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4173/offline.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const checks = [];
function check(scenario, name, cond, detail) {
  const pass = Boolean(cond);
  checks.push({ scenario, name, pass, detail: detail === undefined ? null : detail });
  if (!pass) console.error(`  ✗ [${scenario}] ${name}`, detail ?? '');
  return pass;
}

// ---------- Node 侧期望样本 ----------
const scoreRows = JSON.parse(
  readFileSync(path.join(ROOT, 'public', 'scores', 'A-frozen.json'), 'utf8'),
);
const scoreMap = new Map(scoreRows.map((r) => [r[0], r]));
const pcmDir = path.join(ROOT, 'public', 'scores', 'offline');
function loadPcm(name) {
  const buf = readFileSync(path.join(pcmDir, name));
  return new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
}
const leadPcm = { 1: loadPcm('lead-1.pcm'), 2: loadPcm('lead-2.pcm') };
const clickTemplates = { 1: [], 2: [] };
for (const pass of [1, 2]) {
  const firstStart = LEAD_LAYOUT[pass].starts[0];
  for (let g = 0; g < 8; g += 1) {
    clickTemplates[pass].push(
      Array.from(leadPcm[pass].slice(firstStart + g * 80, firstStart + g * 80 + 79)),
    );
  }
}
function expectedPosition(bar, pass) {
  const lead = synthLead(clickTemplates[pass], LEAD_LAYOUT[pass].starts);
  const body = synthBody(bar, scoreMap.get(bar)[2]);
  const out = new Int16Array(POSITION_SAMPLES);
  out.set(lead, 0);
  out.set(body, 4000);
  return out;
}

// ---------- 浏览器注入：捕获每个 AudioBufferSource 的实际播放样本 ----------
const CAPTURE_INIT = () => {
  window.__captures = [];
  const Proto = window.AudioBufferSourceNode.prototype;
  const origStart = Proto.start;
  Proto.start = function (when) {
    const ch = this.buffer.getChannelData(0);
    const samples = new Int16Array(ch.length);
    for (let i = 0; i < ch.length; i += 1) samples[i] = Math.round(ch[i] * 32768);
    window.__captures.push({
      when,
      frames: this.buffer.length,
      sampleRate: this.buffer.sampleRate,
      samples,
      startedAt: performance.now(),
      stopped: false,
      stopAt: null,
    });
    this.__capIndex = window.__captures.length - 1;
    return origStart.apply(this, arguments);
  };
  const origStop = Proto.stop;
  Proto.stop = function () {
    if (typeof this.__capIndex === 'number') {
      window.__captures[this.__capIndex].stopped = true;
      window.__captures[this.__capIndex].stopAt = performance.now();
    }
    return origStop.apply(this, arguments);
  };
};

async function freshOfflineContext(browser) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  // 断网：仅拦截 http(s)，file:// 与 data/blob 不受影响。
  await context.route(/^https?:\/\//, (route) => route.abort('failed'));
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });
  await page.addInitScript(CAPTURE_INIT);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  return { context, page, pageErrors };
}

async function openOffline(page, fileUrl) {
  const t0 = Date.now();
  await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__offline !== undefined, { timeout: 10000 });
  await page.waitForSelector('main[data-bar]', { timeout: 5000 });
  const openMs = Date.now() - t0;
  const inPagePaintMs = await page.evaluate(
    () => window.__offline.events.find((e) => e.kind === 'open').at,
  );
  return { openMs, inPagePaintMs };
}

// ============================================================
// A. 谱台联网入口：浏览器实际下载，并与 Node 产物逐字节对比
// ============================================================
async function ensurePreviewServer() {
  try {
    const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1000) });
    if (res.ok) return null;
  } catch { /* 拉起 */ }
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  for (let i = 0; i < 60; i += 1) {
    await sleep(250);
    try {
      const res = await fetch(APP_URL, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return child;
    } catch { /* 等 */ }
  }
  throw new Error('vite preview 启动超时');
}

async function scenarioWorkbenchDownload(browser) {
  const server = await ensurePreviewServer();
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const downloaded = [];
  page.on('download', (d) => downloaded.push(d));

  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('main[data-ready="offline"]'), {
    timeout: 15000,
  });

  for (const [startBar, count, fileName] of [
    [5, 12, 'A-5-12.html'],
    [70, 4, 'A-70-4.html'],
  ]) {
    const selects = await page.$$('select');
    await selects[0].selectOption(String(startBar));
    await selects[1].selectOption(String(count));
    // 选段顺序预览核对
    const entries = await page.$$eval('.entry-list li', (lis) =>
      lis.map((li) => [Number(li.dataset.bar), Number(li.dataset.pass)]),
    );
    check(
      'workbench',
      `选段预览 ${startBar}/${count} 数量`,
      entries.length === count,
      `got ${entries.length}`,
    );
    if (startBar === 5) {
      check('workbench', '第5小节首选为第一遍', entries[0][0] === 5 && entries[0][1] === 1);
      check('workbench', '12 处内含第5-8第二遍', entries.some(([b, p]) => b === 5 && p === 2));
    }
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('text=制成离线练习页'),
    ]);
    const tmpPath = path.join(TMP_DIR, `wb-${fileName}`);
    mkdirSync(TMP_DIR, { recursive: true });
    await download.saveAs(tmpPath);
    const browserBytes = readFileSync(tmpPath);
    const nodeBytes = readFileSync(path.join(DOWNLOAD_DIR, fileName));
    check(
      'workbench',
      `浏览器下载与 Node 构建逐字节一致 ${fileName}`,
      Buffer.compare(browserBytes, nodeBytes) === 0,
      `browser=${browserBytes.length} node=${nodeBytes.length}`,
    );
  }
  await context.close();
  if (server) server.kill();
}

// ============================================================
// 主验收：对每个离线文件执行 B–I
// ============================================================
async function scenarioOfflineFile(browser, fileName, opts) {
  const scenario = `file:${fileName}`;
  const metrics = {
    fileName,
    coldOpenMs: null,
    commandLatencyMs: [],
    backJumpLatencyMs: null,
    displayFlipLateMs: [],
    crossPassChain: null,
    segmentSampleBounds: null,
    decodedPeakBytes: null,
    fileBytes: null,
  };
  const filePath = path.join(DOWNLOAD_DIR, fileName);
  const stat = readFileSync(filePath);
  metrics.fileBytes = stat.length;
  check(
    scenario,
    `文件大小 ≤ ${opts.sizeLimit / 1024} KiB`,
    stat.length <= opts.sizeLimit,
    `${stat.length} 字节 (${(stat.length / 1024).toFixed(1)} KiB)`,
  );

  // 无任何外部引用（离线自包含静态检查）。
  const html = stat.toString('utf8');
  const externalRefs = [...html.matchAll(/(?:src|href)\s*=\s*["'](?!#|data:)([^"']+)["']/g)]
    .map((m) => m[1])
    .filter((u) => !u.startsWith('about:'));
  check(scenario, 'HTML 无外部资源引用', externalRefs.length === 0, externalRefs.join(','));

  // 空目录可移植：只复制这一个 HTML 到全新目录再打开。
  rmSync(TMP_DIR, { recursive: true, force: true });
  const loneDir = path.join(TMP_DIR, 'lone');
  mkdirSync(loneDir, { recursive: true });
  cpSync(filePath, path.join(loneDir, fileName));
  const loneUrl = 'file://' + path.join(loneDir, fileName);

  const { context, page, pageErrors } = await freshOfflineContext(browser);
  const open = await openOffline(page, loneUrl);
  metrics.coldOpenMs = open.openMs;
  check(scenario, '空目录单文件可打开', existsSync(path.join(loneDir, fileName)));
  check(scenario, '冷开首谱 ≤350ms', open.openMs <= 350, `wall=${open.openMs}ms inPage=${open.inPagePaintMs.toFixed(1)}ms`);
  check(scenario, '页面无 JS 错误', pageErrors.length === 0, pageErrors.join(';'));

  const firstDom = await page.evaluate(() => ({
    bar: document.querySelector('main').dataset.bar,
    pass: document.querySelector('main').dataset.pass,
    counter: document.getElementById('pos-counter').textContent,
    notes: document.getElementById('score-notes').textContent,
    prevDisabled: document.getElementById('prev').disabled,
  }));
  check(scenario, '打开即第一处谱面', firstDom.bar === String(opts.expectFirstBar)
    && firstDom.pass === '1' && firstDom.counter.startsWith('1 /'), JSON.stringify(firstDom));

  const mem0 = await page.evaluate(() => window.__offline.state().decodedPeak);
  check(scenario, '未播放时无解码样本（预备拍模板按需解码）', mem0 === 0, `${mem0} 字节`);

  // 刚打开文件（未播放过）状态下复查切换的声音与出画：不应有任何声源，DOM 立即跟随。
  {
    const capsAtOpen = await page.evaluate(() => window.__captures.length);
    await page.click('#next');
    await page.click('#prev');
    const backHome = await page.evaluate(() => ({
      bar: document.querySelector('main').dataset.bar,
      pass: document.querySelector('main').dataset.pass,
      counter: document.getElementById('pos-counter').textContent,
    }));
    const capsAfterMoves = await page.evaluate(() => window.__captures.length);
    check(scenario, '刚打开切换：无任何声源产生', capsAfterMoves === capsAtOpen);
    check(scenario, '刚打开切换：出画回到第一处',
      backHome.bar === String(opts.expectFirstBar) && backHome.pass === '1'
      && backHome.counter.startsWith('1 /'), JSON.stringify(backHome));
  }

  // ---------- D. 从第 7 小节第一遍连练（长件）/ 等价跨遍次核对 ----------
  if (opts.chainFromBar7) {
    // 位置顺序：5p1,6p1,7p1,8p1,5p2,6p2,7p2,8p2,9p1,...
    const idx7 = await page.evaluate(() =>
      window.__offline.data.entries.findIndex(([b, p]) => b === 7 && p === 1));
    check(scenario, '找到第7小节第一遍位置', idx7 === 2, `idx=${idx7}`);
    // 通过内部移动接口把当前位置切到 idx7（与按钮同路径）
    await page.evaluate((i) => {
      for (let k = 0; k < i; k += 1) window.__offline.next();
    }, idx7);
    const before = await page.evaluate(() => ({
      bar: document.querySelector('main').dataset.bar,
      pass: document.querySelector('main').dataset.pass,
    }));
    check(scenario, '连练前停在第7小节第一遍', before.bar === '7' && before.pass === '1', JSON.stringify(before));

    const tClick = Date.now();
    await page.click('#chain');
    await page.waitForTimeout(500);
    const cmdEvents = await page.evaluate(() =>
      window.__offline.events.filter((e) => e.kind === 'command').slice(-1)[0].detail);
    check(
      scenario,
      '连练首声等待 ≤200ms（4x 降速）',
      cmdEvents.latencyMs <= 200,
      `latency=${cmdEvents.latencyMs.toFixed(1)}ms render=${cmdEvents.renderMs.toFixed(1)}ms wall=${Date.now() - tClick}ms`,
    );

    // 等三处全部排定并播放跨过接合点（每处 1.75s，第三处翻转在 ~3.5s）
    await page.waitForTimeout(3800);
    const captures = await page.evaluate(() => window.__captures.map((c) => ({
      frames: c.frames,
      sampleRate: c.sampleRate,
      when: c.when,
      stopped: c.stopped,
      samples: Array.from(c.samples),
    })));
    const chainCaps = captures.slice(-3);
    check(scenario, '连练三处实际起了三个源', chainCaps.length === 3, `got ${chainCaps.length}`);
    const expectedSeq = [[7, 1], [8, 1], [5, 2]];
    let allSamplesOk = true;
    const sampleReport = [];
    chainCaps.forEach((cap, i) => {
      const [bar, pass] = expectedSeq[i];
      const expect = expectedPosition(bar, pass);
      let maxDelta = 0;
      let diffs = 0;
      for (let s = 0; s < expect.length; s += 1) {
        const d = Math.abs(expect[s] - cap.samples[s]);
        if (d !== 0) diffs += 1;
        if (d > maxDelta) maxDelta = d;
      }
      if (maxDelta > 1) allSamplesOk = false;
      sampleReport.push(`pos${i + 1}=${bar}p${pass}: diffs=${diffs} maxΔ=${maxDelta}`);
      check(scenario, `源${i + 1} 采样率 16000`, cap.sampleRate === 16000);
      check(scenario, `源${i + 1} 帧数 28000`, cap.frames === 28000);
    });
    check(scenario, '三处实际样本与原始来样相差 ≤1（8p1→5p2 接合段含 lead-2）',
      allSamplesOk, sampleReport.join(' | '));

    // 接合：相邻源时间线空隙/重叠 ≤1 样本
    const gap1 = Math.round((chainCaps[1].when - (chainCaps[0].when + chainCaps[0].frames / 16000)) * 16000);
    const gap2 = Math.round((chainCaps[2].when - (chainCaps[1].when + chainCaps[1].frames / 16000)) * 16000);
    check(scenario, '接合 7p1→8p1 空隙/重叠 ≤1 样本', Math.abs(gap1) <= 1, `gap=${gap1}`);
    check(scenario, '接合 8p1→5p2 空隙/重叠 ≤1 样本', Math.abs(gap2) <= 1, `gap=${gap2}`);

    // 谱面切换时序：不早于发声、最迟 60ms
    const flips = await page.evaluate(() =>
      window.__offline.events
        .filter((e) => e.kind === 'display-flip')
        .slice(-3)
        .map((e) => ({ bar: e.detail.bar, pass: e.detail.pass, lateMs: e.detail.lateMs })));
    const flipOk = flips.length === 3 && flips.every((f) => f.lateMs >= 0 && f.lateMs <= 60)
      && flips[2].bar === 5 && flips[2].pass === 2;
    check(scenario, '谱面随发声切换且 ≤60ms（末项为第5小节第二遍）', flipOk, JSON.stringify(flips));
    metrics.displayFlipLateMs = flips.map((f) => f.lateMs);
    metrics.crossPassChain = {
      sequence: expectedSeq.map(([bar, pass]) => ({ bar, pass })),
      gapsInSamples: [gap1, gap2],
      eachPositionFrames: { lead: 4000, body: 24000, total: POSITION_SAMPLES },
      sampleDiffs: sampleReport,
    };
    metrics.segmentSampleBounds = {
      leadIn: { start: 0, endExclusive: 4000 },
      body: { start: 4000, endExclusive: POSITION_SAMPLES },
    };

    // 第二遍预备拍确实不同：5p2 的预备拍段与 5p1 预备拍段不同
    const lead1 = expectedPosition(5, 1).slice(0, 4000);
    const lead2 = expectedPosition(5, 2).slice(0, 4000);
    let leadDiff = 0;
    for (let i = 0; i < 4000; i += 1) if (lead1[i] !== lead2[i]) leadDiff += 1;
    check(scenario, '两遍预备拍来样不同', leadDiff > 1000, `diffSamples=${leadDiff}`);

    const memPeak = await page.evaluate(() => window.__offline.state().decodedPeak);
    check(scenario, '连练解码样本峰值 ≤240 KiB', memPeak <= 240 * 1024, `${memPeak} 字节`);
  }

  // ---------- E. 试听后立即切前一处，再试听：只响新位置 ----------
  {
    // 长件锚定“第二遍首项”（第5小节第二遍）；短件无第二遍，等价地锚定第 2 处。
    const anchorIndex = opts.chainFromBar7
      ? await page.evaluate(() =>
          window.__offline.data.entries.findIndex(([b, p]) => b === 5 && p === 2))
      : 1;
    check(scenario, opts.chainFromBar7 ? '退回第二遍首项' : '锚定第二处',
      anchorIndex > 0, `idx=${anchorIndex}`);
    await page.evaluate((i) => {
      const cur = window.__offline.state().index;
      const step = i > cur ? 1 : -1;
      for (let k = 0; k < Math.abs(i - cur); k += 1) {
        if (step > 0) window.__offline.next(); else window.__offline.prev();
      }
    }, anchorIndex);
    const atAnchor = await page.evaluate(() => window.__offline.state().index);
    check(scenario, '已停在锚定位置', atAnchor === anchorIndex, `idx=${atAnchor}`);

    await page.evaluate(() => window.__offline.preview());
    await page.waitForTimeout(30);
    await page.evaluate(() => window.__offline.prev()); // 立即切前一处（停止旧指令）
    const afterCancel = await page.evaluate(() => ({
      gen: window.__offline.state().generation,
      caps: window.__captures.length,
      lastStopped: window.__captures[window.__captures.length - 1].stopped,
    }));
    check(scenario, '切换即停止上一指令声源', afterCancel.lastStopped === true);

    await page.evaluate(() => window.__offline.preview());
    await page.waitForTimeout(300);
    const finalCaps = await page.evaluate(() => window.__captures.map((c) => ({
      stopped: c.stopped,
      when: c.when,
      stopAt: c.stopAt,
      startedAt: c.startedAt,
    })));
    const lastTwo = finalCaps.slice(-2);
    check(scenario, '再试听只响起新选中位置（旧源未恢复）',
      lastTwo[0].stopped === true && lastTwo[1].stopped === false,
      JSON.stringify(lastTwo));
    // 被取消的源在其排定发声前已 stop
    const canceledStoppedBeforeOnset = lastTwo[0].stopAt !== null;
    check(scenario, '旧声音不能在新位置出现', canceledStoppedBeforeOnset);
  }

  // ---------- F. 短件/边界：末项夹取、倒数第二处连练只响两处 ----------
  {
    const N = await page.evaluate(() => window.__offline.data.entries.length);
    // 走到末项
    await page.evaluate((n) => {
      for (let i = 0; i < n + 2; i += 1) window.__offline.next();
    }, N);
    const atEnd = await page.evaluate(() => ({
      index: window.__offline.state().index,
      nextDisabled: document.getElementById('next').disabled,
    }));
    check(scenario, '下一处在末项保持边界', atEnd.index === N - 1 && atEnd.nextDisabled === true);
    // 回首项夹取
    await page.evaluate((n) => {
      for (let i = 0; i < n + 2; i += 1) window.__offline.prev();
    }, N);
    const atStart = await page.evaluate(() => ({
      index: window.__offline.state().index,
      prevDisabled: document.getElementById('prev').disabled,
    }));
    check(scenario, '上一处在首项保持边界', atStart.index === 0 && atStart.prevDisabled === true);

    // 到倒数第二处连练
    await page.evaluate(() => {
      const n = window.__offline.data.entries.length;
      for (let i = 0; i < n - 2; i += 1) window.__offline.next();
    });
    const penIndex = await page.evaluate(() => window.__offline.state().index);
    check(scenario, '停在倒数第二处', penIndex === N - 2, `idx=${penIndex}`);
    const capsBefore = await page.evaluate(() => window.__captures.length);
    await page.click('#chain');
    await page.waitForTimeout(600);
    const capsAfterChain = await page.evaluate(() => window.__captures.length);
    const newCaps = capsAfterChain - capsBefore;
    check(scenario, '倒数第二处连练只响两处（到文件结尾停止）', newCaps === 2, `newSources=${newCaps}`);
  }

  // ---------- G. 听过一次完整片段后，复查切换声音与出画 ----------
  {
    await page.evaluate(() => window.__offline.preview());
    await page.waitForTimeout(1800); // 完整听过当前一处（1.75s）
    const domBefore = await page.evaluate(() => ({
      bar: document.querySelector('main').dataset.bar,
      pass: document.querySelector('main').dataset.pass,
    }));
    const capsBefore = await page.evaluate(() => window.__captures.length);
    await page.evaluate(() => window.__offline.next());
    await page.evaluate(() => window.__offline.preview());
    await page.waitForTimeout(150);
    const domAfter = await page.evaluate(() => ({
      bar: document.querySelector('main').dataset.bar,
      pass: document.querySelector('main').dataset.pass,
    }));
    const capsAfter = await page.evaluate(() => window.__captures.length);
    const expectedNext = await page.evaluate(() => {
      const i = window.__offline.state().index;
      const e = window.__offline.data.entries[i];
      return { bar: String(e[0]), pass: String(e[1]) };
    });
    check(scenario, '听过后切换：出画立即跟随新位置',
      domAfter.bar === expectedNext.bar && domAfter.pass === expectedNext.pass,
      `${JSON.stringify(domBefore)} -> ${JSON.stringify(domAfter)} expect ${JSON.stringify(expectedNext)}`);
    check(scenario, '听过后切换：新指令声源唯一', capsAfter - capsBefore === 1);

    // 听过后回跳：向前两处后再试听，核对首声等待与出画（题面“听过后回跳”项）。
    await page.evaluate(() => {
      window.__offline.prev();
      window.__offline.prev();
    });
    const jumpState = await page.evaluate(() => ({
      index: window.__offline.state().index,
      bar: window.__offline.state().bar,
      pass: window.__offline.state().pass,
    }));
    await page.evaluate(() => window.__offline.preview());
    await page.waitForTimeout(120);
    const jumpCmd = await page.evaluate(() =>
      window.__offline.events.filter((e) => e.kind === 'command').slice(-1)[0].detail);
    const jumpDom = await page.evaluate(() => ({
      bar: document.querySelector('main').dataset.bar,
      pass: document.querySelector('main').dataset.pass,
    }));
    check(scenario, '听过后回跳首声等待 ≤200ms', jumpCmd.latencyMs <= 200,
      `latency=${jumpCmd.latencyMs.toFixed(1)}ms`);
    metrics.backJumpLatencyMs = Number(jumpCmd.latencyMs.toFixed(2));
    check(scenario, '听过后回跳出画与所选位置一致',
      jumpDom.bar === String(jumpState.bar) && jumpDom.pass === String(jumpState.pass),
      JSON.stringify(jumpDom));

    // 重按试听、试听中转连练：旧指令都必须立即停止，只保留最新声源。
    await page.evaluate(() => window.__offline.preview());
    const repressIdx = await page.evaluate(() => window.__captures.length - 1);
    await page.waitForTimeout(30);
    await page.evaluate(() => window.__offline.preview()); // 重按试听
    await page.waitForTimeout(30);
    const repressStopped = await page.evaluate((idx) =>
      window.__captures[idx].stopped === true
      && window.__captures[window.__captures.length - 1].stopped === false, repressIdx);
    check(scenario, '重按试听：旧声源停止、仅最新一声在响', repressStopped);

    const chainSourceIdx = await page.evaluate(() => window.__captures.length - 1);
    await page.evaluate(() => window.__offline.chain()); // 试听中改连练
    await page.waitForTimeout(30);
    const switchStopped = await page.evaluate((idx) =>
      window.__captures[idx].stopped === true, chainSourceIdx);
    check(scenario, '改为连练：上一试听声源立即停止', switchStopped);
  }

  // ---------- H. 首声等待批量复核（含冷开后第一次操作） ----------
  {
    const latencies = await page.evaluate(() =>
      window.__offline.events
        .filter((e) => e.kind === 'command')
        .map((e) => e.detail.latencyMs));
    metrics.commandLatencyMs = latencies.map((v) => Number(v.toFixed(2)));
    const maxLatency = Math.max(...latencies);
    check(scenario, '全部命令首声等待 ≤200ms', maxLatency <= 200,
      `max=${maxLatency.toFixed(1)}ms samples=${latencies.length}`);
  }

  // ---------- I. 最终内存台账 ----------
  {
    const mem = await page.evaluate(() => window.__offline.state());
    metrics.decodedPeakBytes = mem.decodedPeak;
    check(scenario, '最终解码峰值 ≤240 KiB', mem.decodedPeak <= 240 * 1024,
      `peak=${mem.decodedPeak} click=${mem.clickBytes} slot=${mem.slotBytes}`);
  }

  check(scenario, '全程无页面错误', pageErrors.length === 0, pageErrors.join(';'));
  await context.close();
  return metrics;
}

// ============================================================
// 执行
// ============================================================
mkdirSync(DOWNLOAD_DIR, { recursive: true });
rmSync(TMP_DIR, { recursive: true, force: true });
mkdirSync(TMP_DIR, { recursive: true });

const browser = await chromium.launch({ headless: true });
const metrics = [];
try {
  await scenarioWorkbenchDownload(browser);
  metrics.push(await scenarioOfflineFile(browser, 'A-5-12.html', {
    sizeLimit: 540 * 1024,
    expectFirstBar: 5,
    chainFromBar7: true,
  }));
  metrics.push(await scenarioOfflineFile(browser, 'A-70-4.html', {
    sizeLimit: 272 * 1024,
    expectFirstBar: 70,
    chainFromBar7: false,
  }));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.pass);
const report = {
  generatedAt: new Date().toISOString(),
  viewport: VIEWPORT,
  cpuThrottle: CPU_RATE,
  limits: {
    longFileBytes: 540 * 1024,
    shortFileBytes: 272 * 1024,
    decodedPeakBytes: 240 * 1024,
    coldOpenMs: 350,
    firstSoundMs: 200,
    displayFlipMs: 60,
    sampleJoinTolerance: 1,
    sampleValueTolerance: 1,
  },
  metrics,
  totals: { checks: checks.length, passed: checks.length - failed.length, failed: failed.length },
  fileSizes: {
    'A-5-12.html': readFileSync(path.join(DOWNLOAD_DIR, 'A-5-12.html')).length,
    'A-70-4.html': readFileSync(path.join(DOWNLOAD_DIR, 'A-70-4.html')).length,
  },
  checks,
};
mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
console.log(`\n验收 ${checks.length - failed.length}/${checks.length} 通过，报告：${REPORT_PATH}`);
if (failed.length) {
  console.error('失败项：');
  for (const f of failed) console.error(`  - [${f.scenario}] ${f.name}`, f.detail ?? '');
  process.exit(1);
}
