/**
 * 离线音频模型逐样本校验：
 * 对附件全部 .pcm（12 正文 ×24,000 + 2 预备拍 ×4,000 = 296,000 样本）核对
 * scripts/offline/audio-model.mjs 的重建结果，要求逐样本完全相等。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SAMPLE_RATE,
  LEAD_SAMPLES,
  BODY_SAMPLES,
  synthBody,
  synthLead,
  LEAD_LAYOUT,
} from '../../src/offline/audio-model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const offlineDir = path.resolve(here, '..', '..', 'public', 'scores', 'offline');

function loadPcm(name) {
  const buf = readFileSync(path.join(offlineDir, name));
  return new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2);
}

const score = JSON.parse(
  readFileSync(path.resolve(offlineDir, '..', 'A-frozen.json'), 'utf8'),
);
const scoreMap = new Map(score.map((row) => [row[0], row]));

let failures = 0;

for (const barNo of [5, 6, 7, 8, 9, 10, 11, 12, 70, 71, 72, 73]) {
  const original = loadPcm(`bar-${barNo}.pcm`);
  const rebuilt = synthBody(barNo, scoreMap.get(barNo)[2]);
  if (original.length !== BODY_SAMPLES || rebuilt.length !== BODY_SAMPLES) {
    console.error(`bar-${barNo}: 长度不符 ${original.length}/${rebuilt.length}`);
    failures += 1;
    continue;
  }
  let diffs = 0;
  let maxDelta = 0;
  for (let i = 0; i < BODY_SAMPLES; i += 1) {
    const d = Math.abs(original[i] - rebuilt[i]);
    if (d !== 0) diffs += 1;
    if (d > maxDelta) maxDelta = d;
  }
  console.log(
    `bar-${barNo}: ${BODY_SAMPLES} 样本, 不一致=${diffs}, 最大差=${maxDelta}`,
  );
  if (diffs !== 0) failures += 1;
}

// 预备拍：从原文件提取 8 个 79 样本模板，再按布局重建，要求逐样本相等。
for (const pass of [1, 2]) {
  const fileName = pass === 1 ? 'lead-1.pcm' : 'lead-2.pcm';
  const original = loadPcm(fileName);
  const firstStart = LEAD_LAYOUT[pass].starts[0];
  const templates = [];
  for (let g = 0; g < 8; g += 1) {
    templates.push(Array.from(original.slice(firstStart + g * 80, firstStart + g * 80 + 79)));
  }
  const rebuilt = synthLead(templates, LEAD_LAYOUT[pass].starts);
  let diffs = 0;
  for (let i = 0; i < LEAD_SAMPLES; i += 1) {
    if (original[i] !== rebuilt[i]) diffs += 1;
  }
  console.log(`${fileName}: ${LEAD_SAMPLES} 样本, 不一致=${diffs}`);
  if (diffs !== 0) failures += 1;
}

console.log(`采样率常量=${SAMPLE_RATE}`);
if (failures) {
  console.error(`模型校验失败：${failures} 个文件`);
  process.exit(1);
}
console.log('全部 PCM 逐样本重建一致 ✓');
