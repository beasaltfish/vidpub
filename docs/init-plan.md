下面是一份可直接复制保存为 PLAN.md 并交给编码 Agent 执行的完整工程计划书。

项目计划书：vidpub — Agent 原生多平台视频发布 CLI / MCP 工具

1. 项目目标与设计原则

构建一个面向 AI Agent（如 Claude Code、OpenCode 等）和自动化流水线的多平台视频分发工具。

核心设计原则

1. CLI 优先，薄层封装 MCP / Skill：核心逻辑全部收口在 CLI 与 core/ 中，MCP Server 仅做参数转发。
2. Agent 原生 I/O 契约：
  ⚬ stdout 只输出严格合法的 JSON，禁止混入任何调试日志、进度条或 ANSI 颜色码。
  ⚬ 所有运行日志、调试信息统一输出到 stderr。
3. 默认安全（Safe by Default）：默认模式为 draft（填好信息并存草稿），避免 AI 幻觉或敏感词直接发到线上；显式传入 --mode review（停在发布前人工确认）或 --mode publish（直接发布）才执行对应行为。
4. 反检测与持久化登录：基于 Patchright（Chromium 隐身分支）+ 本地真实 Chrome（channel: 'chrome'）+ 持久化用户目录（launchPersistentContext），按 platform/account 隔离 Profile。
5. 人机协同（HITL）：不试图全自动破解验证码或绕过扫码。检测到未登录或风控弹窗时，自动截图并返回结构化状态（needs_auth / needs_captcha），交由上游 Agent 或人类处理。

2. 技术栈与依赖

⚬ 运行时：Bun（兼容 Node.js 20+）+ TypeScript（strict 模式）
⚬ 浏览器自动化：patchright（禁止使用原版 playwright）
⚬ CLI 解析：commander（或 citty）
⚬ 参数校验：zod
⚬ MCP 协议：@modelcontextprotocol/sdk

3. 目录结构

vidpub/
├── package.json
├── tsconfig.json
├── SKILL.md                    # 给 AI Agent 阅读的调用规范
├── src/
│   ├── cli.ts                  # CLI 入口（auth / status / publish）
│   ├── mcp.ts                  # 薄层 MCP Server（stdio 模式）
│   ├── core/
│   │   ├── types.ts            # 核心类型与 Zod Schema
│   │   ├── config.ts           # 路径管理（~/.vidpub/profiles、screenshots）
│   │   ├── logger.ts           # 仅输出到 stderr 的结构化日志
│   │   ├── browser.ts          # Patchright 持久化 Profile 管理器
│   │   └── runner.ts           # 统一调度器（文件校验、多平台并发/串行、异常兜底截图）
│   └── adapters/
│       ├── base.ts             # PlatformAdapter 抽象接口与注册表
│       ├── xhs.ts              # Phase 2：小红书（首个落地平台）
│       ├── wechat.ts           # Phase 4：微信视频号
│       ├── youtube.ts          # Phase 4：YouTube
│       └── instagram.ts        # Phase 4：Instagram
└── examples/
    └── job.example.json        # 多平台发布清单示例


4. 核心接口与契约定义

4.1 CLI 命令规范

# 1. 登录并持久化 Profile（强制有头模式，等待用户扫码直到登录态生效）
vidpub auth <platform> [--account default] [--timeout 180]

# 2. 检查指定账号的登录态是否有效（默认无头模式探活）
vidpub status <platform> [--account default]

# 3. 发布视频（方式 A：通过 JSON 清单批量分发）
vidpub publish --manifest ./job.json

# 4. 发布视频（方式 B：单平台快捷参数）
vidpub publish -p <platform> --video <path> --title <text> [--desc <text>] [--tags "a,b"] [--cover <path>] [--mode draft|review|publish] [--account default]


4.2 多平台任务清单（job.json）

支持 defaults 通用字段 + targets.<platform> 差异化覆盖：

