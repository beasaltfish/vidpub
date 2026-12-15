# vidpub

面向 AI Agent 的多平台视频发布 CLI / MCP 工具：**一条命令把视频填进小红书、微信视频号等平台后台，默认只存草稿，不替你按发布。**

- CLI 优先，MCP 只是薄层转发；核心逻辑全在 `src/core/` 与 `src/adapters/`
- stdout 只输出一个合法 JSON，日志全走 stderr —— 给 Agent 和流水线用的 I/O 契约
- Patchright + 本地真实 Chrome + 持久化 Profile，按 `platform/account` 隔离登录态
- 不破解验证码、不绕过扫码：遇到风控就截图 + 返回 `needs_auth` / `needs_captcha`，交回给人

## 快速开始

```bash
bun install
bun run src/cli.ts --help          # 或 bun link 之后直接用 vidpub

# 1. 登录（弹窗扫码，profile 存在 ~/.vidpub/profiles/<platform>/<account>）
vidpub auth xhs

# 2. 看登录态
vidpub status xhs

# 3. 存草稿（默认模式；小红书草稿存在浏览器本地，用 open 查看）
vidpub publish -p xhs --video ./demo.mp4 --title "标题" --desc "正文" --tags "AI,开源" --mode draft
vidpub open xhs                    # 打开同一 Profile，发布笔记 ▾ → 草稿箱

# 4. 多平台清单
vidpub publish --manifest examples/job.mock.json
```

`--mode review` 会把表单填好、停在发布按钮前，窗口保持打开等你确认；`--mode publish` 才真发布。

完整调用规范（含 JSON 契约、status 处理策略、manifest 字段）见 **[SKILL.md](./SKILL.md)**。

## 平台状态

| 平台 | 登录 | draft | review / publish | 说明 |
| --- | --- | --- | --- | --- |
| `mock` | 本地标记 | ✅ | ✅ | 不联网，跑全链路自测 |
| `xhs` 小红书 | ✅ 实测 | ✅ 实测 | 未实测 | 草稿存浏览器本地；标题 20 字截断 |
| `wechat` 视频号 | ✅ 未登录路径实测 | 待校准 | 待校准 | 登录后需用 `scripts/inspect-elements.ts` 校准选择器 |
| `youtube` | 浏览器版已接（待登录校准） | 不支持（无草稿） | 浏览器版已接（待校准） | 量级大建议改 Data API v3，见 `docs/phase4-evaluation.md` |
| `instagram` | 浏览器版已接（待登录校准） | 不支持（无草稿） | 浏览器版已接（待校准） | 建议改 Instagram API（Instagram 登录，无需 FB 主页） |

## 开发

```bash
bun test                     # 11 个用例：mock 全链路 + JSON 契约（真实浏览器冒烟默认跳过）
VIDPUB_BROWSER_SMOKE=1 bun test   # 真实 Chrome + 持久 Profile 冒烟
./node_modules/.bin/tsc --noEmit
bun run scripts/inspect-elements.ts wechat        # 页面改版后 dump DOM 校准选择器
bun run scripts/xhs-verify-draft.ts                # 回读最新小红书草稿内容
```

## 安全

- 浏览器 Profile、截图都在 `~/.vidpub/`，不在仓库里。
- 凭据（R2 / Meta / Google）只从环境变量或 `~/.vidpub/credentials.json`（0600）读取，永不进仓库。
- 同一 `<platform>/<account>` 有并发锁，第二个进程会明确报错而不是抢 Profile。

## 目录

```
src/cli.ts          CLI 入口（auth / status / open / publish）
src/mcp.ts          MCP stdio server（vidpub_status / vidpub_auth / vidpub_publish）
src/core/           类型与 zod schema、路径、日志、Patchright 浏览器、调度器
src/adapters/       base 接口与注册表、dom 工具、mock / xhs / wechat
docs/               计划书与平台方案评估
```
