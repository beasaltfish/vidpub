import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { AuthRequiredError, type AdapterContext, type PlatformAdapter } from "./base.ts";
import { googleCredentials, writeCredentials } from "../core/credentials.ts";
import { logger } from "../core/logger.ts";
import type { NormalizedPayload, PublishMode, PublishResult } from "../core/types.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const VIDEOS_URL = "https://www.googleapis.com/upload/youtube/v3/videos";
const THUMBNAIL_URL = "https://www.googleapis.com/upload/youtube/v3/thumbnails/set";

const SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
];

/** YouTube hard limits. */
const TITLE_LIMIT = 100;
const DESCRIPTION_LIMIT = 5_000;
const TAGS_CHAR_BUDGET = 450;
const DEFAULT_CATEGORY_ID = "22"; // People & Blogs

interface TokenState {
  accessToken: string;
  expiresAt: number;
}

let cachedToken: TokenState | undefined;

/** Exposed for tests. */
export function resetTokenCache(): void {
  cachedToken = undefined;
}

/** YouTube has no drafts: anything short of `publish` is uploaded privately. */
export function privacyForMode(mode: PublishMode): "public" | "private" {
  return mode === "publish" ? "public" : "private";
}

function requireClient(): { clientId: string; clientSecret: string } {
  const { clientId, clientSecret } = googleCredentials();
  if (!clientId || !clientSecret) {
    const missing = [!clientId && "GOOGLE_CLIENT_ID", !clientSecret && "GOOGLE_CLIENT_SECRET"].filter(Boolean);
    throw new Error(
      `缺少 ${missing.join(" 和 ")}。在 Google Cloud 启用 YouTube Data API v3 并创建 OAuth Desktop 客户端，` +
        "然后把凭据放进环境变量、<cwd>/.env、~/.vidpub/.env 或 ~/.vidpub/credentials.json。步骤见 docs/youtube-api-setup.md。",
    );
  }
  return { clientId, clientSecret };
}

async function refreshAccessToken(): Promise<string> {
  const { clientId, clientSecret } = requireClient();
  const { refreshToken } = googleCredentials();
  if (!refreshToken) {
    throw new AuthRequiredError("YouTube 未授权：先运行 vidpub auth youtube 完成 Google 授权。");
  }

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new AuthRequiredError(
      `刷新 YouTube access token 失败（HTTP ${response.status}）：${text.slice(0, 300)}。` +
        "可能是授权已被撤销，重新运行 vidpub auth youtube。",
    );
  }

  const json = (await response.json()) as { access_token: string; expires_in: number };
  cachedToken = {
    accessToken: json.access_token,
    expiresAt: Date.now() + Math.max(0, json.expires_in - 60) * 1_000,
  };
  return json.access_token;
}

export async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.accessToken;
  return refreshAccessToken();
}

/* ------------------------------------------------------------------ */
/* OAuth (loopback redirect, Desktop client)                           */
/* ------------------------------------------------------------------ */

function openInBrowser(url: string): void {
  if (process.env.VIDPUB_NO_BROWSER === "1") {
    logger.warn("VIDPUB_NO_BROWSER=1：请手动打开下面的授权 URL", { authUrl: url });
    return;
  }
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => logger.warn("无法自动打开浏览器，请手动访问授权 URL", { url }));
    child.unref();
  } catch {
    logger.warn("无法自动打开浏览器，请手动访问授权 URL", { url });
  }
}