{
  "video": "/abs/path/to/video.mp4",
  "mode": "draft",
  "defaults": {
    "title": "默认标题",
    "description": "默认正文简介",
    "tags": ["AI", "开源"],
    "cover": "/abs/path/to/cover.jpg"
  },
  "targets": {
    "xhs": {
      "account": "default",
      "title": "小红书专属标题",
      "tags": ["小红书", "独立开发"]
    }
  }
}


4.3 标准 JSON 输出协议（stdout）

所有命令最终在 stdout 输出单一 JSON 对象：

export type PublishMode = "draft" | "review" | "publish";

export type PublishStatus =
  | "published"        // 已正式发布
  | "draft_saved"      // 已保存到草稿箱
  | "ready_for_review" // review 模式：已填完表单，浏览器保持打开等待人工点击
  | "needs_auth"       // 未登录或 Cookie 已过期
  | "needs_captcha"    // 触发滑块/短信等风控验证
  | "failed";          // 其他错误（文件不存在、选择器失效、超时等）

export interface PublishResult {
  platform: string;
  account: string;
  status: PublishStatus;
  url?: string;
  screenshotPath?: string; // 失败、needs_auth、needs_captcha 时必须提供现场截图路径
  error?: string;
  durationMs: number;
}

export interface CliResponse<T = unknown> {
  ok: boolean;
  command: "auth" | "status" | "publish";
  data: T;
  error?: string;
}


4.4 PlatformAdapter 接口

export interface AdapterContext {
  page: Page;              // Patchright Page 实例
  account: string;
  headless: boolean;
  screenshotDir: string;
  takeScreenshot: (label: string) => Promise<string>;
}

export interface NormalizedPayload {
  videoPath: string;       // 已校验存在的绝对路径
  coverPath?: string;      // 已校验存在的绝对路径
  title: string;
  description: string;
  tags: string[];
  mode: PublishMode;
}

export interface PlatformAdapter {
  readonly name: string;

  /** 检查当前 Profile 是否已登录 */
  checkAuth(ctx: AdapterContext): Promise<boolean>;

  /** 打开登录页，等待用户手动扫码/登录，直到检测到登录成功或超时 */
  login(ctx: AdapterContext, timeoutSec: number): Promise<boolean>;

  /** 执行视频上传、文案填充与对应 mode 的收尾动作 */
  publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">>;
}


5. 浏览器与 Profile 管理规范（src/core/browser.ts）

1. Profile 目录结构：~/.vidpub/profiles/<platform>/<account>/。
2. 启动参数：
  ⚬ 使用 chromium.launchPersistentContext(profileDir, options)。
  ⚬ 默认 channel: 'chrome'（若系统未安装 Chrome，则回退到 Patchright 自带 Chromium 并通过 stderr 记录警告）。
  ⚬ 视口设为常见桌面分辨率（如 1440x900）。
3. 有头 / 无头切换规则：
  ⚬ auth 命令：强制 headless: false。
  ⚬ status 命令：默认 headless: true。
  ⚬ publish 命令：review 模式强制 headless: false 且执行完毕后不关闭浏览器（挂起等待进程收到 SIGINT 或用户手动关闭窗口）；draft 和 publish 模式默认 headless: true（支持 --headed 调试覆盖）。
4. 并发锁保护：同一 <platform>/<account> 目录不可并发启动。启动前检测锁状态或捕获 Playwright Profile 占用异常，返回清晰错误信息。

6. 分阶段实施路线（严格按序执行）

Phase 1：底座搭建（优先完成并验证）

1. 初始化 package.json、tsconfig.json，安装 patchright、commander、zod。
2. 实现 core/types.ts、core/config.ts、core/logger.ts。
3. 实现 core/browser.ts（含持久化 Profile、自动截图辅助函数 takeScreenshot）。
4. 实现 adapters/base.ts（接口与 Adapter 注册表）及一个 mock Adapter 用于跑通全链路测试。
5. 实现 core/runner.ts 与 cli.ts，支持 auth、status、publish 三个命令。
6. 验收标准：
  ⚬ 运行 bun run src/cli.ts status mock 输出严格合法的 JSON 到 stdout。
  ⚬ 运行 bun run src/cli.ts publish --manifest examples/job.example.json 能正确校验视频路径、合并 defaults 与 targets 字段，并返回标准 CliResponse。

