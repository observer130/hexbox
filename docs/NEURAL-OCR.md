# 神经网络 OCR（局内海克斯名字）

> 2026-11-15 上线。替换/兜底关系：**神经网络为主，模板匹配仍是回退路径**。
> 历史算法（二值模板 Jaccard）见 `packages/vision/src/augment-ocr.ts`；本文只讲神经网络这一条。

## 为什么不是"完整 PaddleOCR 流程"

卡面名字的**几何已知**（`augmentNameBandRect` 直接裁名字带），而且名字是**闭集**
（`data/dataset.json` 的 239 个 hextech，另有实拍的 9 个「属性锻造器」碎片名只用于中性提示，不写入 dataset / 强度表 / 排名）。所以：

- 不跑检测/方向分类模型（PP-OCR 的 det/cls）：省 ~5MB 和一次检测抖动；
- 只跑 **PP-OCRv5 mobile 中文 recognizer**（ONNX，15.9MB）；
- 解码不是"识别成字符串再模糊匹配"，而是对 239 个海克斯候选名（外加 9 个属性锻造器白名单名）逐个算 **CTC 对数似然**，
  取最高分并检查与第二名的分差（`augment-ocr-neural.ts` 的 `resolveNeuralName`）。
  这样不会输出图鉴里不存在的名字，也天然把海克斯结果映射到 `augmentId`；锻造器只带
  `kind: 'stat-anvil'` 与 `augmentId: null`，渲染端用独立的中性标签，不冒充海克斯档位。

## 预处理（真机标定的关键）

游戏是**白字深底**，而 PaddleOCR 训练分布以深字浅底为主。直接送固定名字条只能到
21~22/24；改成下面这条后 24/24：

1. 名字带（卡宽 92%、卡高 10%，`augmentNameBandRect`）内按亮度 ≥150 找**文字包围盒**；
2. 横向留白 8%、纵向 35%，裁出；
3. **反相**（白字 → 深字，深底 → 浅底）；
4. 按宽高比缩放到高 48（最近邻，与标定脚本一致）；
5. 归一化到 `[-1, 1]`，复制成 3 通道（模型输入 BGR 语义，灰度三通道等价）。

模型输出是**每帧已 softmax 的概率**（实测每帧 sum≈1），不是 logits；
`ctcLogProbability()` 直接取 log 后做标准 CTC 前向，**不要再 softmax 一次**。

## 实测（2026-11-14 真机录制，24 个 open 卡位 / 2 场会话）

| 方案 | 正确 | 延迟（CPU） |
|---|---|---|
| 现有模板匹配 | 23/24 | ~11.4ms/卡 |
| PP-OCRv5 mobile 直接送固定名字条 | 21~22/24 | ~14ms/行 |
| **紧包围盒 + 反相 + CTC 闭集** | **24/24** | **~5.5ms/行** |

- 模型加载（懒加载）：CPU ~150ms（首次面板出现时一次）；三个卡位约 17ms + 预处理。
- **CUDA**：Windows 预编译 `onnxruntime-node` **没有 CUDA EP**（只有 Linux 预编译
  带 CUDA；Windows 可选 CPU / DirectML / 实验性 WebGPU）。本负载 3 条小文本行用
  CPU 已足够；RTX 4070 上 DirectML 实测平均 5.2ms vs CPU 6.7ms（320 宽 dummy），
  首次还要 ~1s，因此默认 CPU。`HEXBOX_OCR_EP=dml` 可显式启用 DirectML（失败自动回退 CPU）。
- 闭集默认阈值：`minScore=-3.0`、`minMargin=0.8`（真机正确项最低 margin 1.58）。
  低于阈值 → `null` → 回退模板匹配/不画标签（宁漏勿错）。

### 回放对照（同一会话 `debug/sessions/20261114-214754-InProgress`）

| 路径 | 识别调用 | 关键差异 |
|---|---|---|
| 模板匹配 | 13 次 | 第三块面板卡2「大力」识别为 `null` → 控制器重试 3 次；其余与 golden 一致 |
| **神经网络** | **11 次** | 「大力」= **1007**；其余 10 条识别结果与模板路径**逐条相同**；少掉的 2 次是模板失败重试 |

> 这条会话就是最初发现模板 OCR「大力」漏认的录制。神经网络路径把唯一的漏认补上了，
> 且没有改变任何其他卡的识别结果。

## 架构（为什么不是"直接在 worker 里跑模型"）

识别帧在**渲染端 worker**（全分辨率帧只在那里），原生 `onnxruntime-node` 不能加载在
隔离渲染进程。所以：

