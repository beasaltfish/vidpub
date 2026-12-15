import { z } from "zod";

/** How the adapter should finish a publish job. */
export const PublishModeSchema = z.enum(["draft", "review", "publish"]);
export type PublishMode = z.infer<typeof PublishModeSchema>;

export const PublishStatusSchema = z.enum([
  "published", // 已正式发布
  "draft_saved", // 已保存到草稿箱
  "ready_for_review", // review 模式：表单已填完，浏览器保持打开等待人工点击
  "needs_auth", // 未登录或 Cookie 已过期
  "needs_captcha", // 触发滑块/短信等风控验证
  "failed", // 其他错误（文件不存在、选择器失效、超时等）
]);
export type PublishStatus = z.infer<typeof PublishStatusSchema>;

/** Statuses that mean the job reached its intended end state. */
export const SUCCESS_STATUSES: ReadonlySet<PublishStatus> = new Set([
  "published",
  "draft_saved",
  "ready_for_review",
]);

const TagsSchema = z.array(z.string().min(1));

/**
 * Per-platform block inside a manifest. Every field is optional because
 * anything omitted falls back to `defaults` and then to the top level.
 */
export const TargetConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    account: z.string().min(1).optional(),
    mode: PublishModeSchema.optional(),
    video: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    tags: TagsSchema.optional(),
    cover: z.string().min(1).optional(),
  })
  .strict();
export type TargetConfig = z.infer<typeof TargetConfigSchema>;

const JobDefaultsSchema = TargetConfigSchema.omit({ enabled: true, account: true, mode: true }).strict();
export type JobDefaults = z.infer<typeof JobDefaultsSchema>;

export const ManifestSchema = z
  .object({
    video: z.string().min(1),
    mode: PublishModeSchema.default("draft"),
    defaults: JobDefaultsSchema.optional(),
    targets: z.record(z.string().min(1), TargetConfigSchema),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

/** Fully resolved job handed to an adapter. All paths are absolute. */
export interface NormalizedPayload {
  videoPath: string;
  coverPath?: string;
  title: string;
  description: string;
  tags: string[];
  mode: PublishMode;
}

export interface PublishResult {
  platform: string;
  account: string;
  status: PublishStatus;
  url?: string;
  /** Path to a screenshot captured before the browser was closed. */
  screenshotPath?: string;
  error?: string;
  durationMs: number;
}

export type CliCommand = "auth" | "status" | "publish" | "open" | "unknown";

export interface CliResponse<T = unknown> {
  ok: boolean;
  command: CliCommand;
  data: T | null;
  error?: string;
}

export interface StatusData {
  platform: string;
  account: string;
  authed: boolean;
  profileDir: string;
  screenshotPath?: string;
  durationMs: number;
}

export interface AuthData {
  platform: string;
  account: string;
  authed: boolean;
  profileDir: string;
  screenshotPath?: string;
  durationMs: number;
}

export interface PublishData {
  mode?: PublishMode;
  results: PublishResult[];
}

export interface OpenData {
  platform: string;
  account: string;
  url: string;
  profileDir: string;
  durationMs: number;
}
