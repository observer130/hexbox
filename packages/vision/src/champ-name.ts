/**
 * 选人卡「英雄名」的**多候选**识别（纯函数，可单测）
 *
 * ── 为什么需要（真机 p1.log 的直接证据）────────────────────────────────
 *
 * 13 轮选人识别里只有 5 轮出 2 个标签、3 轮出 1 个，其余被拒，拒绝原因全是
 * `拒绝:分数不够(墨迹30%)` / `(墨迹52%)` / `(墨迹58%)` / `拒绝:无文字`。
 * 同一张卡的**边框判据全过**（卡片矩形本身是对的），名字却认不出 ——
 * 说明失败方向是"名字带裁得不够准"，不是"卡片位置错"：
 *
 *   · 纵向：名字带中心标定在卡高 0.856，但边框吸附会把整框拉高/压低几像素，
 *     而名字带高度只有 0.095 卡高 —— 偏 1% 卡高就把文字的上下切掉一部分，
 *     裁出的包围盒变扁 → 拉伸到 96×16 后字形被压 → Jaccard 掉到阈值以下；
 *   · 横向：0.78 卡宽的固定宽度会吃进卡面高光/描边，包围盒被撑宽 → 文字被压窄；
 *   · 自适应：真实文字行是一条**窄的水平墨迹带**，在卡片下三分之一里逐行量墨迹
 *     就能把它找出来，比任何固定常数都稳。
 *
 * ── 判据（**不放松**，宁漏勿错）──────────────────────────────────────
 *
 * 每个候选都走**与旧链路完全相同**的一步：
 * `extractNameStrip`（阈值 150、包围盒、96×16）→ `matchNameCareful`（0.4 / 0.015）。
 * 只接受**文字结构判据**通过的候选（见 `textStructure`：包围盒不触边、
 * 按列投影切成 2~9 个"字块"、平均字块宽 ≥8%、墨迹非空），因此全黑/纯噪声/
 * 纯色块不会被"多试几个裁剪"蒙出假命中。
 * 多个候选命中不同英雄时，仍要求最高分与**不同英雄**的次高分差 ≥ 0.015
 * （`pickBestChampNameHit`）—— 多候选只增加证据，不放宽并列判据。
 *
 * ⚠️ 本模块**不修改** `extractNameStrip` 的默认行为：局内海克斯名字 OCR
 * （`augment-ocr.ts`）复用同一个函数，新增参数全部是**可选**的。
 */

import { extractGrayRaw } from './match.ts';
import {
  NAME_STRIP,
  extractNameStrip,
  matchNameCareful,
  stretchBitsToGrid,
  type NameFingerprint,
} from './ocr.ts';
import type { Bitmap, Rect } from './types.ts';

/** 一个候选裁剪的命中结果。 */
export interface ChampNameRead {
  readonly championId: number;
  readonly name: string;
  readonly score: number;
  /** 与**同一裁剪内**不同英雄次高分的分差（`matchNameCareful` 口径）。 */
  readonly margin: number;
  /** 命中的候选裁剪标识（诊断用：`base` / `w0.72@y-0.01` / `行0@0.847`）。 */
  readonly candidate: string;
  /** 该候选拉伸位图的墨迹比例（0..1，与旧诊断的"墨迹"同口径）。 */
  readonly ink: number;
}

/** 一次多候选扫描的完整结果（`read` 为 null 时 `reason` 仍保持旧诊断措辞）。 */
export interface ChampNameScan {
  /** 最终结果；null = 这一张卡不画（宁漏勿错）。 */
  readonly read: ChampNameRead | null;
  /**
   * **基础候选**（旧单裁剪，NAME_STRIP 默认值）的墨迹比例。
   * null = 取样越界。诊断措辞与旧代码逐字一致（`无文字` / `分数不够(墨迹N%)`）。
   */
  readonly baseInk: number | null;
  /** 过了 `matchNameCareful` 阈值、进入 `hits` 的候选数（诊断用）。 */
  readonly tried: number;
  /** 所有过 `matchNameCareful` 的命中（按候选顺序，诊断/测试用）。 */
  readonly hits: readonly ChampNameRead[];
  /** 拒绝原因（空串 = 命中）：`取样越界` / `无文字` / `分数不够(墨迹N%)` / `名字库为空`。 */
  readonly reason: string;
}

