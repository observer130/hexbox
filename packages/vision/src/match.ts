/**
 * 英雄头像模板匹配
 *
 * 为什么不用 OCR：英雄卡片上的名字是**美术字体**，中文识别不可靠；
 * 而头像是固定尺寸的方形图像，做模板匹配稳定得多。
 *
 * 算法：缩放到统一尺寸 → 转灰度 → 归一化 → 比 L1 距离。
 *
 * 该算法刻意保持简单：
 *   - 不引入图像处理依赖（本项目目前零外部运行时依赖）
 *   - 纯函数、可单测
 *   - 阈值保守：**宁可识别不出，也不给出错的英雄**
 */

import type { Bitmap, Rect } from './types.ts';

/** 一个英雄的头像模板（灰度、已缩放到统一尺寸）。 */
export interface PortraitTemplate {
  readonly championId: number;
  /** 边长（正方形）。 */
  readonly size: number;
  /** 灰度值，长度 = size * size，取值 0..255。 */
  readonly gray: Uint8Array;
  /**
   * 可选：英雄名。同一英雄在模板包里可能出现多次（基础 ID 与 60000 段变体 ID
   * 同时存在、或多套皮肤头像）—— 这些模板属于**同一个英雄**，不能当作彼此
   * 的竞争候选。提供名字后，区分度只与**其他英雄**比较。
   * 缺省时按 championId 分组（保持旧行为）。
   */
  readonly name?: string;
  /**
   * 可选：英雄别名（模板包里的 `alias`，如 `Annie` / `Jade_Annie`）。
   * 比本地化 `name` 更稳定：改名后的旧皮肤模板（如 60003 哨兵之殇 /
   * Jade_Galio 与 3 正义巨像 / Galio）也属于同一英雄。提供 alias 时优先按
   * 它分组（去掉 `Jade_` 前缀）；缺省回退 `name` / championId。
   */
  readonly alias?: string;
}

/** 匹配结果。 */
export interface MatchCandidate {
  readonly championId: number;
  /** 相似度 0..1（1 = 完全一致）。 */
  readonly score: number;
}

/**
 * 从位图取子矩形 → **原始分辨率**灰度矩阵（不做缩放）。
 *
 * 与 `extractGray(outSize)` 的区别：OCR 名字带需要原始长宽比
 * （名字宽度随字数变化，强行正方形会破坏字形），由调用方自行降采样。
 */
export function extractGrayRaw(
  bmp: Bitmap,
  rect: Rect,
): { gray: Uint8Array; width: number; height: number } | null {
  const x0 = Math.round(rect.x * bmp.width);
  const y0 = Math.round(rect.y * bmp.height);
  const w = Math.round(rect.w * bmp.width);
  const h = Math.round(rect.h * bmp.height);
  if (w <= 0 || h <= 0 || x0 < 0 || y0 < 0) return null;
  if (x0 + w > bmp.width || y0 + h > bmp.height) return null;

  const gray = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * bmp.width + (x0 + x)) * 4;
      gray[y * w + x] = Math.round(
        0.299 * bmp.data[i]! + 0.587 * bmp.data[i + 1]! + 0.114 * bmp.data[i + 2]!,
      );
    }
  }
  return { gray, width: w, height: h };
}

/** 从位图取子矩形 → 灰度数组（含面积平均降采样）。 */
export function extractGray(
  bmp: Bitmap,
  rect: Rect,
  outSize: number,
): Uint8Array | null {  // 归一化矩形 → 像素范围
  const x0 = Math.round(rect.x * bmp.width);
  const y0 = Math.round(rect.y * bmp.height);
  const w = Math.round(rect.w * bmp.width);
  const h = Math.round(rect.h * bmp.height);
  if (w <= 0 || h <= 0 || x0 < 0 || y0 < 0) return null;
  if (x0 + w > bmp.width || y0 + h > bmp.height) return null;

  const out = new Uint8Array(outSize * outSize);
  for (let oy = 0; oy < outSize; oy++) {
    const sy0 = y0 + Math.floor((oy * h) / outSize);
    const sy1 = Math.max(sy0 + 1, y0 + Math.floor(((oy + 1) * h) / outSize));
    for (let ox = 0; ox < outSize; ox++) {
      const sx0 = x0 + Math.floor((ox * w) / outSize);
      const sx1 = Math.max(sx0 + 1, x0 + Math.floor(((ox + 1) * w) / outSize));

      // 面积平均：比最近邻抗噪，且实现简单
      let sum = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1 && sy < bmp.height; sy++) {
        for (let sx = sx0; sx < sx1 && sx < bmp.width; sx++) {
          const i = (sy * bmp.width + sx) * 4;
          const r = bmp.data[i]!;
          const g = bmp.data[i + 1]!;
          const b = bmp.data[i + 2]!;
          // Rec.601 亮度
          sum += 0.299 * r + 0.587 * g + 0.114 * b;
          n++;
        }
      }
      out[oy * outSize + ox] = n > 0 ? Math.round(sum / n) : 0;
    }
  }
  return out;
}

