/**
 * 离线练习页运行时（自包含、无外部依赖，整段内联进单文件 HTML）。
 *
 * 时序与资源约定：
 *  - AudioContext 固定 16,000 Hz；每个演奏位置一个 28,000 帧 AudioBuffer
 *    （预备拍 4,000 + 正文 24,000，连续无接缝），按精确 contextTime 调度，
 *    相邻位置首尾相接，不存在空隙或重叠。
 *  - 样本按 int16 来样口径生成：先 Math.round 到整数再 /32768 写入，
 *    round(f32*32768) 与原始 PCM 逐样本相等。
 *  - 解码样本只保留两个 AudioBuffer 槽位（当前 + 下一位置，2×112,000 字节），
 *    加两套预备拍 int16 模板（2,528 字节），高水位 ≤ 226,528 字节 < 240 KiB。
 *    回收槽位前先丢弃旧源引用，再申请新缓冲，任何瞬间都不存在第三个在留缓冲。
 *  - 任何新指令（上一处/下一处/试听/连练）都使旧指令代次失效：立即 stop 全部
 *    源节点并清除唤醒定时器，迟到的旧回调一律拒绝，旧声音不可能在新位置出现。
 *  - 谱面切换由轮询发声起点的唤醒器执行：未到 contextTime 绝不换画，到点后
 *    30ms 内完成绘制（满足“不提前、切入后 60ms 内更新”）。
 *  - window.__offline 暴露完整调度/时序/内存记录，供离线验收脚本核对。
 */