Phase 2：首个真实平台 — 小红书（src/adapters/xhs.ts）

1. 目标入口：[https://creator.xiaohongshu.com/publish/publish](https://creator.xiaohongshu.com/publish/publish)（创作者服务平台视频发布页）。
2. 将所有 DOM 选择器集中定义在文件顶部的 SELECTORS 常量对象中，便于后续页面改版时快速维护。
3. 实现 checkAuth：访问发布页，判断是否被重定向到登录页或出现登录弹窗。
4. 实现 login：打开登录页，轮询等待跳转至创作者后台首页/发布页（超时返回 false）。
5. 实现 publish：
  ⚬ 先调 checkAuth，未登录直接截图并返回 status: "needs_auth"。
  ⚬ 切换到“上传视频”Tab，通过 setInputFiles(payload.videoPath) 上传视频。
  ⚬ 等待视频上传与转码完成（设置合理超时，如 5 分钟）。
  ⚬ 填入标题（注意小红书 20 字限制，超长时安全截断并在 stderr 警告）、正文、话题标签（#tag）。
  ⚬ 如有 coverPath，执行封面上传。
  ⚬ 按 mode 收尾：
    ⚬ draft：点击“暂存离开”/存草稿，确认成功提示后返回 draft_saved。
    ⚬ review：滚到发布按钮位置，返回 ready_for_review 并保持窗口打开。
    ⚬ publish：点击“发布”，等待发布成功跳转后返回 published。
  ⚬ 任意步骤异常时，自动调用 takeScreenshot("xhs-error") 并返回 failed 及截图路径。
6. 验收标准：人工执行 vidpub auth xhs 扫码成功后，执行 vidpub status xhs 返回 true，再执行 --mode draft 成功在小红书草稿箱看到视频与文案。

Phase 3：薄层 MCP Server 与 Agent Skill

1. 实现 src/mcp.ts（基于 @modelcontextprotocol/sdk，stdio 传输），暴露 3 个 Tool：
  ⚬ vidpub_status
  ⚬ vidpub_publish
  ⚬ vidpub_auth（提示用户将在本地弹出浏览器窗口扫码）
2. 编写 SKILL.md，清晰说明 CLI 用法、JSON 清单格式、常见 status（尤其是 needs_auth / needs_captcha）的处理策略。

Phase 4：横向扩展其他平台（待 Phase 2 跑稳后逐个推进）

⚬ src/adapters/wechat.ts（微信视频号助手 [https://channels.weixin.qq.com/platform/post/create](https://channels.weixin.qq.com/platform/post/create)）
⚬ src/adapters/youtube.ts（评估走 YouTube Data API v3 或 Patchright Studio 上传）
⚬ src/adapters/instagram.ts（评估走 Instagram Graph API 或 Patchright）

7. 给编码 Agent 的执行约束

⚬ 先做 Phase 1，不要一次性把 4 个平台都写完。Phase 1 通过自测后，再进入 Phase 2。
⚬ 严禁污染 stdout：所有 console.log 只能出现在 cli.ts 最终输出 JSON 的唯一一处，其余全部使用 logger.ts（写向 stderr）。
⚬ 选择器防御性编程：优先使用语义化定位（getByRole、getByText、getByPlaceholder、属性选择器），避免依赖易变的混淆 CSS 类名（如 .css-1a2b3c）。
⚬ 错误必须带现场：任何自动化步骤失败，必须在关闭浏览器前截图保存到 ~/.vidpub/screenshots/ 并将路径写入 PublishResult.screenshotPath。