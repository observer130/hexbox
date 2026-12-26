/**
 * 名字指纹库 / 头像模板的加载与回退（纯逻辑，Node 可单测；Electron 接线在 index.ts）。
 *
 * 为什么单独抽出来：`loadNameLibrary` 原来直接写在主进程里，没法在 CI 单测。
 * 这里只做「读模板包 → 解码 → 缺 names 时回退随包资源 → 转成 OCR 输入」，
 * 不 import Electron；真实路径解析与告警由 index.ts 负责，测试可直接用临时目录。
 *
 * 名字指纹来源优先级（与 `sync.ts` 的 `carryNames` 对齐）：
 *   1. 模板包自带 `names`（`pnpm templates` / 应用内同步已写回）
 *   2. `loadBundled` 返回的随包/仓库 `name-fingerprints.json`
 *   3. 都没有 → `namesSource: 'none'`（调用方负责只告警一次，不刷屏）
 */

import { readTemplates } from '@hexbox/data-store';
import type { NameFingerprintLoad, NameFingerprintTrial } from '@hexbox/data-cli';
import {
  base64ToBits,
  decodePack,
  denormalizeToGray,
  prepareTemplates,
  type NameEntry,
  type NameFingerprint,
  type PreparedTemplate,
} from '@hexbox/vision';

export type NameLibrarySource = 'templates' | 'bundled' | 'none';

export interface NameLibrarySnapshot {
  /** 原始名字指纹条目（日志里报数量；OCR 用转好的 `nameLibrary`）。 */
  readonly names: readonly NameEntry[];
  readonly nameLibrary: readonly NameFingerprint[];
  readonly portraits: readonly PreparedTemplate[];
  /** 被过滤掉的非法 championId 模板数量（保留既有日志字段）。 */
  readonly skipped: number;
  readonly namesSource: NameLibrarySource;
  /** 回退成功时实际命中的随包资源路径；未回退/失败为 null。 */
  readonly bundledPath: string | null;
  /** 只有回退时才会去尝试随包资源；这里是它试过的路径/错误。 */
  readonly bundledTried: readonly NameFingerprintTrial[];
}

/**
 * 读取并解码指定数据目录的模板包；没有模板包返回 null。
 * `loadBundled` 只在模板包 `names` 为空时调用（旧 names 永远优先，不覆盖）。
 */
export async function loadNameLibrarySnapshot(
  dataDir: string,
  loadBundled: () => Promise<NameFingerprintLoad>,
): Promise<NameLibrarySnapshot | null> {
  const encoded = await readTemplates(dataDir);
  if (!encoded) return null;

  const pack = decodePack(encoded);
  const embedded = pack.names ?? [];
  let names: readonly NameEntry[] = embedded;
  let namesSource: NameLibrarySource = embedded.length > 0 ? 'templates' : 'none';
  let bundledPath: string | null = null;
  let bundledTried: readonly NameFingerprintTrial[] = [];
  if (embedded.length === 0) {
    const bundled = await loadBundled();
    bundledTried = bundled.tried;
    if (bundled.found) {
      names = bundled.names;
      namesSource = 'bundled';
      bundledPath = bundled.path;
    }
  }

  const nameLibrary = names.map((n) => ({
    championId: n.championId,
    name: n.name,
    width: n.width,
    height: n.height,
    bits: base64ToBits(n.bits, n.width * n.height),
  }));
  // ⚠️ 只过滤 championId ≤ 0 的非法模板；60000+ 的变体条目必须保留（它们与真实英雄
  //    共用名字，第二阶段顶栏识别靠它们）。
  const realPortraits = pack.templates.filter((t) => t.championId > 0);
  const portraits = prepareTemplates(
    realPortraits.map((t) => ({
      championId: t.championId,
      size: t.size,
      gray: denormalizeToGray(t.norm, t.size),
      // 保留 name / alias：同一位英雄的基础/变体 ID 模板要靠它们归为同一组，
      // 区分度校验才不会把同分同脸的重复模板当成「另一个英雄」而误拒。
      name: t.name,
      alias: t.alias,
    })),
  );
  return {
    names,
    nameLibrary,
    portraits,
    skipped: pack.templates.length - realPortraits.length,
    namesSource,
    bundledPath,
    bundledTried,
  };
}