/** 多候选参数（全部有默认值；默认 = 真机标定的候选集）。 */
export interface ChampNameOptions {
  /**
   * 卡片矩形所在坐标系 → 截屏的归一化映射。
   *
   * 选人卡矩形是**窗口归一化**；窗口快照形态下 region 是恒等 0,0,1,1，
   * 显示器快照形态下必须先经它映射到整幅位图（旧诊断脚本漏了这一步，
   * verify1/shot1 的傲之追猎者就是这么丢的）。
   */
  readonly region?: Rect;
  /** 最低分（默认 0.4，与 `matchNameCareful` 默认一致；**不许放松**）。 */
  readonly minScore?: number;
  /** 最低分差（默认 0.015；**不许放松**）。 */
  readonly minMargin?: number;
  /** 二值化阈值（默认 150，与 `extractNameStrip` 默认一致）。 */
  readonly threshold?: number;
  /** 比对网格宽（默认 96）。 */
  readonly gridWidth?: number;
  /** 比对网格高（默认 16）。 */
  readonly gridHeight?: number;
  /** 横向候选宽度（占卡宽；默认 0.78 / 0.72）。 */
  readonly widths?: readonly number[];
  /** 纵向候选偏移（占卡高；默认 0 / ±0.01 / ±0.02）。 */
  readonly yOffsets?: readonly number[];
  /** 是否加"按行墨迹找文字行"的自适应候选（默认 true）。 */
  readonly adaptive?: boolean;
}

/**
 * 候选与判据常数（导出便于诊断脚本/测试复用，不改行为）。
 *
 * 纵向 ±0.01/±0.02 卡高 ≈ 真机 1600×900 窗口上的 3.75/7.5 DIP：
 * 覆盖"边框吸附误差 + 标签缩放误差"实测的几像素级偏差；
 * 再大就会把卡片底边/相邻装饰吃进来（真机 0.02 卡高已能吃到底部高光）。
 * 横向 0.72 比 0.78 窄 0.06 卡宽（约 14 DIP）：用来躲开卡面两侧的高光，
 * 同时仍远大于名字本身（实测名字包围盒仅占卡宽 0.46~0.56）→ 不会切字。
 */
export const CHAMP_NAME_TUNING = {
  minScore: 0.4,
  minMargin: 0.015,
  threshold: 150,
  gridWidth: 96,
  gridHeight: 16,
  widths: [0.78, 0.72] as const,
  yOffsets: [0, -0.01, 0.01, -0.02, 0.02] as const,
  /** 自适应行定位的搜索带（卡片下部，避开卡片底边的高光）。 */
  searchTop: 0.64,
  searchBottom: 0.96,
  /** 自适应用的横向宽度（与 0.72 候选一致，避开两侧卡面高光）。 */
  adaptiveWidth: 0.72,
  /** 最多几个自适应候选（按与标定中心的距离取前 N）。 */
  maxAdaptiveCandidates: 2,
  /** 一行里至少这么多比例的像素亮着，才算"有墨迹"（2%：文字行远高于它）。 */
  rowInkMin: 0.02,
  /** 行间允许的空行数（抗锯齿把一条文字行切成几段时合并）。 */
  rowGapMax: 2,
  /** 文字行高度的合理范围（占卡高；真机实测包围盒 0.04~0.06）。 */
  minRunCardH: 0.02,
  maxRunCardH: 0.12,
  /** 自适应裁剪在文字行上下各留的余量系数（1.6 倍行高 = 两侧各 30%）。 */
  runPadding: 1.6,
  minAdaptiveStripH: 0.05,
  maxAdaptiveStripH: 0.11,
  /** 候选原始裁剪里至少 1% 像素亮着（否则根本没字）。 */
  minRawInk: 0.01,
  /** 拉伸位图里至少 5% 墨迹（旧诊断里 <5% 就是"无文字"）。 */
  minStripInk: 0.05,
  /**
   * 名字包围盒按列投影应切成几段"有字的列段"（= 汉字的笔画簇）。
   *
   * 真机 245 条名字指纹实测：**2~9 段**（最短的名字 2 段，最碎的 9 段）；
   * 纯噪声/色块要么 1 段（整块），要么碎成十几段。这条判据不依赖某个字体
   * 的上/下边缘形状（`不灭狂雷` 这类名字的顶行墨迹高达 81%，用"边缘稀疏"
   * 会把它整类误杀）。
   */
  minGlyphRuns: 2,
  maxGlyphRuns: 10,
  /** 每段"字块"的平均实际宽度至少占包围盒宽度的比例（真机最低 9.2%）。 */
  minMeanGlyphRun: 0.08,
  /** 包围盒至少占裁剪宽/高的比例（太小的"点"不是文字行）。 */
  minBoxWidth: 0.15,
  minBoxHeight: 0.12,
} as const;

