# hexbox

英雄联盟 **海克斯乱斗** 模式助手。装上它，你在两个关键时刻能直接看到官方数据：

| 场景 | 你会看到 |
|---|---|
| **选人界面** | 三张候选卡**下方**显示该英雄的**官方胜率** |
| **局内海克斯三选一** | 每张卡**下方**显示该英雄这颗海克斯的**评级（S / A / B / C）+ 选取率** |

它**常驻在系统托盘**，没有可见窗口，也不占屏幕。

> **硬性边界**：只用官方 / 一方公开数据（CommunityDragon、Data Dragon、腾讯官方公开数据、
> 本地 LCU REST、游戏自带 Live Client Data API `127.0.0.1:2999`），外加**对官方界面的截图识别**。
> **绝不**读游戏内存、不注入、不 hook 游戏进程、不解析封包。
> 只展示官方界面真实出现过的字段。

## 下载与安装

从 **GitHub Releases** 下载：<https://github.com/observer130/hexbox/releases/latest>

| 文件 | 说明 |
|---|---|
| `hexbox-setup-<版本>-x64.exe` | **安装版（推荐）**。中文向导、可选安装目录、带桌面/开始菜单快捷方式。**安装本身不需要管理员** |
| `hexbox-portable-<版本>-x64.exe` | **便携版（免安装）**。每次运行自解压到临时目录，启动慢 1~2 秒 |

安装包**不再内置数据**（少 6.26 MB 未压缩体积）；首次启动会在**后台自动下载**数据
（**需要联网一次**，之后可离线用）。

### ⚠️ 程序运行时会请求管理员权限（UAC）

这是**必须**的，不是可选项，每次启动都会弹一次 UAC：

- 程序需要读**本地 LCU 凭证**才能判断当前对局阶段（选人 / 局内）。
- **非管理员运行时，选人标签与局内标签都不会出现** —— 等于一个看不见的常驻进程，
  屏幕上什么都不会有。

所以如果标签一直不出现，第一件事就是确认它是**以管理员身份运行**的。

### 首次运行：SmartScreen 提示

本程序**没有代码签名**（没有数字证书），所以 Windows 可能弹出
「Windows 已保护你的电脑 / 未知发布者」。这是正常现象，不是病毒：

**点「更多信息」→「仍要运行」** 即可。

> 企业环境（AppLocker / 只允许已签名程序的组策略）**可能直接拦截**，这不是文档能绕过的。
> 安装包哈希（SHA256）在 [发布说明](docs/RELEASE-NOTES-v0.4.1.md) 与 Release 页给出，
> 可用 `Get-FileHash .\hexbox-setup-<版本>-x64.exe -Algorithm SHA256` 自行校验。

### 数据：放在你的文档目录（不随安装包）

数据（英雄 / 海克斯 / 装备 / 官方榜单 / 单英雄详情 / 头像模板）**不再打进安装包**，
而是放在用户能看见、能备份的位置：

```text
%USERPROFILE%\Documents\hexbox\data\        （文档被 OneDrive 重定向时自动跟随）
```