/**
 * 从位图取子矩形 → RGBA 数组（面积平均降采样）。
 *
 * 与 `extractGray` 同一套降采样逻辑，额外保留颜色通道 ——
 * 占用检测需要**色度**信息（空槽是纯色、头像有颜色变化），
 * 而灰度会把彩色内容压平（真机实测：暗色头像的灰度 std 可能很低）。
 */
export function extractRgb(
  bmp: Bitmap,
  rect: Rect,
  outSize: number,
): Uint8ClampedArray | null {
  const x0 = Math.round(rect.x * bmp.width);
  const y0 = Math.round(rect.y * bmp.height);
  const w = Math.round(rect.w * bmp.width);
  const h = Math.round(rect.h * bmp.height);
  if (w <= 0 || h <= 0 || x0 < 0 || y0 < 0) return null;
  if (x0 + w > bmp.width || y0 + h > bmp.height) return null;

  const out = new Uint8ClampedArray(outSize * outSize * 4);
  for (let oy = 0; oy < outSize; oy++) {
    const sy0 = y0 + Math.floor((oy * h) / outSize);
    const sy1 = Math.max(sy0 + 1, y0 + Math.floor(((oy + 1) * h) / outSize));
    for (let ox = 0; ox < outSize; ox++) {
      const sx0 = x0 + Math.floor((ox * w) / outSize);
      const sx1 = Math.max(sx0 + 1, x0 + Math.floor(((ox + 1) * w) / outSize));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1 && sy < bmp.height; sy++) {
        for (let sx = sx0; sx < sx1 && sx < bmp.width; sx++) {
          const i = (sy * bmp.width + sx) * 4;
          r += bmp.data[i]!;
          g += bmp.data[i + 1]!;
          b += bmp.data[i + 2]!;
          n++;
        }
      }
      const di = (oy * outSize + ox) * 4;
      if (n > 0) {
        out[di] = Math.round(r / n);
        out[di + 1] = Math.round(g / n);
        out[di + 2] = Math.round(b / n);
      }
      out[di + 3] = 255;
    }
  }
  return out;
}

/**
 * 归一化灰度（减去均值、除以标准差）。
 *
 * 必要性：游戏内头像受**亮度/色调/技能特效**影响，
 * 原图直接比较会被整体亮度差主导。归一化后只比「结构」，
 * 对亮度变化鲁棒。
 */
export function normalizeGray(gray: Uint8Array): Float32Array {
  const n = gray.length;
  const out = new Float32Array(n);
  if (n === 0) return out;

  let mean = 0;
  for (let i = 0; i < n; i++) mean += gray[i]!;
  mean /= n;

  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = gray[i]! - mean;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / n);
  if (std < 1e-6) {
    // 纯色图：无结构可比
    return out;
  }
  for (let i = 0; i < n; i++) out[i] = (gray[i]! - mean) / std;
  return out;
}

/**
 * 相似度：归一化互相关（NCC 的简化形式）。
 *
 * 输入须为 `normalizeGray` 的输出；返回 -1..1，映射到 0..1。
 */
export function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  // a、b 已各自标准化到 std=1，故点积 / n 即相关系数
  const r = dot / a.length;
  return (r + 1) / 2;
}

/** 预处理后的模板（归一化结果缓存在外，避免每次重算）。 */
export interface PreparedTemplate {
  readonly championId: number;
  readonly norm: Float32Array;
  /**
   * 同英雄分组键（`prepareTemplates` 写入；缺省回退 `id:<championId>`）。
   * 见 `PortraitTemplate.name` 的说明。
   */
  readonly group?: string;
}

/**
 * 模板属于哪个英雄（分组键）。
 *
 * 真实模板包（2026-12-25，261 个模板）里有 8 个英雄同时带基础 ID 与 60000 段
 * 变体 ID 的**同分**模板（如 60 / 60060 蜘蛛女皇、89 / 60089 曙光女神）。
 * 若把它们当成两个不同英雄，NCC 分差恒为 0 < minMargin，「区分度不足」会把
 * 这些英雄的顶栏标签永远拒掉。分组后它们不再互为「第二名」。
 *
 * 分组优先用 alias（去掉 `Jade_` 前缀）：同一英雄的基础模板与变体模板
 * 即使显示名被改过（60003 哨兵之殇 vs 3 正义巨像）也是同一组。
 * 没有 alias 时回退到本地化 name，再回退 championId（保持旧行为）。
 */
