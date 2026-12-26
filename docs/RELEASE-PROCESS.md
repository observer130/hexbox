# 分支管理与发版流程

> 本文规定 hexbox 的分支模型与发版流程：
> **dev 集成 → release/v<version> 验证打包 → main 发布并打 annotated tag →
> GitHub Release → dev 快进到 main**。
> Windows 打包与工具链的全部事实见 [RELEASE-WINDOWS.md](RELEASE-WINDOWS.md)。
>
> 相关文档：[AGENTS.md](../AGENTS.md)（开发约定与闸门）、
> [VERIFY-P1.md](VERIFY-P1.md)（真机验收清单）。
> 历史发布说明（v0.4.0 及以前）保持原格式；新格式从下一版开始。

## 一、分支模型

| 分支 | 生命周期 | 用途 | 硬性规则 |
|---|---|---|---|
| `main` | 长期 | 稳定分支，永远等于已发布版本 | 只接受 `dev` 的发布合并；发布提交打 `v<version>` annotated tag；不直接提交功能改动 |
| `dev` | 长期 | 集成分支，日常开发的唯一目标 | 始终通过四道闸门；功能分支合入这里 |
| `release/v<version>` | 临时 | 从 `dev` 拉出的发布分支 | 只允许版本号与发布说明；验证、打包、合并后立即删除 |
| `feat/*`、`fix/*`、`docs/*` | 临时 | 功能 / 修复 / 文档分支 | 从 `dev` 拉出，合回 `dev`；不允许直接进 `main` |

设计理由：

- **`main` 与 tag 一一对应**：用户端更新流程查 `/releases/latest`，GitHub Release
  由 tag 驱动；`main` 上的每个 tag 都必须是可复现的发布提交。
- **`dev` 保持可集成**：发布分支从 `dev` 拉出时 `dev` 已经通过全部检查，
  发布分支只承担"改版本号、打包、写说明"三件事，降低发布当天夹带功能的风险。
- **`release/v<version>` 隔离风险**：打包失败的修复留在发布分支或回到 `dev`，
  不会污染 `main`；发布分支从拉出到合并应控制在几小时内。
- **合并一律 `--no-ff`**（`release/v<version>` → `dev`、`dev` → `main`）：
  保留发布边界，出问题时能整体回滚；唯一例外是发布完成后 `dev` 快进到 `main`
  （`--ff-only`）。
- **tag 从不移动**：发布出错时发下一个补丁版本，不重写 `main`、不移动或删除已推送的 tag。

## 二、版本号

- 版本号用 SemVer：`MAJOR.MINOR.PATCH`。**`version` 字段不带 `v`**
  （`0.5.0`），tag 和 Release 标题带 `v`（`v0.5.0`）。
- 每次发布必须在**同一个提交**里同时修改：
  1. 根 `package.json` 的 `version`；
  2. `apps/overlay/package.json` 的 `version`（`app.getVersion()` 与更新检查读它）；
  3. 新增 `docs/RELEASE-NOTES-v<version>.md`（正文至少要有四分类，安装包哈希可打包后补）；
  4. `README.md` 里两处"当前版本发布说明"链接（正文与 docs 索引表）。
- `pnpm check:docs` 强制根与 `apps/overlay` 版本一致，并要求
  `docs/RELEASE-NOTES-v<version>.md` 存在；漏一项，CI 在发布分支上就是红的。
- 本仓库是 pnpm + Electron，没有 `package-lock.json` 或 Cargo 清单；
  `pnpm-lock.yaml` 不含项目自身版本，**提升版本号不需要改 lockfile**。
  只有依赖增删才更新 lockfile，且随功能提交走，不要混进发布提交。
- 预发布沿用同一套版本文件与 tag 规则；tag 必须是可解析的语义化版本
  （`nightly-2026` 这类会被更新流程判成"不是版本号"）。

## 三、发布前验证

发布分支拉出**之前**，`dev` 上必须完成：

1. **CI 全绿**：`pnpm check:docs` → `pnpm typecheck` → `pnpm test` →
   `pnpm build`（与 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 同一套）。
2. **发布前 review**：至少一名维护者 review `dev` 相对上一个 tag 的全部变更：
   `git log --oneline <last>..dev` 与 `git diff <last>..dev`；重点看未完成功能、
   调试代码、临时开关、密钥 / 截图 / 录制等不该入库的文件。
