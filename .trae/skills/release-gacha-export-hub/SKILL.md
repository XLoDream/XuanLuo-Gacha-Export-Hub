---
name: release-gacha-export-hub
description: Bump version, update release notes, commit, tag, and push a new gacha-export-hub release. Use when asked to 发版, 发布新版本, 改版本号, or push a v1.x.x tag. Do not use for code-only changes.
---

# 发版流程（gacha-export-hub）

本仓库是 Electron 桌面应用，发版由 tag 触发 GitHub Actions 打包并发布 Release。
版本号的唯一权威来源是 `package.json` 的 `version`，tag 必须是 `v` + 该版本号。

## 1. 确认版本与改动

- 读 `package.json` 当前版本，默认递增 patch（如 1.9.7 → 1.9.8）；用户明确指定版本时以用户为准。
- 确认待发布改动已包含在工作区；若用户要求把未完成的改动一起发版，先说明会一并包含。

## 2. 同步版本号（仅这 4 处）

| 文件 | 位置 |
| --- | --- |
| `package.json` | 顶层 `"version"` |
| `package-lock.json` | 顶层 `"version"` 与 `packages[""].version`，共 2 处 |
| `index.html` | 关于页 `<span class="about-version">vX.Y.Z</span>` |

注意：不要在 `package-lock.json` 里做全量字符串替换。依赖自身的版本号可能与应用版本号相同（例如曾有依赖 `webcrypto-core` 也是 1.9.2），只能改上面 2 处，改完确认替换次数为 2。

## 3. 更新更新公告

在 `RELEASE_NOTES.md` **顶部**新增一个区块，格式：

```markdown
# vX.Y.Z 更新公告

## 分类标题
- 变更点
- 变更点

---

```

规则：
- 版本区块标题必须是 `# vX.Y.Z 更新公告`（应用内更新弹窗按一级标题 `# v` 拆分为版本标签页）。
- 区块之间用 `---` 分隔，旧版本区块原样保留在下方。
- 内容按用户需求归纳，只写用户可感知的变化。

## 4. 校验

逐个执行语法检查，任何非 0 退出码都先修复再继续：

```powershell
node --check app.js
node --check main.js
node --check preload.js
Get-ChildItem main\*.js | ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE -ne 0) { throw $_.Name } }
```

打包配置检查（重要）：`package.json` 的 `build.files` 是白名单，不是黑名单。新增任何顶层源码目录（如 `main/`）后，必须确认已被列出（现有条目包含 `main/**/*`），否则安装包启动会报 `Cannot find module`。

## 5. 提交、打 tag、推送

```powershell
git add -A
git commit -m "vX.Y.Z: <一句话概括>"
git tag vX.Y.Z
git push origin main --tags
```

要求：
- 提交信息沿用仓库中文风格，以 `vX.Y.Z:` 开头。
- 打 tag 前确认 tag 不存在；已存在则停下询问，不要覆盖远端 tag。
- 禁止 force push。
- 用户只说“提交”而未要求推送时，只做 commit，不 tag、不 push，并询问是否发版。

## 6. 完成后汇报

- 版本号、公告条目、commit hash、tag。
- 说明 GitHub Actions 会自动打包并发布 Release（约数分钟），附 Actions 地址：https://github.com/XLoDream/XuanLuo-Gacha-Export-Hub/actions

## 常见错误

- 只改了 `package.json`：安装后版本显示不对或自动更新判断错误。
- `RELEASE_NOTES.md` 区块标题不是 `# vX.Y.Z 更新公告`：更新弹窗无法拆出该版本标签。
- 忘记打 tag：Release 工作流不会触发。
- 改了 `package-lock.json` 依赖版本：`npm ci` 可能失败或 integrity 不匹配。