const IDENTITY: Rect = { x: 0, y: 0, w: 1, h: 1 };

/** 名字带矩形（卡内归一化）：与旧 `vision-loop` 里那段逐字一致，只是参数化。 */
export function champNameStripRect(
  card: Rect,
  width: number = NAME_STRIP.width,
  yCenter: number = NAME_STRIP.yCenter,
  height: number = NAME_STRIP.height,
): Rect {
  const w = card.w * width;
  const h = card.h * height;
  return {
    x: card.x + (card.w - w) / 2,
    y: card.y + card.h * yCenter - h / 2,
    w,
    h,
  };
}

/** 卡内归一化 → 缩放到整幅位图（`region` 是游戏窗口在截屏里的归一化矩形）。 */
function toCaptureRect(r: Rect, region: Rect): Rect {
  return {
    x: region.x + r.x * region.w,
    y: region.y + r.y * region.h,
    w: r.w * region.w,
    h: r.h * region.h,
  };
}

/** 位图墨迹比例（1 的比例）。 */
function bitInk(strip: { bits: Uint8Array }): number {
  let n = 0;
  for (const bit of strip.bits) n += bit;
  return n / Math.max(1, strip.bits.length);
}

interface TextStructure {
  /** 亮像素比例（0..1）。 */
  readonly ink: number;
  readonly minX: number;
  readonly minY: number;
  readonly boxWidth: number;
  readonly boxHeight: number;
  /** 按列投影切出的"有字列段"数（中文名 2~9）。 */
  readonly glyphRuns: number;
  /** 每个列段的平均**实际宽度**（相对包围盒宽度）。 */
  readonly meanRunFrac: number;
}

/**
 * 文字结构判据：这一块像素**像不像一行紧致的字**。
 *
 * 为什么必须在匹配前加：多候选把"偶然撞上某个英雄名"的机会放大了 10 倍。
 * 全黑/纯噪声/大色块要么**包围盒顶到裁剪边界**，要么列投影只有 1 段/碎成十几段；
 * 真实中文名是"四周留白 + 2~9 个笔画簇"的窄条（245 条名字指纹实测：2~9 段、
 * 平均段宽 ≥9.2%）。判据只拒绝"根本不像文字"的裁剪，不做任何分数放宽。
 * ⚠️ 不能改用"上下边缘行稀疏"：`不灭狂雷` 的顶行墨迹实测 81%，那会误杀整类名字。
 */
