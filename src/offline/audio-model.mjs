/**
 * 离线练习音频模型 —— 对附件 16kHz/16bit 单声道来样的逐样本参数化重建。
 *
 * 经全量逐样本核对（288,000 个正文样本、8,000 个预备拍样本）：
 *
 * 正文（bar-*.pcm，每小节 24,000 样本，按谱面音符数均分，每音 L=24000/n 样本）：
 *   音高 p（0..11，来自 A-frozen.json）的频率 f = 440 * 2^((p-9)/12)（十二平均律）
 *   音内局部样本序号 j（0..L-1，每音相位从 0 重新起算）：
 *     env(j,L):
 *       j=0                    -> 0（与相邻音之间共 16 个零样本）
 *       1<=j<=89               -> j/90（线性起音）
 *       90<=j<=L-271           -> 1（保持）
 *       L-270<=j<=L-91         -> (L-91-j)/180（线性收音）
 *       L-90..L-1              -> 0
 *     s = round( env * A * (sin(2π f j/16000) + 0.13 sin(2π 2f j/16000)) )
 *   幅度 A 每小节一个整数：A = 7500 + 300*(bar mod 7)
 *
 * 预备拍（lead-1/lead-2.pcm，各 4,000 样本）：
 *   lead-1：两组各 4 个节拍音（节内 80 样本一格，音占 79 样本 + 1 零样本），
 *           组起点 241 与 2201；两组模板完全相同。
 *   lead-2：一组 4 个节拍音，组起点 1081。
 *   模板为原始 int16 来样（click 为非谐波波形，不做参数化），其余位置全零。
 *
 * 每个演奏位置输出 28,000 样本：当次预备拍 4,000 + 当次正文 24,000，连续无空隙。
 */

export const SAMPLE_RATE = 16000;
export const LEAD_SAMPLES = 4000;
export const BODY_SAMPLES = 24000;
export const POSITION_SAMPLES = LEAD_SAMPLES + BODY_SAMPLES;

const TWO_PI = 2 * Math.PI;

/** 十二平均律音高（0..11）-> 频率，A4=440Hz 对应音高 9。 */
export function pitchFrequency(pitch) {
  return 440 * Math.pow(2, (pitch - 9) / 12);
}

/** 每小节一个的正文幅度。 */
export function barAmplitude(barNo) {
  return 7500 + 300 * (barNo % 7);
}

/** 单音包络：0、线性起音 90 样本、保持、线性收音 180 样本、尾部 90 样本零。 */
export function noteEnvelope(j, noteLen) {
  if (j === 0) return 0;
  if (j <= 89) return j / 90;
  if (j <= noteLen - 271) return 1;
  if (j <= noteLen - 91) return (noteLen - 91 - j) / 180;
  return 0;
}

/**
 * 合成一个小节的正文 24,000 个 int16 样本（与附件 bar-*.pcm 逐样本一致）。
 * @param barNo 纸谱小节号
 * @param notes 该小节谱面音高序列（A-frozen.json 第三字段）
 */
export function synthBody(barNo, notes) {
  const out = new Int16Array(BODY_SAMPLES);
  const noteCount = notes.length;
  const noteLen = BODY_SAMPLES / noteCount;
  const amp = barAmplitude(barNo);
  let cursor = 0;
  for (let q = 0; q < noteCount; q += 1) {
    const f = pitchFrequency(notes[q]);
    const w = TWO_PI * f / SAMPLE_RATE;
    const w2 = 2 * w;
    for (let j = 0; j < noteLen; j += 1) {
      const tone = Math.sin(w * j) + 0.13 * Math.sin(w2 * j);
      out[cursor] = Math.round(noteEnvelope(j, noteLen) * amp * tone);
      cursor += 1;
    }
  }
  return out;
}

/**
 * 由预备拍模板重建一条 4,000 样本预备拍。
 * @param templates 8 个长度 79 的 int16 节拍音模板
 * @param starts 组起点（样本偏移），lead-1 为 [241,2201]，lead-2 为 [1081]
 */
export function synthLead(templates, starts) {
  const out = new Int16Array(LEAD_SAMPLES);
  for (const groupStart of starts) {
    for (let g = 0; g < 8 && g < templates.length; g += 1) {
      const at = groupStart + g * 80;
      for (let k = 0; k < 79; k += 1) out[at + k] = templates[g][k];
    }
  }
  return out;
}

export const LEAD_LAYOUT = {
  1: { starts: [241, 2201] },
  2: { starts: [1081] },
};

/**
 * 合成一个演奏位置的完整 28,000 样本：预备拍 + 正文连续拼接。
 * @param entry {{bar:number, pass:number, notes:number[]}}
 * @param leadTemplates {1: Int16Array[], 2: Int16Array[]}
 */
export function synthPosition(entry, leadTemplates) {
  const lead = synthLead(leadTemplates[entry.pass], LEAD_LAYOUT[entry.pass].starts);
  const body = synthBody(entry.bar, entry.notes);
  const out = new Int16Array(POSITION_SAMPLES);
  out.set(lead, 0);
  out.set(body, LEAD_SAMPLES);
  return out;
}

/** int16 样本转 AudioBuffer 用的 Float32（-1..1 线性换算）。 */
export function int16ToFloat32(int16) {
  const f32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i += 1) f32[i] = int16[i] / 32768;
  return f32;
}