3. **真机验收**：按 [VERIFY-P1.md](VERIFY-P1.md) 在真实 Windows 桌面 + 游戏客户端上
   跑一遍覆盖层检查项。Electron 运行时不在 CI 覆盖范围内，这一步不能省。
4. **文档同步**：README 的版本引用、Release Notes、打包相关的
   [RELEASE-WINDOWS.md](RELEASE-WINDOWS.md) 是否需要跟着改。

## 四、发版步骤

以下命令在仓库根目录执行；`<version>` 形如 `0.5.0`，`<last>` 是上一个 tag
（如 `v0.4.0`）。

### 1. 拉发布分支

```powershell
git switch dev
git pull --ff-only
git switch -c release/v<version>
```

### 2. 提交版本号与发布说明骨架

改 §二 的四个文件，然后：

```powershell
pnpm check:docs
git add package.json apps/overlay/package.json docs/RELEASE-NOTES-v<version>.md README.md
git commit -m "chore(release): v<version>"
```

> `check:docs` 只要求发布说明文件存在，此时可以先写四分类正文，
> 安装包哈希留到第 6 步补。

### 3. 在发布分支上过全部闸门

```powershell
pnpm check:docs
pnpm typecheck
pnpm test
pnpm build
```

`pnpm build` 是编译源码，不等于打包安装包；四项全绿再继续。

打包前确认两份 OCR 模型资源存在。`data/` 已 gitignore，不随仓库提交；缺了它们，
安装包 `resources\data\` 里就没有随包名字指纹，全新安装首轮选人可能因名字库为空被拒绝：

```powershell
Get-Item data\augment-names.json, data\name-fingerprints.json
```

缺失时先在本机运行 `scripts/render-augment-name-fingerprints.ps1` 与
`scripts/render-name-fingerprints.ps1`，并运行 `pnpm templates` 让仓库
`data/templates.json` 也带上 names（详见 [RELEASE-WINDOWS.md](RELEASE-WINDOWS.md) §三）。

### 4. 打 Windows 安装包

必须设镜像（不设会拉 Electron 超时，见 [RELEASE-WINDOWS.md](RELEASE-WINDOWS.md) §八）：

```powershell
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
$env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'
pnpm --filter @hexbox/overlay package:win
```

产物在 `release/`（已 gitignore，不提交）：

- `release/hexbox-setup-<version>-x64.exe`：NSIS 安装版，**必须上传**；
- `release/hexbox-portable-<version>-x64.exe`：便携版，一起上传；
- `release/hexbox-setup-<version>-x64.exe.blockmap`：可选，更新流程不读；
- 若改过 `electron-builder.yml` 或 asar 打包范围，先跑一次
  `pnpm --filter @hexbox/overlay package:dir`，检查
  `release/win-unpacked/resources/app.asar` 内容与
  `release/win-unpacked/resources/data/` 下的 `augment-names.json`、`name-fingerprints.json`，再打安装包。

### 5. 记录安装包哈希

```powershell
Get-Item release\hexbox-setup-<version>-x64.exe, release\hexbox-portable-<version>-x64.exe |
  Select-Object Name, Length
Get-FileHash release\hexbox-setup-<version>-x64.exe -Algorithm SHA256
Get-FileHash release\hexbox-portable-<version>-x64.exe -Algorithm SHA256
```

重打包会改变哈希，必须重算。安装包没有代码签名（仓库现状），SmartScreen 提示是
预期行为；Release 正文里的 SHA256 是用户唯一的完整性校验手段。

### 6. 补全发布说明并提交

按第五节格式把四分类正文、安装包字节数与 SHA256 写进
`docs/RELEASE-NOTES-v<version>.md`：

```powershell
git add docs/RELEASE-NOTES-v<version>.md
git commit -m "docs(release): v<version> 安装包校验信息"
```

> 如果第 2 步就把哈希算好了，可以直接 amend 回版本提交；但**不要**改写已推送的提交。

### 7. 合并到 dev 和 main，打 tag

```powershell
# 发布分支 → dev（保留发布边界）
git switch dev
git merge --no-ff release/v<version> -m "chore(release): merge release/v<version> into dev"

# dev → main（保留发布边界）
git switch main
git pull --ff-only
git merge --no-ff dev -m "chore(release): merge dev into main for v<version>"

# annotated tag 打在 main 的发布合并提交上
git tag -a v<version> -m "v<version>"
git push origin main
git push origin v<version>
```

### 8. 创建 GitHub Release

```powershell
gh release create v<version> `
  release/hexbox-setup-<version>-x64.exe `
  release/hexbox-portable-<version>-x64.exe `
  --title "v<version>" `
  --notes-file docs/RELEASE-NOTES-v<version>.md