function textStructure(
  gray: Uint8Array,
  width: number,
  height: number,
  threshold: number,
): TextStructure | null {
  if (width < 4 || height < 4) return null;
  let inkCount = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const off = y * width;
    for (let x = 0; x < width; x++) {
      if (gray[off + x]! >= threshold) {
        inkCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0 || minX < 1 || minY < 1 || maxX > width - 2 || maxY > height - 2) {
    return null;
  }
  const boxWidth = maxX - minX + 1;
  const boxHeight = maxY - minY + 1;
  // 列投影：一根列里超过 5% 的行有墨迹 = "有字列"；被空列隔开的连续段 = 一个笔画簇
  const columnLit = new Float64Array(boxWidth);
  for (let x = 0; x < boxWidth; x++) {
    let lit = 0;
    const col = minX + x;
    for (let y = minY; y <= maxY; y++) {
      if (gray[y * width + col]! >= threshold) lit++;
    }
    columnLit[x] = lit / boxHeight;
  }
  let glyphRuns = 0;
  let runWidth = 0;
  let runWidthSum = 0;
  for (let x = 0; x < boxWidth; x++) {
    if (columnLit[x]! > 0.05) {
      if (runWidth === 0) glyphRuns++;
      runWidth++;
    } else if (runWidth > 0) {
      runWidthSum += runWidth;
      runWidth = 0;
    }
  }
  if (runWidth > 0) runWidthSum += runWidth;
  return {
    ink: inkCount / (width * height),
    minX,
    minY,
    boxWidth,
    boxHeight,
    glyphRuns,
    meanRunFrac: glyphRuns > 0 ? runWidthSum / glyphRuns / boxWidth : 0,
  };
}

interface CandidateCrop {
  readonly id: string;
  readonly rect: Rect;
}

/** 按行墨迹在卡片下部找"真正的文字行"（自适应候选）。 */
function adaptiveCandidates(
  bmp: Bitmap,
  card: Rect,
  region: Rect,
  threshold: number,
): CandidateCrop[] {
  const t = CHAMP_NAME_TUNING;
  const bandCard: Rect = {
    x: card.x + (card.w * (1 - t.adaptiveWidth)) / 2,
    y: card.y + card.h * t.searchTop,
    w: card.w * t.adaptiveWidth,
    h: card.h * (t.searchBottom - t.searchTop),
  };
  const raw = extractGrayRaw(bmp, toCaptureRect(bandCard, region));
  if (!raw || raw.width < 4 || raw.height < 4) return [];

  const rowFrac = new Float64Array(raw.height);
  for (let y = 0; y < raw.height; y++) {
    let lit = 0;
    const off = y * raw.width;
    for (let x = 0; x < raw.width; x++) {
      if (raw.gray[off + x]! >= threshold) lit++;
    }
    rowFrac[y] = lit / raw.width;
  }
  // 3 行平滑：抗锯齿会让一条文字行的墨迹在相邻行间抖动
  const smooth = new Float64Array(raw.height);
  for (let y = 0; y < raw.height; y++) {
    const prev = y > 0 ? rowFrac[y - 1]! : 0;
    const next = y + 1 < raw.height ? rowFrac[y + 1]! : 0;
    smooth[y] = (prev + rowFrac[y]! + next) / 3;
  }

  interface Run {
    readonly start: number;
    readonly end: number;
    readonly ink: number;
  }
  const runs: Run[] = [];
  let start = -1;
  let last = -1;
  const flush = (): void => {
    if (start < 0) return;
    let ink = 0;
    for (let y = start; y <= last; y++) ink += rowFrac[y]!;
    runs.push({ start, end: last, ink });
    start = -1;
  };
  for (let y = 0; y < smooth.length; y++) {
    if (smooth[y]! < t.rowInkMin) continue;
    if (start < 0) {
      start = y;
      last = y;
    } else if (y - last - 1 <= t.rowGapMax) {
      last = y;
    } else {
      flush();
      start = y;
      last = y;
    }
  }
  flush();

  const bandH = card.h * (t.searchBottom - t.searchTop);
  const bandTop = card.y + card.h * t.searchTop;
  const candidates = runs
    .map((run) => {
      const runHCard = ((run.end - run.start + 1) / raw.height) * (t.searchBottom - t.searchTop);
      const centerPx = (run.start + run.end + 1) / 2;
      const centerCard = (bandTop + (centerPx / raw.height) * bandH - card.y) / card.h;
      const stripH = Math.min(
        t.maxAdaptiveStripH,
        Math.max(t.minAdaptiveStripH, runHCard * t.runPadding),
      );
      return { runHCard, centerCard, stripH, ink: run.ink };
    })
    .filter((c) => c.runHCard >= t.minRunCardH && c.runHCard <= t.maxRunCardH)
    // 离标定中心越近越可能是名字（别的墨迹带通常是卡面装饰）
    .sort(
      (a, b) =>
        Math.abs(a.centerCard - NAME_STRIP.yCenter) -
          Math.abs(b.centerCard - NAME_STRIP.yCenter) || b.ink - a.ink,
    )
    .slice(0, t.maxAdaptiveCandidates);

  return candidates.map((c, i) => ({
    id: `行${i}@${c.centerCard.toFixed(3)}`,
    rect: champNameStripRect(card, t.adaptiveWidth, c.centerCard, c.stripH),
  }));
}

/** 生成候选裁剪（顺序固定；同矩形去重）。 */
function buildCandidates(
  bmp: Bitmap,
  card: Rect,
  region: Rect,
  options: ChampNameOptions,
  threshold: number,
): CandidateCrop[] {
  const widths = options.widths ?? CHAMP_NAME_TUNING.widths;
  const yOffsets = options.yOffsets ?? CHAMP_NAME_TUNING.yOffsets;
  const out: CandidateCrop[] = [];
  const seen = new Set<string>();
  const push = (id: string, rect: Rect): void => {
    const key = `${rect.x.toFixed(5)}:${rect.y.toFixed(5)}:${rect.w.toFixed(5)}:${rect.h.toFixed(5)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id, rect });
  };
  for (const dy of yOffsets) {
    for (const width of widths) {
      const yCenter = NAME_STRIP.yCenter + dy;
      const isBase = dy === 0 && width === NAME_STRIP.width;
      const id = isBase
        ? 'base'
        : `w${width.toFixed(2)}${dy === 0 ? '' : `@y${dy > 0 ? '+' : ''}${dy.toFixed(2)}`}`;
      push(id, champNameStripRect(card, width, yCenter, NAME_STRIP.height));
    }
  }
  if (options.adaptive !== false) {
    for (const c of adaptiveCandidates(bmp, card, region, threshold)) push(c.id, c.rect);
  }
  return out;
}

/**
 * 从多个候选命中里挑最终结果（纯函数，便于单测"多候选不引入假阳性"）。
 *
 * 规则与 `matchNameCareful` 同源：取最高分；若最高分与**不同英雄**的次高分
 * 之差 < `minMargin`，说明两个裁剪指向不同英雄 —— 不猜，返回 null。
 * 同名的多条（同一英雄的变体 ID）自然合并，不会互相压分。
 */
export function pickBestChampNameHit(
  hits: readonly ChampNameRead[],
  minMargin: number = CHAMP_NAME_TUNING.minMargin,
): ChampNameRead | null {
  let best: ChampNameRead | null = null;
  let runnerUp = 0;
  for (const hit of hits) {
    if (!best || hit.score > best.score) {
      if (best && best.name !== hit.name) runnerUp = Math.max(runnerUp, best.score);
      best = hit;
    } else if (hit.name !== best.name) {
      runnerUp = Math.max(runnerUp, hit.score);
    }
  }
  if (!best) return null;
  return best.score - runnerUp >= minMargin ? best : null;
}

/**
 * 多候选扫描（诊断需要 `baseInk` / `hits` 时用它）。
 *
 * @param bmp 截屏位图（RGBA）
 * @param cardRect 卡片矩形（**窗口归一化**，与 `detectChampSelectCards` 同坐标系）
 * @param library 名字指纹库
 * @param options 可选：`region` 做窗口 → 截屏映射；阈值默认与旧链路一致
 */
export function scanChampChampionName(
  bmp: Bitmap,
  cardRect: Rect,
  library: readonly NameFingerprint[],
  options: ChampNameOptions = {},
): ChampNameScan {
  const t = CHAMP_NAME_TUNING;
  const minScore = options.minScore ?? t.minScore;
  const minMargin = options.minMargin ?? t.minMargin;
  const threshold = options.threshold ?? t.threshold;
  const gw = options.gridWidth ?? t.gridWidth;
  const gh = options.gridHeight ?? t.gridHeight;
  const region = options.region ?? IDENTITY;
  if (library.length === 0) {
    return { read: null, baseInk: null, tried: 0, hits: [], reason: '名字库为空' };
  }

  // 基础候选 = **旧单裁剪**：诊断的墨迹口径必须与旧日志逐字一致
  const baseRaw = extractGrayRaw(
    bmp,
    toCaptureRect(champNameStripRect(cardRect), region),
  );
  const baseStrip = baseRaw
    ? extractNameStrip(baseRaw.gray, baseRaw.width, baseRaw.height, {
        threshold,
        outWidth: gw,
        outHeight: gh,
      })
    : null;
  const baseInk = baseStrip ? bitInk(baseStrip) : null;

  // 库指纹只拉伸一次（stretchBitsToGrid 对已是网格尺寸的输入是恒等，
  // 所以与"每个候选都让 matchNameCareful 自己拉伸"结果完全相同）
  const gridLibrary = library.map((fp) => stretchBitsToGrid(fp, gw, gh));

  const hits: ChampNameRead[] = [];
  let tried = 0;
  /**
   * 命中缓存：键 = **文字包围盒在整幅位图里的像素坐标**。
   *
   * 不同的裁剪只要最终包围盒是同一块像素，`extractNameStrip` 的输出就逐位相同
   * → 匹配结果也必然相同。真机上 12 个候选里有 6~8 个落在同一块包围盒上
   * （上下/左右都还有留白），缓存把它们压成一次匹配（8ms/card → 目标 ~10ms）。
   */
  const matchCache = new Map<
    string,
    { readonly match: { championId: number; name: string; score: number; margin: number } | null; readonly ink: number }
  >();
  for (const candidate of buildCandidates(bmp, cardRect, region, options, threshold)) {
    const isBase = candidate.id === 'base';
    const capture = toCaptureRect(candidate.rect, region);
    const raw = isBase && baseRaw ? baseRaw : extractGrayRaw(bmp, capture);
    if (!raw) continue;
    const structure = textStructure(raw.gray, raw.width, raw.height, threshold);
    if (!structure) continue;
    if (structure.ink < t.minRawInk) continue;
    if (
      structure.boxWidth < raw.width * t.minBoxWidth ||
      structure.boxHeight < raw.height * t.minBoxHeight ||
      structure.glyphRuns < t.minGlyphRuns ||
      structure.glyphRuns > t.maxGlyphRuns ||
      structure.meanRunFrac < t.minMeanGlyphRun
    ) {
      continue;
    }
    const x0 = Math.round(capture.x * bmp.width);
    const y0 = Math.round(capture.y * bmp.height);
    const key = `${x0 + structure.minX},${y0 + structure.minY},${structure.boxWidth},${structure.boxHeight}`;
    const cached = matchCache.get(key);
    let matched: { championId: number; name: string; score: number; margin: number } | null;
    let ink: number;
    if (cached) {
      matched = cached.match;
      ink = cached.ink;
    } else {
      const strip =
        isBase && baseStrip
          ? baseStrip
          : extractNameStrip(raw.gray, raw.width, raw.height, {
              threshold,
              outWidth: gw,
              outHeight: gh,
            });
      ink = bitInk(strip);
      matched =
        ink < t.minStripInk
          ? null
          : matchNameCareful(strip, gridLibrary, {
              minScore,
              minMargin,
              gridWidth: gw,
              gridHeight: gh,
            });
      matchCache.set(key, { match: matched, ink });
    }
    if (!matched) continue;
    tried++;
    hits.push({ ...matched, candidate: candidate.id, ink });
  }

  const read = pickBestChampNameHit(hits, minMargin);
  const reason = read
    ? ''
    : baseInk === null
      ? '取样越界'
      : baseInk < 0.05
        ? '无文字'
        : `分数不够(墨迹${(baseInk * 100).toFixed(0)}%)`;
  return { read, baseInk, tried, hits, reason };
}

/**
 * 读一张选人卡的英雄名（**多候选**；认不出返回 null，绝不猜）。
 *
 * 等价于 `scanChampChampionName(...).read`；需要拒绝原因/候选诊断时用 scan。
 */
export function readChampChampionName(
  bmp: Bitmap,
  cardRect: Rect,
  library: readonly NameFingerprint[],
  options: ChampNameOptions = {},
): ChampNameRead | null {
  return scanChampChampionName(bmp, cardRect, library, options).read;
}