| 场景 | 行为 |
|---|---|
| **首次运行** | **无需操作**：启动后自动在后台下载到上面的目录（几分钟，需要联网；托盘「更新数据」显示进度） |
| 日常更新 | 启动时每天最多检查一次官方统计日期，有新数据**自动后台下载**；也可点托盘「更新数据」立即触发；运行中再点 = **取消** |
| 失败处理 | 自动更新失败只在托盘弹气泡，**现有数据保留**；可稍后从托盘重试（日志里有原因） |
| 已装过旧版 | 旧位置（`%LOCALAPPDATA%\hexbox\data` / 旧安装包的 `resources\data`）仍会被读取，**下次更新自动写到文档目录** |
| 手动替换 | 把 json 放进 `文档\hexbox\data\`（有 `dataset.json` 就整套用它） |

> **为什么放文档**：安装目录属于程序，升级/卸载会整个删掉；文档目录用户自己就能打开、
> 备份、拷到另一台机器（其他 Windows 应用普遍如此）。
> **卸载程序不会删除这些数据**；要彻底清理请手动删掉 `文档\hexbox`。
> 想放到其他盘：`HEXBOX_DATA_DIR=D:\hexbox-data` 或 `hexbox.exe --data-dir D:\hexbox-data`。
> 关闭启动检查：`HEXBOX_DATA_CHECK=0`（不影响首次自动下载）。

## 怎么用

### 启动后没有窗口，只有托盘图标

双击 `hexbox.exe` 后**屏幕上不会出现任何窗口** —— 这是设计如此。它只在托盘里：

- Windows 11 默认把托盘图标收在任务栏的 **`^` 隐藏区**，可以拖出来固定到任务栏。
- 双击没反应时，先看 `^` 隐藏区。

### 玩法

1. 进**海克斯乱斗**（选人阶段）→ 每张候选英雄卡下方出现该英雄的**官方胜率**。
2. 局内出现**海克斯三选一** → 每张卡下方出现**评级（S / A / B / C，按档配色）**
   和一行 **「选取率 x%」**（官方表的登场率那一列）。

> **刷新（每张卡最多一次）之后请对照「选取率」那一行**：评级字母经常**同档不变**，
> 这是正常的 —— 刷新换了一颗海克斯，但两颗恰好同档时字母当然一样。
> 真正变化的是选取率那一行的数字。
>
> 认不出是哪颗海克斯、或官方表里查不到这一颗 → **不画**（不猜档位、不补数字）。

### 托盘菜单（它唯一的入口）

右键（或左键）托盘图标，菜单**就这五项**：

| 菜单项 | 能点 | 说明 |
|---|---|---|
| `状态：选人中 / 局内 / 等待客户端 …` | ❌ 灰色 | 它现在在干什么 —— 判断"为什么没有标签"的第一现场依据 |
| `统计日期：2026-10-05` | ❌ 灰色 | 当前数据的**官方统计日期**；没有官方日期时显示 `文件时间：…`（两种口径不会混用） |
| `更新数据` | ✅ | 从官方源重新拉取数据（确认后才联网；运行中显示阶段与进度） |
| `检查更新` | ✅ | 检查**程序**新版本（只有点了才会联网） |
| `退出` | ✅ | **唯一的真退出入口** |

> **点窗口的 X 不会退出**（它只是隐藏到托盘）。**退出请右键托盘图标 →「退出」**。

### 更新数据

点托盘菜单的「更新数据」后：

1. 先弹确认框：写明本地/上游的官方统计日期、写入目录、预计耗时（**确认后才联网**）；
2. 依次拉取 图鉴 → 排行榜 → 单英雄详情 → 头像模板（仅英雄集合变化时）；
   菜单项实时显示阶段与进度（`正在更新数据…（单英雄详情 42/173）· 点此取消`），
   **运行中再点同一项就是取消**（已写下的文件保留）；
3. 成功 → 弹窗列出写入的文件与统计日期，**立即生效**（下一次识别/对局就用新数据）；
4. 失败或取消 → 弹窗说明原因；**现有数据未被改动**。

日常**无需手动更新**：启动时每天最多检查一次官方统计日期，有新数据会在后台自动下载
（成功/失败只弹托盘气泡，不打断你）。

### 检查更新

点托盘菜单的「检查更新」后：

1. 查 GitHub Release 的最新版本（**只在点击后联网**，启动不检查、不后台轮询）；
2. 有更新 → 弹窗「**检测到版本 vX.Y.Z，是否下载更新？**」；
3. 点「确认」→ 下载 `hexbox-setup-<版本>-x64.exe` → 启动**安装向导**（不是静默更新，要自己走一遍向导）；
4. 失败 → 弹窗给出**明确原因 + 手动下载页**。

> - **便携版不能自助更新**：更新流程认的只有 `hexbox-setup-*.exe`（会把你装成正式安装版）。
>   想继续用便携版，请手动下载新的 `hexbox-portable-*.exe` 换包。
> - **国内访问 GitHub 可能很慢甚至不通**，超时后会明确告诉你并给出下载页。
> - **更新包没有 Authenticode 签名**（与安装包一致，用户已接受）：下载只校验
>   GitHub Release 声明的 SHA256（与下载同源），且只认官方 Release 资产；
>   介意的话请从 Release 页手动下载并自行核对哈希。

## 数据来源

| 用途 | 来源 |
|---|---|
| 静态图鉴（海克斯 / 英雄 / 装备） | CommunityDragon（`raw.communitydragon.org`） |
| 国服海克斯图鉴 | 腾讯官方 CDN `game.gtimg.cn` |
| 榜单 + 单英雄详情（强度表 / 出装） | 腾讯国服一方公开接口 `mlol.qt.qq.com`（口径与 `101.qq.com` 官方页一致） |
| 客户端阶段、我的英雄 | 本地 **LCU REST API**（`127.0.0.1`，需管理员读凭证） |
| 局内等级 / 死亡状态 | 游戏自带 **Live Client Data API**（`127.0.0.1:2999`，只在局内） |
| 选人英雄卡、局内海克斯卡 | **对游戏画面截图做识别**（模板匹配 + 名字 OCR） |

托盘「统计日期」显示的就是官方榜单的**统计日期**（形如 `2026-10-05`，没有时显示 `文件时间：…`）。
当前快照规模：**英雄 173（另有 81 条同一英雄的变体条目）/ 海克斯 594（CDragon）+ 235（国服）/ 装备 863**
（以程序日志里的加载行为准；数字随上游换版变化）。

## 排查问题

### 日志是唯一的排查入口

```
%LOCALAPPDATA%\hexbox\logs\overlay.log
```

启动时日志的**第一行就是它的绝对路径**（形如
`[hexbox] 日志文件（绝对路径）：C:\Users\<你>\AppData\Local\hexbox\logs\overlay.log`）。
超过 **4 MB** 会自动轮转成 `overlay.log.1`。

### 常见问题

| 现象 | 先查什么 |
|---|---|
| **标签不出现** | ① 是否**以管理员身份运行**？② 游戏客户端是否已启动？（托盘 tooltip 会显示「等待客户端」） |
| **双击没反应** | 看任务栏 `^` 隐藏区 —— 它没有窗口，只有托盘图标 |
| **启动即崩** | v0.1.0 已修（启动自动加 `--disable-gpu --in-process-gpu`，并有一次自动降级重启）。仍不行请看日志里的 `图形引导：…` 那一行 |
| **启动第二个实例没反应** | 正常行为：第二个实例会被拒绝（防止两套标签重叠） |

## 开发者

仓库是 **pnpm workspace**（10 个项目：8 个包 + 2 个应用），TypeScript **直接跑源码**
（`node --experimental-strip-types`）。环境要求 Node ≥ 24、pnpm 11.7.0。

```bash
pnpm install
pnpm sync        # 拉数据到 ./data（图鉴 + 榜单 + 单英雄详情）
pnpm templates   # → data/templates.json（头像模板 + 名字指纹）
pnpm dev:web     # 数据站 → http://localhost:5273
```

### 数据站部署（纯静态）

数据站是**纯静态站点**：构建时会把 `data/dataset.json`、`data/rankings.json`
拷进 `apps/web/dist/data/`，页面用相对路径加载（Vite `base: './'`），
因此可以部署到**任意静态托管或子路径**（Nginx / OSS / 内网 / GitHub Pages 项目页）。

```bash
pnpm sync                                  # 先生成数据（data/ 不进仓库）
pnpm --filter @hexbox/web build            # → apps/web/dist（自带 data/）
```

把整个 `apps/web/dist/` 目录发布出去即可。数据更新后重新 `pnpm sync` + build，
不需要改服务端配置。CI 不跑 `pnpm sync`（不联网），所以 CI 的 web 构建会打印
「缺少 data」的警告——**发布构建必须在有数据的机器上跑**。

覆盖层的开发运行：

```powershell
pnpm dev:overlay    # 需要管理员权限 + 真实桌面会话；CI 里跑不了
```

> 已装过打包版的开发者注意：overlay 会优先读 `文档\hexbox\data`（存在时），
> 想用仓库里刚 `pnpm sync` 的 `./data` 调试，请显式指定
> `$env:HEXBOX_DATA_DIR = "$PWD\data"`。

三闸门（提交前保持全绿）：

```bash
pnpm typecheck
pnpm test        # 当前 1177 项；以 pnpm test 的实际输出为准
pnpm build
```

打包 Windows 产物：

```powershell
# ⚠️ 必须先设镜像，否则从 GitHub 拉 Electron/NSIS 工具链会撞 600s 超时
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
pnpm --filter @hexbox/overlay package:win      # → release/hexbox-setup-<版本>-x64.exe + 便携版
```

目录结构（一句话级，细节见 [AGENTS.md](AGENTS.md)）：

```
packages/{core,vision,lcu,data-*}   领域模型 / 截图识别 / LCU 客户端 / 数据源与缓存
apps/{web,overlay}                  数据站（Vue 3 + Vite）/ 覆盖层（Electron）
scripts/                            离线诊断脚本 + 不用开游戏的标签预览
docs/                               设计文档
```

设计文档索引（按"动代码前先读哪份"排序）：

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 开发约定、硬规则、环境变量（**改代码前必读**） |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 阶段划分与当前完成度 |
| [docs/build-slots.md](docs/build-slots.md) | 出装槽位口径（LCU item sets 的 20/5/1 规则） |
| [docs/SCREENSHOT-DEV.md](docs/SCREENSHOT-DEV.md) | 截屏覆盖层技术事实与真机踩坑 |
| [docs/AUGMENT-PANEL.md](docs/AUGMENT-PANEL.md) | 局内海克斯面板：门控/识别/标定/标签外观 |
| [docs/SESSION-REPLAY.md](docs/SESSION-REPLAY.md) | 会话录制与回放（虚拟时钟驱动线上控制器） |
| [docs/NEURAL-OCR.md](docs/NEURAL-OCR.md) | 局内海克斯名字神经网络 OCR（PP-OCRv5 + CTC 闭集） |
| [docs/OVERLAY-STAGES.md](docs/OVERLAY-STAGES.md) | 覆盖层分阶段决策与调研 |
| [docs/RELEASE-WINDOWS.md](docs/RELEASE-WINDOWS.md) | Windows 打包发布全部事实 |
| [docs/RELEASE-PROCESS.md](docs/RELEASE-PROCESS.md) | 分支管理与发版流程（**发版必读**） |
| [docs/RELEASE-NOTES-v0.4.1.md](docs/RELEASE-NOTES-v0.4.1.md) | 当前版本发布说明（升级/校验） |
| [docs/SESSION-NOTES.md](docs/SESSION-NOTES.md) | 真机事故与修复记录 |
| [docs/VERIFY-P1.md](docs/VERIFY-P1.md) | 真机验收清单 |
| [apps/web/README.md](apps/web/README.md) | 数据站：开发/构建/部署/排查 |
| [apps/overlay/README.md](apps/overlay/README.md) | 覆盖层：开发运行/自测 |

**不用开游戏的自测**（可选）：

```powershell
# 覆盖窗自测：屏幕中线上画左 L / 中 C / 右 R 三个大字母
& "$env:LOCALAPPDATA\Programs\hexbox\hexbox.exe" --label-overlay-test
# 标签外观离线预览 → debug/label-preview.png（框大小/字号/位置/配色与局内同源）
node --experimental-strip-types scripts/preview-augment-labels.mts
```

开发约定、已踩过的坑、局内识别链路全貌与**环境变量表**在 [AGENTS.md](AGENTS.md)；
分支模型与发版流程在 [docs/RELEASE-PROCESS.md](docs/RELEASE-PROCESS.md)；
打包、更新与 Release 资产的全部事实在 [docs/RELEASE-WINDOWS.md](docs/RELEASE-WINDOWS.md)。

## 法律声明

本产品未获得 Riot Games 认可，不代表 Riot Games 或任何参与制作、管理 Riot Games
财产的人士的观点或意见。Riot Games 及所有相关财产均为 Riot Games, Inc. 的商标
或注册商标。
