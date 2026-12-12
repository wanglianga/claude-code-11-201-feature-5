/**
 * 离线练习下载工作台（谱台联网入口的离线扩展）：
 * 选择纸谱小节与演奏位置数量，预览实际演奏顺序，下载可独立打开的单文件 HTML。
 * 与 Node 构建器共用 src/offline/engine.mjs，两条路径产物一致。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  PERFORMANCE_ORDER,
  TOTAL_POSITIONS,
  selectEntries,
  buildPayload,
  assembleOfflinePage,
} from './engine.mjs';
import runtimeSource from './player-runtime.js?raw';

const REHEARSAL_INFO_URL = `${import.meta.env.BASE_URL}scores/offline/rehearsal.json`;
const SCORE_URL = `${import.meta.env.BASE_URL}scores/A-frozen.json`;
const LEAD_URLS = {
  1: `${import.meta.env.BASE_URL}scores/offline/lead-1.pcm`,
  2: `${import.meta.env.BASE_URL}scores/offline/lead-2.pcm`,
};

interface DownloadInfo {
  fileName: string;
  size: number;
  url: string;
}

export default function OfflineWorkbench() {
  const [scoreRows, setScoreRows] = useState<number[][][] | null>(null);
  const [recordedBars, setRecordedBars] = useState<Set<number>>(new Set());
  const [leadBytes, setLeadBytes] = useState<Record<number, Uint8Array> | null>(null);
  const [loadError, setLoadError] = useState('');
  const [startBar, setStartBar] = useState(5);
  const [count, setCount] = useState(12);
  const [download, setDownload] = useState<DownloadInfo | null>(null);
  const [buildError, setBuildError] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch(SCORE_URL).then((r) => {
        if (!r.ok) throw new Error(`A 谱 HTTP ${r.status}`);
        return r.json() as Promise<number[][][]>;
      }),
      fetch(REHEARSAL_INFO_URL).then((r) => {
        if (!r.ok) throw new Error(`试听目录 HTTP ${r.status}`);
        return r.json() as Promise<{ body: Record<string, string> }>;
      }),
      Promise.all(
        ([1, 2] as const).map(async (pass) => {
          const res = await fetch(LEAD_URLS[pass]);
          if (!res.ok) throw new Error(`lead-${pass} HTTP ${res.status}`);
          const buf = new Uint8Array(await res.arrayBuffer());
          return [pass, buf] as const;
        }),
      ),
    ])
      .then(([rows, rehearsal, leads]) => {
        if (cancelled) return;
        setScoreRows(rows);
        setRecordedBars(new Set(Object.keys(rehearsal.body).map(Number)));
        setLeadBytes(Object.fromEntries(leads));
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : '资源加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const entries = useMemo(() => {
    try {
      return selectEntries(startBar, count);
    } catch {
      return [];
    }
  }, [startBar, count]);

  const missingBars = useMemo(
    () => [...new Set(entries.map((e) => e.bar))].filter((bar) => !recordedBars.has(bar)),
    [entries, recordedBars],
  );

  const ready = Boolean(scoreRows && leadBytes);

  function makeOfflinePage() {
    if (!scoreRows || !leadBytes) return;
    setBuildError('');
    try {
      const payload = buildPayload(scoreRows, leadBytes[1], leadBytes[2], { startBar, count });
      const html = assembleOfflinePage(payload, runtimeSource);
      if (download) URL.revokeObjectURL(download.url);
      const blob = new Blob([html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      const fileName = `A-${startBar}-${count}.html`;
      setDownload({ fileName, size: blob.size, url });
      // 用户手势内直接触发下载；链接同时保留，便于再次保存。
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err: unknown) {
      setBuildError(err instanceof Error ? err.message : '离线页生成失败');
    }
  }

  return (
    <main data-ready={ready ? 'offline' : ''}>
      <h1>离线练习下载工作台</h1>
      <p className="hint">
        演奏顺序固定为第 1–8 小节（第一遍）→ 第 5–8 小节（第二遍）→ 第 9–96 小节，
        共 {TOTAL_POSITIONS} 个演奏位置。下载从所选纸谱小节的首次演奏位置起，取指定数量的位置。
      </p>

      {loadError && <p className="error">资源加载失败：{loadError}</p>}

      <section className="form-row">
        <label className="ctl">
          起始纸谱小节
          <select
            value={startBar}
            disabled={!ready}
            onChange={(e) => setStartBar(Number(e.target.value))}
          >
            {Array.from({ length: 96 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                第 {n} 小节
              </option>
            ))}
          </select>
        </label>
        <label className="ctl">
          演奏位置数量
          <select value={count} disabled={!ready} onChange={(e) => setCount(Number(e.target.value))}>
            {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n} 处
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={!ready || missingBars.length > 0} onClick={makeOfflinePage}>
          制成离线练习页
        </button>
        {download && (
          <a id="download-link" href={download.url} download={download.fileName}>
            下载 {download.fileName}（{(download.size / 1024).toFixed(1)} KiB）
          </a>
        )}
      </section>

      {missingBars.length > 0 && (
        <p className="error" data-testid="missing-recordings">
          选段包含没有试听来样的小节：{missingBars.join('、')}，无法制成离线页。
        </p>
      )}
      {buildError && <p className="error">{buildError}</p>}

      <section>
        <h2>选段演奏顺序（{entries.length} 处）</h2>
        <ol className="entry-list">
          {entries.map((entry, i) => (
            <li key={`${entry.bar}-${entry.pass}-${i}`} data-bar={entry.bar} data-pass={entry.pass}>
              <span className="seq">{i + 1}</span>
              <span>
                第 {entry.bar} 小节 / 第 {entry.pass} 遍
              </span>
              {!recordedBars.has(entry.bar) && <span className="warn">无试听来样</span>}
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
