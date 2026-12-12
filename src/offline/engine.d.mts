/** engine.mjs 的 TypeScript 类型声明（实现为纯 JS，供 Node 与浏览器共用）。 */

export interface PerformanceEntry {
  bar: number;
  pass: 1 | 2;
}

export interface OfflineSelection {
  startBar: number;
  count: number;
}

export interface OfflinePayload {
  v: number;
  title: string;
  sr: number;
  leadN: number;
  bodyN: number;
  posN: number;
  score: number[][][];
  entries: [number, number][];
  clicks: Record<number, string[]>;
}

export const PERFORMANCE_ORDER: PerformanceEntry[];
export const TOTAL_POSITIONS: number;
export const SAMPLE_RATE: number;
export const LEAD_SAMPLES: number;
export const BODY_SAMPLES: number;
export const POSITION_SAMPLES: number;
export const LEAD_LAYOUT: Record<1 | 2, { starts: number[] }>;

export function selectEntries(startBar: number, count: number): PerformanceEntry[];
export const OFFLINE_STYLE: string;
export function buildPayload(
  scoreRows: number[][][],
  lead1Bytes: Uint8Array,
  lead2Bytes: Uint8Array,
  selection: OfflineSelection,
): OfflinePayload;
export function assembleOfflinePage(payload: OfflinePayload, runtimeSource: string): string;
