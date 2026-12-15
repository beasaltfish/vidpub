---
name: vidpub
description: 通过本地 CLI / MCP 把视频分发到小红书等平台，支持 draft/review/publish 三种模式、持久化登录、结构化 JSON 输出与人机协同。
---

# vidpub — Agent 原生视频发布工具

一条命令把视频（+ 标题/正文/话题/封面）填进平台后台。默认只存草稿，不直接发布。

- CLI：`vidpub <auth|status|open|publish>`，所有逻辑在 `src/core/` 与 `src/adapters/`
- MCP：`src/mcp.ts`（stdio），暴露 `vidpub_status` / `vidpub_auth` / `vidpub_publish`
- 登录态与截图：`~/.vidpub/profiles/<platform>/<account>/`、`~/.vidpub/screenshots/<platform>/<account>/`

## 输出契约（必须遵守）

- **stdout 只有一个 JSON 对象**，形如：

```json
{ "ok": true, "command": "publish", "data": { "mode": "draft", "results": [ /* ... */ ] } }
```

- 日志、进度、帮助信息全部在 **stderr**（JSON lines）。不要解析 stderr 做判断。
- 退出码：`ok: true` → 0；否则 1。`status` 的 `ok` 等价于 `data.authed`。
- 用 `JSON.parse(stdout.trim())` 即可，永远不要假设 stdout 多行。

`data.results[]` 每项：

```json
{
  "platform": "xhs",
  "account": "default",
  "status": "draft_saved",
  "url": "https://...",          // 仅 published 时可能有
  "screenshotPath": "/Users/.../screenshots/xhs/default/2026-...-xhs-error.png",
  "error": "为什么失败",
  "durationMs": 12345
}
```

`status` 枚举：`published` | `draft_saved` | `ready_for_review` | `needs_auth` | `needs_captcha` | `failed`。

## 命令

### 1. 登录（需要人类扫码，务必告知用户会弹出浏览器窗口）

```bash
vidpub auth xhs [--account default] [--timeout 180]
```

- 强制有头模式，超时返回 `{ ok: false, data: { authed: false }, error: "..." }`。
- 登录态写入 Profile 目录，后续 `status` / `publish` 复用，无需再登录。

### 2. 检查登录态

```bash
vidpub status xhs [--account default]
```

```json
{ "ok": true, "command": "status", "data": { "platform": "xhs", "account": "default", "authed": true, "profileDir": "..." } }
```

### 3. 打开 Profile 窗口（草稿是浏览器本地数据，必须用它查看）

```bash
vidpub open xhs [--account default] [--url <自定义起始页>]
```

- 有头启动同一 Profile，落到发布页，输出 JSON 后**挂起**，关窗口或 Ctrl+C 退出（`VIDPUB_NO_HOLD=1` 不挂起）。
- 小红书网页版把草稿存在**浏览器本地**（草稿箱弹窗明示「草稿存储于当前使用的浏览器本地，清除浏览器数据会被删除」，视频笔记上限 100 篇）。所以：
  - 草稿只存在于 `~/.vidpub/profiles/xhs/<account>/`，不在账号云端；
  - 手机 App、用户自己的 Chrome 都看不到；
  - 查看路径：`vidpub open xhs` → 左上「发布笔记」▾ → 草稿箱（草稿 0 篇说明这个 Profile 里确实没有）；
  - 删除 Profile 目录 = 丢草稿 + 退出登录。

### 4. 发布

方式 A：清单批量分发（推荐，多平台/多账号）

```bash
vidpub publish --manifest ./job.json [--concurrency 2]
```

`job.json`：

```json
{
  "video": "/abs/path/demo.mp4",
  "mode": "draft",
  "defaults": {
    "title": "默认标题",
    "description": "默认正文",
    "tags": ["AI", "开源"],
    "cover": "/abs/path/cover.jpg"
  },
  "targets": {
    "xhs": {
      "account": "default",
      "title": "小红书专属标题",
      "tags": ["独立开发"],
      "enabled": true
    }
  }
}
```

- 合并顺序：`targets.<platform>` > `defaults` > 顶层；`enabled: false` 跳过该平台。
- 相对路径按**清单文件所在目录**解析；CLI 快捷参数按当前工作目录解析。
- 每次发布前校验视频/封面文件是否存在、扩展名是否受支持；不存在则该条 `failed`，不影响其他平台。

方式 B：单平台快捷参数

```bash
vidpub publish -p xhs --video ./demo.mp4 --title "标题" \
  [--desc "正文"] [--tags "AI,开源"] [--cover ./cover.jpg] \
  [--mode draft|review|publish] [--account default] [--headed]
```

### 模式语义（默认 draft）

| mode | 行为 | 浏览器 |
| --- | --- | --- |
| `draft` | 填完表单 → 暂存草稿 → `draft_saved` | 无头 |
| `review` | 填完表单、滚到发布按钮 → `ready_for_review` | **有头且保持打开**，CLI 会阻塞直到用户关窗口或 Ctrl+C |
| `publish` | 填完表单 → 点发布 → 等成功 → `published` | 无头（`--headed` 调试） |

**默认安全**：除非用户明确要求“直接发布”，一律用 `draft`。AI 幻觉或敏感内容不应进线上。

## 状态处理策略（Agent 必读）