```

- **只上传上面两个 exe，不上传 `.sha256` 资产**：哈希写在 Release 正文里，
  更新流程不读 `.sha256`；
- tag、Release 标题、发布说明文件名三者的版本号必须一致（`v<version>`）；
- 预发布加 `--prerelease`；`/releases/latest` 不会返回预发布，
  用户端"检查更新"不会收到；
- 不要勾 draft；
- 创建后核对资产列表、正文格式与 tag 指向。

### 9. dev 快进到 main 并推送

```powershell
git switch dev
git merge --ff-only main
git push origin dev
```

### 10. 清理发布分支

```powershell
git branch -d release/v<version>
git push origin --delete release/v<version>   # 只在发布分支推送过时需要
```

## 五、Release Notes 格式

格式规则：

- 正文**不加 H1**；版本号只由 GitHub Release 标题 `v<version>` 承载。
- 分类固定四个，只允许这四个，顺序固定：新增功能 → 体验优化 → 问题修复 → 其他变更。
- **没有内容的分类直接省略**（不要留空标题）。
- 分类标题固定用 `###`。
- 条目按用户影响排序；每条一句话，说清"改了什么 + 用户能感知到的效果"，
  不写内部实现细节。
- 外部贡献者在该条目末尾标 `（@handle）`；仓库成员不标。
- 文件名 `docs/RELEASE-NOTES-v<version>.md`、tag `v<version>`、
  GitHub Release 标题 `v<version>` 三者一致。

模板（`docs/RELEASE-NOTES-v<version>.md`）：

```markdown
### 新增功能
- ...

### 体验优化
- ...

### 问题修复
- ...

### 其他变更
- 安装包（SHA256）：
  - `hexbox-setup-<version>-x64.exe`（<字节数> B）`<sha256>`
  - `hexbox-portable-<version>-x64.exe`（<字节数> B）`<sha256>`
- 已知问题：...
```

本仓库的约定：

- 发布说明是**入库文档**（`pnpm check:docs` 要求存在），所以把安装包哈希与已知问题
  放在「其他变更」下，不新开第五个分类。
- 本仓库**没有代码签名**，SHA256 是用户唯一的完整性校验手段（README 也引导用户核对），
  必须写全。

## 六、发布后自查

- [ ] `git rev-parse v<version>^{}` 指向 `main` 的发布合并提交。
- [ ] GitHub Release 的资产只有两个 exe（没有 zip、win-unpacked、`.sha256`）。
- [ ] Release 正文是四分类，安装包 SHA256 与实际产物一致。
- [ ] `/releases/latest` 返回新版本（浏览器打开
  `https://github.com/observer130/hexbox/releases/latest` 确认；GitHub 有几秒缓存）。
- [ ] `git log --oneline -5 main` 能看到发布合并提交；`dev` 与 `main` 指向同一提交。
- [ ] 用户侧「检查更新」能识别新版本（可选：用 `HEXBOX_UPDATE_CHECK_TEST` 自测，
  正常用户不会设这个变量）。

## 七、常见错误

| 症状 | 原因 | 处理 |
|---|---|---|
| `check:docs` 报版本不一致或缺少发布说明 | 没在同一提交改根 / overlay 版本，或没建 `docs/RELEASE-NOTES-v<version>.md` | 补齐后重新过闸门，不要带红发布 |
| `gh release create` 报文件不存在 | 路径写成 `dist/RELEASE_NOTES_...`（本仓库发布说明在 `docs/`），或文件名少了 `v` / 版本号不一致 | 用仓库里的 `docs/RELEASE-NOTES-v<version>.md` |
| 发布后用户检查不到更新 | Release 是 draft / prerelease；只发了 portable 或漏 setup exe；tag 不是 `v<semver>` | 改成正式 Release、补 setup exe、发新补丁版本；不要移动旧 tag |
| 打包卡住约 10 分钟后失败 | 没设 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` | 按 §四 第 4 步设两个镜像变量后重打 |
| 安装包被 SmartScreen 拦截 | 没有代码签名（仓库现状） | 引导用户按 Release 正文核对 SHA256，不要声称已签名 |
| 合并历史出现多余分叉 | 在错误分支上合并，或发布分支夹带了功能提交 | 检查分支角色；release 分支只放版本与说明，改代码回 `dev` 重拉 |