(function () {
  'use strict';

  var dataEl = document.getElementById('offline-data');
  var data = JSON.parse(dataEl.textContent);

  var SR = data.sr;
  var LEAD_N = data.leadN;
  var BODY_N = data.bodyN;
  var POS_N = data.posN;
  var POS_BYTES = POS_N * 4; // 每槽 Float32 解码字节
  var TWO_PI = 2 * Math.PI;
  var CAPTIONS = ['连奏', '轻收', '保持', '点奏'];
  var MEMORY_LIMIT = 240 * 1024;

  // ---------- 音频模型（与 src/offline/audio-model.mjs 同公式） ----------
  function pitchFrequency(p) { return 440 * Math.pow(2, (p - 9) / 12); }
  function barAmplitude(bar) { return 7500 + 300 * (bar % 7); }
  function noteEnvelope(j, noteLen) {
    if (j === 0) return 0;
    if (j <= 89) return j / 90;
    if (j <= noteLen - 271) return 1;
    if (j <= noteLen - 91) return (noteLen - 91 - j) / 180;
    return 0;
  }

  // 预备拍模板：base64(int16 小端) -> Int16Array（每个 79 样本，每遍 8 个）。
  // 延迟到首次发声前解码，让冷开关键路径只做首谱绘制。
  var clickTemplates = { 1: null, 2: null };
  var clickBytes = 0;
  var LEAD_STARTS = { 1: [241, 2201], 2: [1081] };

  function decodeClickTemplates() {
    if (clickTemplates[1]) return;
    [1, 2].forEach(function (pass) {
      var list = [];
      data.clicks[pass].forEach(function (b64) {
        var bin = atob(b64);
        var bytes = new Uint8Array(bin.length);
        for (var k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
        list.push(new Int16Array(bytes.buffer));
        account(bytes.byteLength);
        clickBytes += bytes.byteLength;
      });
      clickTemplates[pass] = list;
    });
  }

  // ---------- 解码样本内存台账（显式高水位，GC 前也可核） ----------
  var decodedCurrent = 0;
  var decodedPeak = 0;
  function account(delta) {
    decodedCurrent += delta;
    if (decodedCurrent > decodedPeak) decodedPeak = decodedCurrent;
  }

  /** 把一个演奏位置的 28,000 个样本直接写入 AudioBuffer 声道（不留中间副本）。 */
  function renderInto(channel, index) {
    var entry = data.entries[index];
    var bar = entry[0];
    var pass = entry[1];
    var scoreRow = null;
    for (var s = 0; s < data.score.length; s += 1) {
      if (data.score[s][0] === bar) { scoreRow = data.score[s]; break; }
    }
    var notes = scoreRow[2];

    // 预备拍：先全零（createBuffer 已零填充），再按遍次布局放入节拍音模板。
    var leadStarts = LEAD_STARTS[pass];
    for (var g = 0; g < leadStarts.length; g += 1) {
      for (var t = 0; t < 8; t += 1) {
        var at = leadStarts[g] + t * 80;
        var tpl = clickTemplates[pass][t];
        for (var k = 0; k < 79; k += 1) channel[at + k] = tpl[k] / 32768;
      }
    }

    // 正文：逐音、逐样本按原始 int16 口径合成。
    var amp = barAmplitude(bar);
    var noteLen = BODY_N / notes.length;
    var cursor = LEAD_N;
    for (var q = 0; q < notes.length; q += 1) {
      var f = pitchFrequency(notes[q]);
      var w = TWO_PI * f / SR;
      var w2 = 2 * w;
      for (var j = 0; j < noteLen; j += 1) {
        var tone = Math.sin(w * j) + 0.13 * Math.sin(w2 * j);
        var intSample = Math.round(noteEnvelope(j, noteLen) * amp * tone);
        channel[cursor] = intSample / 32768;
        cursor += 1;
      }
    }
  }

  // ---------- DOM ----------
  var main = document.createElement('main');
  main.id = 'practice';
  main.innerHTML =
    '<h1>离线练习页 <span id="title"></span></h1>' +
    '<div id="pos-line"><output id="pos-counter"></output>' +
    '<output id="pos-id"></output></div>' +
    '<section id="score-card">' +
    '<b id="score-title"></b>' +
    '<span id="score-caption"></span>' +
    '<div id="staff"></div>' +
    '<p id="score-notes"></p>' +
    '</section>' +
    '<nav id="controls">' +
    '<button id="prev" type="button">上一处</button>' +
    '<button id="next" type="button">下一处</button>' +
    '<button id="preview" type="button">试听当前一处</button>' +
    '<button id="chain" type="button">从当前处起连练三处</button>' +
    '</nav>' +
    '<p id="status" role="status"></p>';
  document.body.appendChild(main);
  document.getElementById('title').textContent = data.title;

  var N = data.entries.length;
  var current = 0;
  var staffEl = document.getElementById('staff');
  var titleEl = document.getElementById('score-title');
  var captionEl = document.getElementById('score-caption');
  var notesEl = document.getElementById('score-notes');
  var counterEl = document.getElementById('pos-counter');
  var posIdEl = document.getElementById('pos-id');
  var prevBtn = document.getElementById('prev');
  var nextBtn = document.getElementById('next');
  var previewBtn = document.getElementById('preview');
  var chainBtn = document.getElementById('chain');
  var statusEl = document.getElementById('status');

  function scoreRowOf(bar) {
    for (var i = 0; i < data.score.length; i += 1) {
      if (data.score[i][0] === bar) return data.score[i];
    }
    return null;
  }

  /** 直接同步刷新谱面 DOM（无框架，一次布局内完成）。 */
  function paint(index) {
    var entry = data.entries[index];
    var row = scoreRowOf(entry[0]);
    titleEl.textContent = '第 ' + entry[0] + ' 小节 / 第 ' + entry[1] + ' 遍';
    captionEl.textContent = CAPTIONS[row[1]];
    counterEl.textContent = (index + 1) + ' / ' + N;
    posIdEl.textContent = '位置序号 ' + (index + 1);
    staffEl.innerHTML = '';
    var pitches = row[2];
    for (var i = 0; i < pitches.length; i += 1) {
      var dot = document.createElement('i');
      dot.className = 'note';
      dot.dataset.pitch = String(pitches[i]);
      dot.style.left = 7 + 8 * i + 'px';
      dot.style.top = 44 - 3 * pitches[i] + 'px';
      staffEl.appendChild(dot);
    }
    notesEl.textContent = '真实音符（音高 0–11）：' + pitches.join('，');
    prevBtn.disabled = index === 0;
    nextBtn.disabled = index === N - 1;
    main.dataset.bar = String(entry[0]);
    main.dataset.pass = String(entry[1]);
    main.dataset.index = String(index);
  }

  // ---------- 音频调度 ----------
  var ctx = null;
  var generation = 0;
  var timers = [];
  var events = [];
  var scheduled = [];

  // 两个解码槽位：{index, buffer, source|null}。任何时刻至多两个在留缓冲。
  var slots = [null, null];

  function recordEvent(kind, detail) {
    events.push({ kind: kind, at: performance.now(), detail: detail || {} });
  }

  function ensureContext() {
    decodeClickTemplates();
    if (!ctx) ctx = new AudioContext({ sampleRate: SR });
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function disposeSlot(slot) {
    if (!slot) return;
    if (slot.source) {
      try { slot.source.onended = null; slot.source.stop(); } catch (e) { /* 已停止 */ }
      try { slot.source.disconnect(); } catch (e2) { /* 无连接 */ }
      slot.source = null;
    }
    slot.buffer = null;
    slot.index = null;
    account(-POS_BYTES);
  }

  function findSlotFor(index) {
    // 已有同位置缓冲直接复用。
    for (var i = 0; i < slots.length; i += 1) {
      if (slots[i] && slots[i].index === index) return slots[i];
    }
    // 优先空槽；否则回收一个没有在播源的槽位（先释放后申请，避免三缓冲并存）。
    var empty = -1;
    for (var e = 0; e < slots.length; e += 1) {
      if (!slots[e]) { empty = e; break; }
    }
    if (empty >= 0) {
      slots[empty] = { index: null, buffer: null, source: null };
      return slots[empty];
    }
    for (var r = 0; r < slots.length; r += 1) {
      if (!slots[r].source) { disposeSlot(slots[r]); return slots[r]; }
    }
    throw new Error('没有可回收的解码槽位');
  }

  function bufferFor(index) {
    for (var i = 0; i < slots.length; i += 1) {
      if (slots[i] && slots[i].index === index) return slots[i].buffer;
    }
    var slot = findSlotFor(index);
    var audio = ctx.createBuffer(1, POS_N, SR); // 申请瞬间旧槽已记账释放
    account(POS_BYTES);
    renderInto(audio.getChannelData(0), index);
    slot.index = index;
    slot.buffer = audio;
    return audio;
  }

  function clearTimers() {
    while (timers.length) clearTimeout(timers.pop());
  }

  /** 使全部在途指令失效：旧源立即静音，旧唤醒全部撤销，槽位全部回收。 */
  function cancel(reason) {
    generation += 1;
    clearTimers();
    disposeSlot(slots[0]);
    disposeSlot(slots[1]);
    slots = [null, null];
    recordEvent('cancel', { reason: reason });
  }

  /**
   * 安排谱面在发声起点同步切换：轮询 contextTime，未到点绝不换画，
   * 到点后一次 tick（≤30ms）内绘制。
   */
  function armDisplayFlip(index, onsetCtxTime, gen) {
    function check() {
      if (gen !== generation) return; // 已被新指令取代
      var dtMs = (onsetCtxTime - ctx.currentTime) * 1000;
      if (dtMs <= 0) {
        paint(index);
        recordEvent('display-flip', {
          index: index,
          bar: data.entries[index][0],
          pass: data.entries[index][1],
          domAt: performance.now(),
          onsetCtxTime: onsetCtxTime,
          lateMs: Math.max(0, (ctx.currentTime - onsetCtxTime) * 1000),
        });
        return;
      }
      timers.push(setTimeout(check, Math.min(30, dtMs)));
    }
    timers.push(setTimeout(check, 0));
  }

  function scheduleBuffer(index, buffer, startCtxTime, gen, kind, onEnded) {
    var src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.start(startCtxTime);
    var slot = null;
    for (var i = 0; i < slots.length; i += 1) {
      if (slots[i] && slots[i].index === index) { slot = slots[i]; break; }
    }
    if (slot) slot.source = src;
    var record = {
      index: index,
      bar: data.entries[index][0],
      pass: data.entries[index][1],
      kind: kind,
      gen: gen,
      startCtxTime: startCtxTime,
      endCtxTime: startCtxTime + POS_N / SR,
      frames: POS_N,
    };
    scheduled.push(record);
    armDisplayFlip(index, startCtxTime, gen);
    src.onended = function () {
      if (slot) slot.source = null;
      if (gen !== generation) return;
      if (onEnded) onEnded(record);
    };
    return record;
  }

  /** 先同步完成解码渲染，再按“渲染完成时刻 + 安全量”排定发声，保证首声等待可核。 */
  function planOnset() {
    return ctx.currentTime + 0.02;
  }

  function commandPreview() {
    var ac = ensureContext();
    cancel('preview');
    var gen = generation;
    var cmdAt = performance.now();
    var buffer = bufferFor(current); // 同步渲染先行
    var t0 = planOnset();
    recordEvent('command', {
      type: 'preview',
      index: current,
      cmdAt: cmdAt,
      onsetCtxTime: t0,
      ctxTimeAtCmd: ac.currentTime,
      latencyMs: (t0 - ac.currentTime) * 1000,
      renderMs: performance.now() - cmdAt,
    });
    scheduleBuffer(current, buffer, t0, gen, 'preview', function () {
      recordEvent('ended', { index: current });
      statusEl.textContent = '试听结束：第 ' + data.entries[current][0] + ' 小节';
    });
    statusEl.textContent = '试听中：第 ' + data.entries[current][0] + ' 小节';
  }

  function commandChain() {
    var ac = ensureContext();
    cancel('chain');
    var gen = generation;
    var first = current;
    var last = Math.min(N - 1, first + 2); // 连练三处，到文件结尾停止
    var span = last - first + 1;
    var cmdAt = performance.now();
    // 先渲染前两处（恰好两个槽位），渲染完成后再统一排定时间线。
    var buf0 = bufferFor(first);
    var buf1 = span >= 2 ? bufferFor(first + 1) : null;
    var t0 = planOnset();
    recordEvent('command', {
      type: 'chain',
      index: first,
      span: span,
      cmdAt: cmdAt,
      onsetCtxTime: t0,
      ctxTimeAtCmd: ac.currentTime,
      latencyMs: (t0 - ac.currentTime) * 1000,
      renderMs: performance.now() - cmdAt,
    });
    scheduleBuffer(first, buf0, t0, gen, 'chain', function () {
      if (gen !== generation) return;
      if (span === 3) {
        // 第一处源已结束：其槽位无在播源，回收给第三处；第二处仍在播。
        var buf2 = bufferFor(first + 2);
        scheduleBuffer(first + 2, buf2, t0 + 2 * (POS_N / SR), gen, 'chain', function () {
          recordEvent('chain-done', { index: first + 2 });
          statusEl.textContent = '连练结束：第 ' + data.entries[first + 2][0] + ' 小节（共三处）';
        });
      }
    });
    if (span >= 2) {
      scheduleBuffer(first + 1, buf1, t0 + POS_N / SR, gen, 'chain', function () {
        if (gen !== generation) return;
        if (span < 3) {
          recordEvent('chain-done', { index: last });
          statusEl.textContent = '连练结束：已到文件结尾（共 ' + span + ' 处）';
        }
      });
    }
    statusEl.textContent = '连练中（' + span + ' 处）…';
  }

  function move(delta) {
    var next = Math.max(0, Math.min(N - 1, current + delta));
    cancel(delta < 0 ? 'prev' : 'next');
    if (next === current) { paint(current); return; }
    current = next;
    paint(current);
    recordEvent('move', { index: current });
    statusEl.textContent = '已切换到第 ' + data.entries[current][0] +
      ' 小节 / 第 ' + data.entries[current][1] + ' 遍';
  }

  prevBtn.addEventListener('click', function () { move(-1); });
  nextBtn.addEventListener('click', function () { move(1); });
  previewBtn.addEventListener('click', commandPreview);
  chainBtn.addEventListener('click', commandChain);

  // 冷开即画第一处谱面（脚本内联、无网络、无框架）。
  paint(0);
  recordEvent('open', { at: performance.now() });

  // ---------- 验收接口 ----------
  window.__offline = {
    data: data,
    paint: paint,
    events: events,
    scheduled: scheduled,
    memoryLimit: MEMORY_LIMIT,
    state: function () {
      return {
        index: current,
        bar: data.entries[current][0],
        pass: data.entries[current][1],
        ctxSampleRate: ctx ? ctx.sampleRate : null,
        decodedCurrent: decodedCurrent,
        decodedPeak: decodedPeak,
        clickBytes: clickBytes,
        slotBytes: POS_BYTES,
        slots: slots.map(function (s) { return s ? s.index : null; }),
        generation: generation,
        positionCount: N,
      };
    },
    preview: commandPreview,
    chain: commandChain,
    prev: function () { move(-1); },
    next: function () { move(1); },
  };
})();