```
worker：帧 → 几何计划（planOpenRecognition / frozenRects）
        → 裁名字带（几十 KB 灰度）
        → IPC invoke('augment:ocr-names')
主进程：AugmentStream（校验发信方）→ neural-ocr 适配器 → ONNX Runtime（CPU/DML）
        → 返回 augmentId/name/score/margin
worker：recognizeOpen / recognizeReroll 的 nameMatches 注入口 → 画标签
```

- `recognizeOpen` / `recognizeReroll` 仍是**同步纯函数**（回放与单测可复现）；
  神经网络结果经 `nameMatches` 注入，`null`/缺键时回退模板匹配。
- IPC 只传名字带，**不传整帧**；服务端校验 sender，拒绝其他渲染端伪造 OCR 结果。
- 模型/原生运行时由 `build.mjs` 复制到 `dist/native/`；打包版 `asarUnpack` 解包，
  主进程按 `app.asar.unpacked/dist/native` 绝对路径加载（见 `electron-builder.yml`）。
- `HEXBOX_OCR=template|0|off` 整局关闭（回退模板）；模型/运行时缺失时 worker 自动降级。

## 回放

```bash
node --experimental-strip-types scripts/replay-session.mts debug/sessions/<dir> --neural
```

回放的 `recognize()` 是同步接口，神经网络结果在 `createReplayCapture.start()` 里
**按原生帧预计算并缓存**（12 帧 × 3 卡 ≈200ms），识别时只查表 —— 这样控制器
`onRecognized` 的时序与模板匹配完全一致（早期版本在 recognize 里 await，识别调用
从 13 次掉到 7 次、标签错位，已修）。

## 模型与许可

- `apps/overlay/resources/ocr/ppocrv5-ch-mobile-rec.onnx`（15.9MB，Apache-2.0）
- `apps/overlay/resources/ocr/ppocrv5-ch-mobile-dict.txt`
- 来源/校验值见同目录 `NOTICE.md`；模型随安装包内置，运行时**不下载**任何内容。

## 相关文件

| 文件 | 职责 |
|---|---|
| `packages/vision/src/augment-ocr-neural.ts` | 预处理 / 字典 / CTC 闭集 / 阈值（纯函数，有单测） |
| `packages/vision/src/augment-recognize.ts` | `nameMatches` / `full` 注入、`planOpenRecognition` |
| `apps/overlay/src/ocr/neural-ocr.ts` | ONNX Runtime 懒加载、会话、推理（主进程/回放共用） |
| `apps/overlay/src/capture/worker.ts` | 裁名字带、IPC 调用、失败回退 |
| `apps/overlay/src/main/augment-stream.ts` | `augment:ocr-names` IPC 边界校验 |
| `apps/overlay/src/main/index.ts` | 路径解析 / 懒加载 / `HEXBOX_OCR(_EP)` |
| `apps/overlay/build.mjs` | 复制模型 + 当前平台 ORT 到 `dist/native/` |
| `packages/vision/src/ocr-benchmark.ts` | OCR 基准纯逻辑：识别报告归一化、真值校验、覆盖率/准确率/弃读/高置信/延迟分层、跨会话汇总 |
| `scripts/eval-augment-ocr.mts` | 只读审计 CLI：输出摘要/JSON；可选在录制 native 帧上重跑当前神经 OCR |

## 离线基准与审计（`eval-augment-ocr`）

审计**只读取**会话，不写会话目录，不改运行时阈值。在仓库根目录：

```powershell
# 1) 已有识别产物（不传目录则遍历 debug/sessions/*，也可传一个或多个会话目录/report.json）
node --experimental-strip-types scripts/eval-augment-ocr.mts --out ..\ocr-benchmark.json

# 2) 另外在录制 native 帧上重跑当前神经 OCR（CPU；模型/字典在 apps/overlay/resources/ocr）
node --experimental-strip-types scripts/eval-augment-ocr.mts ..\sessions\<run> --neural `
  --data-dir ..\data --out ..\ocr-neural.json

# 3) 只有提供人工标注时才计算 accuracy
node --experimental-strip-types scripts/eval-augment-ocr.mts ..\sessions\<run> `
  --truth ..\labels\<run>.json --out ..\ocr-labeled.json
```

