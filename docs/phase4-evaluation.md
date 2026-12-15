# Phase 4 平台方案评估（YouTube / Instagram）

结论先说：**视频号已实现（浏览器路径，与小红书同构）；YouTube 和 Instagram 都建议走官方 API，浏览器路径只作兜底。两者都需要你先提供凭据，所以本期不写代码，只记录取舍。**

## 视频号（已实现，`src/adapters/wechat.ts`）

- 路径：Patchright + 视频号助手网页版（`channels.weixin.qq.com/platform/post/create`）。
- 登录：`vidpub auth wechat` 弹窗扫码，Profile 隔离在 `~/.vidpub/profiles/wechat/default`。
- 已验证：未登录时 `status` → `authed:false`、`publish` → `needs_auth` + 现场截图（截图确认是扫码登录页）。
- 未验证：登录态下的发布表单选择器（标题/描述/发表按钮），需要用 `bun run scripts/inspect-elements.ts wechat` 实测后校准 `SELECTORS`。
- 草稿：视频号是否支持网页端草稿尚不确定；`--mode draft` 找不到草稿按钮时会明确报错并提示改用 `review`，不会静默假成功。

## YouTube：推荐 Data API v3（不是浏览器）

| | Data API v3 `videos.insert` | Patchright 驱动 Studio |
| --- | --- | --- |
| 稳定性 | 强契约（JSON 错误码），无 UI 依赖 | Studio UI 常改，选择器维护成本高 |
| 凭据 | Google Cloud 项目 + OAuth 客户端 + refresh token（每频道一份） | 只需一次扫码登录 |
| 配额 | 每次上传 1600 units，默认配额 10000/天 ≈ 6 条/天（可申请提额） | 无配额 |
| 发布限制 | 未通过审核的 OAuth 应用：上传强制 `private`，审核通过后可选 `public` | 无此限制 |
| 草稿 | 无草稿概念，落成 `private` 视频即可等价 | Studio 有草稿，但同样浏览器本地 |

取舍：YouTube 的“配额 + 审核”是硬约束但可预期；Studio 的 UI 风险和风控不可控。**建议 API 优先**，把 `draft` 映射为 `privacyStatus: private`，`review` 映射为 `private` 并在 JSON 返回 `url` 让人类在 YouTube Studio 里确认后手动改公开。实现前提：你提供一个 Google Cloud 项目与 OAuth 凭据。

## Instagram：推荐 Graph API，且仅 Business/Creator 账号

- Reels 发布是两段式：`POST /{ig-user-id}/media`（`media_type=REELS`, `video_url` 需公网可访问）→ 轮询容器状态 → `POST /{ig-user-id}/media_publish`。
- 因此需要：Meta App（Instagram 产品）、专业账号的长期 access token（60 天刷新）、以及一个**公网可访问的视频 URL**（Cloudflare R2 公网桶或预签名 URL 即可，本地文件不行）。
- 凭据一律走环境变量或 `~/.vidpub/credentials.json`（0600），**绝不写进代码或仓库**；竞品/示例里只放 `.env.example` 的键名。
- 浏览器路径（instagram.com 网页上传）也能做，但 IG 对自动化登录/上传的风控更激进，且 2FA 常态化；不建议作为主路径。
- **更正**：自 2024 年的 "Instagram API with Instagram Login" 起，专业账号（Creator/Business）**不再强制绑定 Facebook 主页**，可用 Instagram 登录直接授权，scope 为 `instagram_business_basic` + `instagram_business_content_publish`，长效 token 60 天需刷新。旧的 "Instagram API with Facebook Login" 才需要 Page。
- 自用（自己的账号）不需要 App Review：把账号加为应用的测试者即可调发布接口。
- 结论：等你有 Meta 应用凭据 + 视频托管 URL 后再实现；`draft` 无对应能力（IG 无草稿 API），只能 `publish`，所以默认模式必须显式要求。

## 落地顺序建议

1. 先按本期结果把 `wechat` 的登录态选择器校准（一次扫码即可，同 xhs 的方法）。
2. YouTube 走 API：新增 `requiresBrowser: false` 的适配器，复用现有 runner 的校验/并发/JSON 契约。
3. Instagram 走 Graph API：同上，但需要额外的 `video_url` 字段（manifest 支持 `videoUrl` 即可，不必改 runner 主干）。