function waitForCode(server: http.Server, expectedState: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      server.close();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Google 授权在 ${Math.round(timeoutMs / 1_000)}s 内未完成`));
    }, timeoutMs);

    server.on("request", (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const state = url.searchParams.get("state");

      if (error) {
        response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        response.end(`<h2>授权失败</h2><p>${error}</p>`);
        cleanup();
        reject(new Error(`Google 授权失败：${error}`));
        return;
      }
      if (!code) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("not found");
        return;
      }
      if (state !== expectedState) {
        response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        response.end("state mismatch");
        cleanup();
        reject(new Error("OAuth state 不匹配，请重试"));
        return;
      }

      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<h2>vidpub 授权完成</h2><p>可以关闭这个窗口了。</p>");
      cleanup();
      resolve(code);
    });
  });
}

async function runOAuth(timeoutSec: number): Promise<void> {
  const { clientId, clientSecret } = requireClient();

  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/`;
  const state = randomUUID();

  const authUrl = `${AUTH_URL}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
  }).toString()}`;

  const codePromise = waitForCode(server, state, timeoutSec * 1_000);
  logger.info("请在浏览器里选择要发布到的 YouTube 频道并授权", { authUrl });
  openInBrowser(authUrl);

  let code: string;
  try {
    code = await codePromise;
  } finally {
    server.close();
  }

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`用授权码换 token 失败（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }

  const json = (await response.json()) as {
    access_token: string;
    expires_in: number;
    refresh_token?: string;
  };
  if (!json.refresh_token) {
    throw new Error(
      "Google 没有返回 refresh_token。请先到 https://myaccount.google.com/permissions 撤销旧的 vidpub 授权，再重新授权。",
    );
  }

  const file = writeCredentials({ google: { refreshToken: json.refresh_token } });
  cachedToken = {
    accessToken: json.access_token,
    expiresAt: Date.now() + Math.max(0, json.expires_in - 60) * 1_000,
  };
  logger.info("YouTube 授权已保存（0600）", { file });
}

/* ------------------------------------------------------------------ */
/* Upload                                                              */
/* ------------------------------------------------------------------ */

interface VideoMetadata {
  snippet: {
    title: string;
    description: string;
    tags: string[];
    categoryId: string;
  };
  status: {
    privacyStatus: "public" | "private";
    selfDeclaredMadeForKids: boolean;
  };
}

function truncate(value: string, limit: number, label: string): string {
  const chars = Array.from(value.trim());
  if (chars.length <= limit) return value.trim();
  const clipped = chars.slice(0, limit).join("");
  logger.warn(`${label} 超过 YouTube 上限 ${limit} 字，已截断`, { original: value, clipped });
  return clipped;
}

/** YouTube counts tags as one comma-joined string; keep it under the budget. */
function fitTags(tags: string[]): string[] {
  const fitted: string[] = [];
  let used = 0;
  for (const raw of tags) {
    const tag = raw.trim().replace(/^#+/, "").trim();
    if (!tag) continue;
    if (used + tag.length + 1 > TAGS_CHAR_BUDGET) {
      logger.warn("YouTube 标签总长度超限，后面的标签被丢弃", { dropped: raw });
      break;
    }
    fitted.push(tag);
    used += tag.length + 1;
  }
  return fitted;
}

export function buildMetadata(payload: NormalizedPayload): VideoMetadata {
  return {
    snippet: {
      title: truncate(payload.title, TITLE_LIMIT, "标题"),
      description: truncate(payload.description, DESCRIPTION_LIMIT, "描述"),
      tags: fitTags(payload.tags),
      categoryId: DEFAULT_CATEGORY_ID,
    },
    status: {
      privacyStatus: privacyForMode(payload.mode),
      selfDeclaredMadeForKids: false,
    },
  };
}

interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    errors?: Array<{ reason?: string; message?: string }>;
  };
}

function explainGoogleError(status: number, body: string, action: string): Error {
  let parsed: GoogleErrorBody | undefined;
  try {
    parsed = JSON.parse(body) as GoogleErrorBody;
  } catch {
    /* keep raw */
  }
  const reason = parsed?.error?.errors?.[0]?.reason ?? "";
  const message = parsed?.error?.message ?? body.slice(0, 300);

  if (reason === "quotaExceeded" || reason === "uploadLimitExceeded") {
    return new Error(
      `${action}：YouTube 配额用尽（默认每天约 6 次上传）。明天的配额重置后再试，或在 Google Cloud 申请提额。原始信息：${message}`,
    );
  }
  if (status === 401) {
    return new AuthRequiredError(`${action}：凭据失效（HTTP 401），重新运行 vidpub auth youtube。${message}`);
  }
  return new Error(`${action}（HTTP ${status}，${reason || "unknown"}）：${message}`);
}

async function initiateUpload(token: string, payload: NormalizedPayload): Promise<string> {
  const metadata = buildMetadata(payload);
  const size = fs.statSync(payload.videoPath).size;

  const response = await fetch(`${VIDEOS_URL}?uploadType=resumable&part=snippet,status`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "video/*",
      "x-upload-content-length": String(size),
    },
    body: JSON.stringify(metadata),
  });

  if (!response.ok) {
    throw explainGoogleError(response.status, await response.text(), "初始化上传失败");
  }
  const location = response.headers.get("location");
  if (!location) throw new Error("YouTube 没有返回 resumable upload URL");
  return location;
}

const CHUNK_SIZE = 8 * 1024 * 1024;

async function putChunk(
  uploadUrl: string,
  chunk: Uint8Array,
  offset: number,
  total: number,
  attempt = 0,
): Promise<Response> {
  try {
    return await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "content-length": String(chunk.byteLength),
        "content-range": `bytes ${offset}-${offset + chunk.byteLength - 1}/${total}`,
      },
      body: chunk as unknown as BodyInit,
      signal: AbortSignal.timeout(180_000),
    });
  } catch (error) {
    if (attempt >= 2) throw error;
    logger.warn("上传分片失败，重试", {
      offset,
      attempt: attempt + 1,
      error: error instanceof Error ? error.message : String(error),
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    return putChunk(uploadUrl, chunk, offset, total, attempt + 1);
  }
}

/**
 * Resumable upload, sent as bounded chunks. Streaming the whole file in one
 * request looked fine locally but hung against Google's endpoint, so we do the
 * officially supported chunk loop instead: 308 = keep going, 200/201 = done.
 */
export async function putVideo(
  uploadUrl: string,
  videoPath: string,
  options: { chunkSize?: number } = {},
): Promise<{ id: string }> {
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  const total = fs.statSync(videoPath).size;
  if (total === 0) throw new Error(`视频文件为空：${videoPath}`);

  const handle = fs.openSync(videoPath, "r");
  try {
    let offset = 0;
    while (offset < total) {
      const size = Math.min(chunkSize, total - offset);
      const buffer = Buffer.allocUnsafe(size);
      fs.readSync(handle, buffer, 0, size, offset);

      const response = await putChunk(uploadUrl, buffer, offset, total);

      if (response.status === 308) {
        // Resume from what the server actually stored.
        const range = response.headers.get("range");
        const received = range ? Number(range.split("-").at(-1)) + 1 : offset + size;
        offset = Number.isFinite(received) && received > offset ? received : offset + size;
        await response.body?.cancel();
        continue;
      }

      const body = await response.text();
      if (!response.ok) throw explainGoogleError(response.status, body, "上传视频失败");
      const json = JSON.parse(body) as { id?: string };
      if (!json.id) throw new Error(`上传完成但响应里没有 video id：${body.slice(0, 300)}`);
      return { id: json.id };
    }
    throw new Error("所有分片都发送完了，但 YouTube 没有返回 video id");
  } finally {
    fs.closeSync(handle);
  }
}

async function setThumbnail(token: string, videoId: string, coverPath: string): Promise<void> {
  const contentType = path.extname(coverPath).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
  const response = await fetch(`${THUMBNAIL_URL}?videoId=${encodeURIComponent(videoId)}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType },
    body: fs.readFileSync(coverPath),
  });
  if (!response.ok) {
    logger.warn("缩略图设置失败（频道未验证或图片超 2MB 时会这样）", {
      status: response.status,
      body: (await response.text()).slice(0, 200),
    });
    return;
  }
  logger.info("缩略图已设置", { videoId });
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const youtubeAdapter: PlatformAdapter = {
  name: "youtube",
  requiresBrowser: false,

  async checkAuth(): Promise<boolean> {
    try {
      await accessToken();
      return true;
    } catch {
      return false;
    }
  },

  async login(_ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    await runOAuth(timeoutSec);
    return true;
  },

  async publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">> {
    const token = await accessToken();
    logger.info("YouTube 上传开始", {
      mode: payload.mode,
      privacy: privacyForMode(payload.mode),
      sizeBytes: fs.statSync(payload.videoPath).size,
    });

    const uploadUrl = await initiateUpload(token, payload);
    const video = await putVideo(uploadUrl, payload.videoPath);
    const studioUrl = `https://studio.youtube.com/video/${video.id}/edit`;

    if (payload.coverPath) {
      await setThumbnail(token, video.id, payload.coverPath).catch((error: unknown) => {
        logger.warn("缩略图上传异常，继续", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (payload.mode === "publish") {
      const url = `https://youtu.be/${video.id}`;
      logger.info("YouTube 已公开发布", { url });
      return { platform: "youtube", account: ctx.account, status: "published", url };
    }

    if (payload.mode === "draft") {
      logger.warn(
        "YouTube 没有草稿：已上传为「私享」视频。可在 Studio 里改可见性或删除，" +
          "它不会出现在你的频道公开页面。",
        { studioUrl },
      );
      return { platform: "youtube", account: ctx.account, status: "draft_saved", url: studioUrl };
    }

    logger.info("review 模式：视频已上传为「私享」，请在 Studio 里确认后手动改为公开", { studioUrl });
    return { platform: "youtube", account: ctx.account, status: "ready_for_review", url: studioUrl };
  },
};