（PowerShell 里 `..\` 仅为示意，请按实际仓库位置传路径；隔离 worktree 缺 `data/` 或
`onnxruntime-common` 时，`--data-dir` / `--native-dir` 可只读指向主树对应目录。）

`--truth` / `--truth-dir/<会话名>.json` 的格式、全部选项与口径见 `--help`。人工标注按
`events[].atMs` + `events[].cards[].index` 对应，校验 `schemaVersion: 1`，可只标一部分；
`truth.session` 必须匹配会话目录名（传 `report.json` 也按所在目录名）。工具**不会**从
旧识别结果推导真值：没有标注时 `accuracyOnDecided`、`accuracyOnAllLabeled`、
`highConfidenceMisreadRate` 及 `highConfidenceLabeled` 均为 `null`/0，而不是 0% 错读。

口径与限制：

- 可测事实：事件/卡位数、命名与弃读数、`coverage = named / cards`、`tookMs` 分位数、
  `origin`（open/reroll）分层、失败原因、审计门槛下的高置信数量。弃读是 `name=null`；
  `okAllAbstained` 是 `ok=true` 且有卡位但全部弃读的事件。
- **高置信只是审计门槛**（`score>0`：`score≥0.70 且 margin≥0.10`；`score≤0`：
  `score≥-1.0 且 margin≥2.0`），不是运行时阈值，也未做概率校准。`score` 正负被用来
  启发式标记 template-like / neural-like，但识别报告没有引擎字段，**不能证明某卡走了
  哪条路径或发生了回退**。
- accuracy 两口径：`correct/(correct+misread)` 是命名卡准确率；
  `correct/labeled` 把已标注但弃读算未命中。只评估报告已检测的卡位，**不测检测召回**。
- 延迟：录制 `tookMs` 是 worker 整轮识别耗时（含抓帧/IPC/回退），不是纯模型时延或端到端
  展示延迟，且旧会话可能含 `<1ms` 样本（CLI 会逐会话 warning）。
- `--neural` 重跑：只裁名字带并在录制 native 帧上按“不晚于事件的最近 native 帧、回看
  ≤2000ms”配对；单卡 `latencyMs` 只含 crop+灰度+预处理+ORT+CTC，不含 PNG 解码/初始化/
  预热/IPC。输出 accepted/`rejected_score`/`rejected_margin`/`no_text`/`error`/`unavailable`
  计数、分位、以及与录制结果的**一致性**（agree/disagree、谁弃读）；一致性不是准确率。
  重跑只覆盖名字带，事件级 `ok`/`reason`/`origin` 沿用录制元数据（`tookMs` 置 `null`），
  只有卡位的命名、分数与真值判定来自重跑。

### 真实录制初步基线（2026-12-18 只读运行，无人工真值）

样本：主树 `debug/sessions/` 下 6 个真机录制；**全部 accuracy 指标为 n/a**，没有人工
ground truth，历史硬编码标签不能作为真值。机器/样本量有限，下列是审计读数，不是目标。

| 录制产物 | 事件 | 卡位 | 命名 | 弃读 | 覆盖率 | 高置信命名（已标注/错读未知） |
|---|---:|---:|---:|---:|---:|---:|
| 6 会话合计 | 73（全 ok） | 155 | 102 | 53 | 65.8% | 20 |
| 20261115-144032 | 6 | 16 | 16 | 0 | 100% | 6 |
| 20261128-210207 | 32 | 74 | 24 | 50 | 32.4% | 2 |

- 6 会话 `okAllAbstained=18`、`notOk=0`、`okNoCards=0`；20261128 单独 18/32 个 ok 事件
  全部弃读。按 `score` 符号：87 卡 template-like、15 卡 neural-like、53 卡 unknown，
  1 个事件混合正负分（只说明产物里的分值形态，不证明运行引擎）。
- 录制 `tookMs`（n=73）：p50 69.2ms / p90 145.9ms / p95 341.7ms / p99 546.1ms /
  max 546.1ms / mean 94.2ms。20261012 的两个旧会话与 20261114 的 14 个 open 样本
  `<1ms`（0/0.1ms 量级），与 reroll 60–72ms 混在一起；CLI 保留原值并 warning，不能把
  这组 p50 当正常识别耗时。
- `--neural` 重跑：73/73 事件配到并解码 native 帧（0 decode 失败，解码合计约 4.2s）；
  155 卡中 accepted 101、rejected_score 46、rejected_margin 0、no_text 8、error 0、
  unavailable 0；101 条 accepted 全部走 score≤0 的神经分数量纲。
- 重跑单卡时延（n=155，不含解码/init/IPC）：p50 7.3ms / p90 9.7ms / p95 10.4ms /
  p99 15.1ms / max 15.5ms / mean 7.1ms；模型创建约 123ms、预热约 4.9ms（各会话单独
  创建）。时延是单次本机读数，会随机器与负载波动，只作数量级参考。
- 重跑 vs 录制（**一致性，不是准确率**）：可比 155 卡，双方都命名 98 且一致 98、分歧 0；
  录制命名而重跑弃读 4；录制弃读而重跑命名 3；双方弃读 50。重跑是否“更对”没有真值时
  无法判断。