function groupKeyOf(championId: number, name?: string, alias?: string): string {
  const aliasKey = alias?.trim().toLowerCase().replace(/^jade_/, '');
  if (aliasKey) return `alias:${aliasKey}`;
  const nameKey = name?.trim().toLowerCase();
  return nameKey ? `name:${nameKey}` : `id:${championId}`;
}

/** 取模板的分组键（未写入 group 的历史/测试模板回退 championId）。 */
export function templateGroupOf(template: Pick<PreparedTemplate, 'championId' | 'group'>): string {
  return template.group ?? `id:${template.championId}`;
}

/** 批量预处理模板。 */
export function prepareTemplates(
  templates: readonly PortraitTemplate[],
): PreparedTemplate[] {
  return templates.map((t) => {
    const name = t.name?.trim();
    const alias = t.alias?.trim();
    return {
      championId: t.championId,
      norm: normalizeGray(t.gray),
      ...(name || alias ? { group: groupKeyOf(t.championId, name, alias) } : {}),
    };
  });
}

/**
 * 在模板库中找最相似的英雄。
 *
 * @returns 最佳候选；若最佳得分低于 `minScore` 则返回 null
 *          （**宁可识别不出，也不给错英雄**）
 *
 * ⚠️ 阈值依据（2026-09-27 真机实测，勿凭感觉调低）：
 *   游戏内选人卡片的立绘是**实时渲染**，与官方静态头像构图差异大，
 *   真实冠军的灰度模板得分仅 ~0.53，而**错误冠军可达 0.77+**
 *   （两次真机验证：Quinn 排 179 名/0.528，错误匹配 0.776）。
 *   因此默认阈值必须高到足以拒绝这类假阳性 —— 0.85 之下
 *   一律不认定。识别的可用性待模板源换成游戏内 UI 资源后再评估。
 */
export function matchChampion(
  gray: Uint8Array,
  templates: readonly PreparedTemplate[],
  options: { readonly minScore?: number } = {},
): MatchCandidate | null {
  const minScore = options.minScore ?? 0.85;
  if (templates.length === 0) return null;

  const q = normalizeGray(gray);
  let best: MatchCandidate | null = null;

  for (const t of templates) {
    if (t.norm.length !== q.length) continue;
    const score = similarity(q, t.norm);
    if (!best || score > best.score) {
      best = { championId: t.championId, score };
    }
  }

  if (!best || best.score < minScore) return null;
  return best;
}

/** 带分组归属的候选得分。 */
export interface ScoredTemplateCandidate extends MatchCandidate {
  /** 同英雄分组键（见 `templateGroupOf`）。 */
  readonly group: string;
}

/**
 * 给一个查询向量对模板库打分，按得分降序（稳定排序）。
 * 长度不一致的模板跳过（旧行为）。
 */
export function scoreTemplates(
  query: Float32Array,
  templates: readonly PreparedTemplate[],
): ScoredTemplateCandidate[] {
  const scored: ScoredTemplateCandidate[] = [];
  for (const t of templates) {
    if (t.norm.length !== query.length) continue;
    scored.push({
      championId: t.championId,
      score: similarity(query, t.norm),
      group: templateGroupOf(t),
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * 区分度校验的「第二名」：**来自其他英雄分组**的最高分。
 *
 * 同一英雄的模板（基础 / 变体 ID、多皮肤）同分不是竞争；把它们算进 margin
 * 会把真实可认的英雄永久判成「区分度不足」（宁漏勿错被误伤）。
 */
export function runnerUpFromOtherGroup(
  scored: readonly ScoredTemplateCandidate[],
): ScoredTemplateCandidate | undefined {
  const first = scored[0];
  if (!first) return undefined;
  return scored.find((c) => c.group !== first.group);
}

/**
 * 带**区分度**校验的匹配。
 *
 * 仅看最高分不够：若前两名得分接近，说明图像区分度低
 * （可能是加载中/被特效遮挡），此时也应拒绝。
 * 「前两名」只指**不同英雄**：同一英雄的重复模板不参与 margin 比较。
 *
 * @param minScore 最低相似度（默认 0.85,真机实测依据见 matchChampion）
 * @param minMargin 第一名与其他英雄最高分的最小分差（默认 0.10）
 */
export function matchChampionCareful(
  gray: Uint8Array,
  templates: readonly PreparedTemplate[],
  options: { readonly minScore?: number; readonly minMargin?: number } = {},
): MatchCandidate | null {
  const minScore = options.minScore ?? 0.85;
  const minMargin = options.minMargin ?? 0.10;
  if (templates.length === 0) return null;

  const q = normalizeGray(gray);
  const scored = scoreTemplates(q, templates);
  if (scored.length === 0) return null;

  const first = scored[0]!;
  const second = runnerUpFromOtherGroup(scored);

  if (first.score < minScore) return null;
  if (second && first.score - second.score < minMargin) return null; // 区分度不足
  return { championId: first.championId, score: first.score };
}