- `needs_auth` → Cookie 过期或从未登录。调用 `vidpub auth <platform>`，请人类扫码（YouTube 是浏览器 OAuth 授权），再重试。API 适配器（`youtube`）没有浏览器，所以它的 `needs_auth` 不带 `screenshotPath`。
- `needs_captcha` → 平台弹了滑块/短信验证。**不要重试刷接口**（会加重风控）。把 `screenshotPath` 给用户，让其在该账号的 `review` 模式或手动登录里完成验证，然后重试一次。
- `failed` → 看 `error`，并把 `screenshotPath` 附给用户；选择器失效/超时通常需要改 `SELECTORS` 或重试。
- `ready_for_review` → 表单已填好，人工点“发布”。CLI 保持浏览器打开；MCP 模式下不要用 `review`（会阻塞到用户操作结束），改用 `draft` 后让用户自己检查草稿箱。
- `draft_saved` → 草稿在 vidpub 的浏览器 Profile 内（非账号云端）。让用户执行 `vidpub open <platform>`，在窗口里「发布笔记 ▾ → 草稿箱」确认文案/封面，再用 `--mode publish` 发布或在窗口内手动点发布。

## 平台差异（当前实现：mock、xhs、wechat、youtube、youtube-browser、instagram）

- `mock`：本地假平台，用于自测全链路（`examples/job.mock.json`），不联网。
- `youtube`（Data API v3，**无浏览器**）：
  - 首次：设置 `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`（或写 `~/.vidpub/credentials.json`），再 `vidpub auth youtube` 走 OAuth 环回授权，refresh token 自动落盘（0600）
  - 无草稿：`draft` = 上传为**私享** + 返回 Studio 编辑链接；`review` = 私享 + 人工去 Studio 改可见性；`publish` = 公开 + `https://youtu.be/<id>`
  - 配额每次上传 1600 units，默认 10,000/天（约 6 条）；未审核 OAuth 应用只能传私享
  - 配置步骤与常见坑见 `docs/youtube-api-setup.md`
- `youtube-browser`：YouTube Studio 网页版兜底（扫码登录、选择器未校准），仅在没有 API 凭据时用
- `instagram`：网页版上传实验实现（登录后需校准）；推荐改走 Instagram API（无需 FB 主页）
- `wechat`（微信视频号）：
  - 发布页 `https://channels.weixin.qq.com/platform/post/create`；未登录会跳 `login.html`，`status`/`publish` 都能正确判成 `needs_auth`
  - 短标题上限 16 字（超出截断告警）；描述 = 标题 + `--desc`；话题按视频号习惯写成 `#话题#`
  - 草稿能力未确认：找不到草稿按钮时 `--mode draft` 会明确失败并提示改用 `review`，不假装成功
  - 登录态下的选择器尚未实测校准：`vidpub auth wechat` 扫码后跑 `bun run scripts/inspect-elements.ts wechat` 再对照 `src/adapters/wechat.ts` 的 `SELECTORS`
- `xhs`（小红书）：
  - 发布页 `https://creator.xiaohongshu.com/publish/publish`；`vidpub open xhs` 默认落在这里
  - 标题上限 **20 字**，超长自动截断并在 stderr 告警；话题写成 `#标签` 空格结尾
  - 视频上传 + 转码最长等 5 分钟；封面失败不阻塞发布（stderr warn）
  - **草稿是浏览器本地数据**：只在该 Profile 可见，不落到账号，手机端看不到
  - 所有 DOM 选择器集中在 `src/adapters/xhs.ts` 顶部 `SELECTORS`，页面改版时只改这里

## 环境与安全

- 运行时：Bun（`bun run src/cli.ts ...`），浏览器：Patchright + 本地 Google Chrome（缺失时回退自带 Chromium 并告警）。
- 同一 `<platform>/<account>` 不能并发：第二个进程返回 `Profile ... is in use by process <pid>`。等前一个结束或删除 `~/.vidpub/profiles/.../.vidpub.lock`。
- 凭据读取顺序：真实环境变量 > `<cwd>/.env` > `~/.vidpub/.env` > `~/.vidpub/credentials.json`（0600）；空值不会覆盖已有值，`.env` 已在 `.gitignore` 中
- 环境变量：`VIDPUB_HOME`（默认 `~/.vidpub`，测试用）、`VIDPUB_DEBUG=1`（stderr 输出 debug 日志）、`VIDPUB_NO_BROWSER=1`（YouTube OAuth 不自动开浏览器，只打印授权 URL）、`VIDPUB_NO_HOLD=1`（review/open 输出 JSON 后直接关浏览器退出，给 MCP / CI 用；人在现场不要设）。
- 绝不尝试绕过验证码/扫码；遇到即交回人类。

## MCP 配置示例

```json
{
  "mcpServers": {
    "vidpub": {
      "command": "bun",
      "args": ["run", "/Users/you/Projects/my/vidpub/src/mcp.ts"]
    }
  }
}
```

工具：`vidpub_status`、`vidpub_auth`、`vidpub_publish`（参数与 CLI 一一对应，返回值就是上面的 `CliResponse` JSON 字符串）。

## 自测

```bash
bun test                                   # 20 个用例，mock 全链路
VIDPUB_BROWSER_SMOKE=1 bun test            # 额外验证真实 Chrome + Profile 锁
./node_modules/.bin/tsc --noEmit           # 类型检查
bun run scripts/review-hold.check.ts       # review 模式保持窗口 / draft 自动关闭
bun run scripts/xhs-verify-draft.ts        # 打开最新草稿，回读标题/正文/话题/视频
bun run scripts/inspect-elements.ts wechat # 页面改版时 dump 按钮/Tab/输入框（参数：platform [url] [account]）
```
