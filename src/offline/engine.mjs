/**
 * 离线练习页引擎（纯逻辑、无 DOM 依赖）：
 *  - A 谱演奏顺序与选段规则
 *  - 单文件 HTML 载荷与组装
 * 浏览器（Vite 打包）与 Node 构建脚本共用本文件，保证两条下载路径产物字节一致。
 */
import {
  SAMPLE_RATE,
  LEAD_SAMPLES,
  BODY_SAMPLES,
  POSITION_SAMPLES,
  LEAD_LAYOUT,
} from './audio-model.mjs';

export { SAMPLE_RATE, LEAD_SAMPLES, BODY_SAMPLES, POSITION_SAMPLES, LEAD_LAYOUT };

/**
 * 完整演奏顺序：1–8（第一遍）→ 5–8（第二遍）→ 9–96，共 100 个演奏位置。
 * @type {{bar:number, pass:1|2}[]}
 */
export const PERFORMANCE_ORDER = (() => {
  const order = [];
  for (let bar = 1; bar <= 8; bar += 1) order.push({ bar, pass: 1 });
  for (let bar = 5; bar <= 8; bar += 1) order.push({ bar, pass: 2 });
  for (let bar = 9; bar <= 96; bar += 1) order.push({ bar, pass: 1 });
  return order;
})();

export const TOTAL_POSITIONS = PERFORMANCE_ORDER.length;

/**
 * 从所选纸谱小节的首次演奏位置起，取 count 个演奏位置。
 * @returns {{bar:number, pass:1|2}[]}
 */
export function selectEntries(startBar, count) {
  const firstIndex = PERFORMANCE_ORDER.findIndex((entry) => entry.bar === startBar);
  if (firstIndex < 0) throw new Error(`小节 ${startBar} 不在演奏顺序内`);
  const safeCount = Math.max(1, Math.floor(count));
  return PERFORMANCE_ORDER.slice(firstIndex, firstIndex + safeCount);
}

/**
 * 从 lead PCM 字节中提取 8 个 79 样本节拍音模板并转 base64（int16 小端原样）。
 * 纯 Uint8Array 实现，浏览器（btoa）与 Node（Buffer 兜底）同口径。
 * @param {Uint8Array} pcmBytes
 * @param {number} firstStart 该预备拍第一组起点（样本序号）
 */
function extractClickTemplates(pcmBytes, firstStart) {
  const view = new Int16Array(
    pcmBytes.buffer,
    pcmBytes.byteOffset,
    pcmBytes.byteLength / 2,
  );
  const toBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    if (typeof btoa === 'function') return btoa(binary);
    return Buffer.from(bytes).toString('base64');
  };
  const templates = [];
  for (let g = 0; g < 8; g += 1) {
    const slice = view.slice(firstStart + g * 80, firstStart + g * 80 + 79);
    const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    templates.push(toBase64(bytes));
  }
  return templates;
}

/**
 * 构建嵌入离线 HTML 的数据载荷。
 * @param {Array} scoreRows A-frozen.json 全部小节行
 * @param {Uint8Array} lead1Bytes lead-1.pcm 字节
 * @param {Uint8Array} lead2Bytes lead-2.pcm 字节
 * @param {{startBar:number, count:number}} selection
 */
export function buildPayload(scoreRows, lead1Bytes, lead2Bytes, selection) {
  const entries = selectEntries(selection.startBar, selection.count);
  const neededBars = [...new Set(entries.map((entry) => entry.bar))].sort((a, b) => a - b);
  const score = neededBars.map((bar) => {
    const row = scoreRows.find((item) => item[0] === bar);
    if (!row) throw new Error(`谱面缺少第 ${bar} 小节`);
    return [row[0], row[1], row[2]];
  });
  return {
    v: 1,
    title: `A-${selection.startBar}-${selection.count}`,
    sr: SAMPLE_RATE,
    leadN: LEAD_SAMPLES,
    bodyN: BODY_SAMPLES,
    posN: POSITION_SAMPLES,
    score,
    entries: entries.map((entry) => [entry.bar, entry.pass]),
    clicks: {
      1: extractClickTemplates(lead1Bytes, LEAD_LAYOUT[1].starts[0]),
      2: extractClickTemplates(lead2Bytes, LEAD_LAYOUT[2].starts[0]),
    },
  };
}

/**
 * 离线页静态样式：随 HTML 头一起解析，冷开首次绘制不依赖 JS 插入样式。
 */
export const OFFLINE_STYLE =
  'body{margin:0;font:15px system-ui,sans-serif;color:#1d2330;background:#f7f8fb}' +
  'main{width:760px;margin:0 auto;padding:14px}' +
  'h1{font-size:20px;margin:6px 0 10px}' +
  '#pos-line{display:flex;gap:14px;align-items:baseline;margin-bottom:8px}' +
  '#pos-counter{font-weight:700}#pos-id{color:#5a6475}' +
  '#score-card{background:#fff;border:1px solid #c8cedb;border-radius:8px;padding:14px 16px}' +
  '#score-title{font-size:17px}#score-caption{margin-left:12px;color:#3d4a63}' +
  '#staff{position:relative;height:58px;margin-top:10px;' +
  'background:repeating-linear-gradient(to bottom,transparent 0 7px,#9aa3b5 7px 8px);border-radius:4px}' +
  '.note{position:absolute;width:8px;height:8px;background:#242a37;border-radius:50%}' +
  '#score-notes{margin:10px 0 0;color:#33405c;word-break:break-all}' +
  '#controls{display:flex;gap:10px;margin:14px 0}' +
  'button{font-size:15px;padding:8px 14px;border-radius:6px;border:1px solid #33456b;' +
  'background:#eef2fa;cursor:pointer}button:disabled{opacity:.45;cursor:default}' +
  '#status{min-height:20px;color:#5a6475}';

/**
 * 组装最终单文件 HTML。runtimeSource 为离线页内联脚本原文（浏览器与 Node 传入同一份）。
 * @param {object} payload buildPayload 的返回值
 * @param {string} runtimeSource player-runtime.js 原文
 */
export function assembleOfflinePage(payload, runtimeSource) {
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>离线练习页 ${payload.title}</title>
<style>${OFFLINE_STYLE}</style>
</head>
<body>
<script id="offline-data" type="application/json">${json}</script>
<script>
${runtimeSource}
</script>
</body>
</html>
`;
}
