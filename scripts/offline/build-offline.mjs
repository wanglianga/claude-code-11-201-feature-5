/**
 * 离线练习页构建器（Node 侧）：
 * 读取 A-frozen.json 与两份 lead PCM，按选段组装单文件 HTML。
 * 与谱台页面内的浏览器下载共用 src/offline/engine.mjs，产物字节口径一致。
 *
 * 用法：node scripts/offline/build-offline.mjs <起始小节> <数量> <输出路径>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPayload, assembleOfflinePage } from '../../src/offline/engine.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', '..', 'public');
const offlineDir = path.join(publicDir, 'scores', 'offline');

const [, , startArg, countArg, outArg] = process.argv;
const startBar = Number(startArg);
const count = Number(countArg);
if (!Number.isInteger(startBar) || !Number.isInteger(count) || !outArg) {
  console.error('用法: node build-offline.mjs <起始小节> <数量> <输出路径>');
  process.exit(2);
}

const scoreRows = JSON.parse(
  readFileSync(path.join(publicDir, 'scores', 'A-frozen.json'), 'utf8'),
);
const lead1Bytes = readFileSync(path.join(offlineDir, 'lead-1.pcm'));
const lead2Bytes = readFileSync(path.join(offlineDir, 'lead-2.pcm'));
const runtimeSource = readFileSync(
  path.resolve(here, '..', '..', 'src', 'offline', 'player-runtime.js'),
  'utf8',
);

const payload = buildPayload(scoreRows, lead1Bytes, lead2Bytes, { startBar, count });
const html = assembleOfflinePage(payload, runtimeSource);

mkdirSync(path.dirname(path.resolve(outArg)), { recursive: true });
writeFileSync(outArg, html);
const byteSize = Buffer.byteLength(html, 'utf8');
console.log(
  `已生成 ${outArg}：${payload.entries.length} 个演奏位置，` +
    `${byteSize} 字节（${(byteSize / 1024).toFixed(1)} KiB）`,
);
