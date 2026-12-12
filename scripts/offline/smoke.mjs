/**
 * 离线页冒烟测试：断网 Chromium 打开单文件 HTML，核对
 * 冷开渲染、AudioContext 16kHz、调度样本与原始 PCM 口径、取消语义。
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const requireGlobal = createRequire('/opt/node-22/lib/node_modules/');
  ({ chromium } = requireGlobal('playwright'));
}

const ROOT = '/workspace/201-feature-5';
const fileUrl = 'file://' + ROOT + '/downloads/A-5-12.html';

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 800, height: 680 } });
// 断网：拒绝一切 http(s) 网络请求（file:// 页面本身仍可打开）。
await context.route(/^https?:\/\//, (route) => route.abort('failed'));
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.addInitScript(() => {
  window.__audioLog = [];
  const OrigSource = window.AudioBufferSourceNode;
  const origStart = OrigSource.prototype.start;
  const origStop = OrigSource.prototype.stop;
  OrigSource.prototype.start = function (when) {
    const ch = this.buffer.getChannelData(0);
    const samples = new Int16Array(ch.length);
    for (let i = 0; i < ch.length; i += 1) samples[i] = Math.round(ch[i] * 32768);
    window.__audioLog.push({
      op: 'start',
      at: performance.now(),
      when: when,
      ctxNow: this.context.currentTime,
      frames: this.buffer.length,
      sampleRate: this.buffer.sampleRate,
      head: Array.from(samples.slice(0, 8)),
      leadTail: Array.from(samples.slice(3996, 4004)),
      sum: samples.reduce((a, b) => a + Math.abs(b), 0),
      samples,
    });
    return origStart.call(this, when);
  };
  OrigSource.prototype.stop = function () {
    window.__audioLog.push({ op: 'stop', at: performance.now() });
    return origStop.call(this);
  };
});

const t0 = Date.now();
await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.__offline !== undefined, { timeout: 5000 });
const openMs = Date.now() - t0;

const state0 = await page.evaluate(() => window.__offline.state());
const dom0 = await page.evaluate(() => ({
  title: document.getElementById('score-title').textContent,
  counter: document.getElementById('pos-counter').textContent,
  notes: document.getElementById('score-notes').textContent,
  bar: document.querySelector('main').dataset.bar,
  pass: document.querySelector('main').dataset.pass,
}));
console.log('openMs=', openMs, 'state0=', JSON.stringify(state0));
console.log('dom0=', JSON.stringify(dom0));

// 试听第 1 处
await page.evaluate(() => window.__offline.preview());
await page.waitForTimeout(300);
let log = await page.evaluate(() => window.__audioLog);
console.log('after preview: starts=', log.filter((l) => l.op === 'start').length,
  'stops=', log.filter((l) => l.op === 'stop').length);
const first = log.find((l) => l.op === 'start');
console.log('first source: sr=', first.sampleRate, 'frames=', first.frames,
  'leadTail(3996..4004)=', JSON.stringify(first.leadTail));

// 立即切到前一处（第1处时前一处被夹在边界，仍应取消），再试听，核对只有新位置声音
await page.evaluate(() => window.__offline.prev());
await page.evaluate(() => window.__offline.preview());
await page.waitForTimeout(200);
log = await page.evaluate(() => window.__audioLog);
console.log('after prev+preview: starts=', log.filter((l) => l.op === 'start').length,
  'stops=', log.filter((l) => l.op === 'stop').length);

// 连练三处：到第3处结束
await page.evaluate(() => window.__offline.chain());
await page.waitForTimeout(200);
const sched = await page.evaluate(() => window.__offline.scheduled.slice(-4).map((r) => ({
  index: r.index, bar: r.bar, pass: r.pass, start: r.startCtxTime, end: r.endCtxTime,
})));
console.log('chain scheduled:', JSON.stringify(sched, null, 1));

const mem = await page.evaluate(() => {
  const s = window.__offline.state();
  return { peak: s.decodedPeak, cur: s.decodedCurrent, slots: s.slots, limit: s.memoryLimit };
});
console.log('memory:', JSON.stringify(mem));

// 等连练推进到第三处（约 3.5s），检查 display-flip 事件
await page.waitForTimeout(3800);
const flips = await page.evaluate(() =>
  window.__offline.events.filter((e) => e.kind === 'display-flip').map((e) => ({
    index: e.index, bar: e.bar, pass: e.pass, lateMs: e.detail.lateMs,
  })));
console.log('display flips:', JSON.stringify(flips));

console.log('page errors:', JSON.stringify(errors));
await browser.close();
