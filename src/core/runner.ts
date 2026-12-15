import fs from "node:fs";
import path from "node:path";
import type { Page } from "patchright";
import {
  AuthRequiredError,
  CaptchaRequiredError,
  getAdapter,
  listAdapters,
  type AdapterContext,
  type PlatformAdapter,
} from "../adapters/index.ts";
import {
  expandPath,
  IMAGE_EXTENSIONS,
  isFile,
  profileDir,
  screenshotsDir,
  VIDEO_EXTENSIONS,
} from "./config.ts";
import { createScreenshotter, launchBrowser, type BrowserSession } from "./browser.ts";
import { errorDetails, errorMessage, logger } from "./logger.ts";
import {
  ManifestSchema,
  SUCCESS_STATUSES,
  type AuthData,
  type CliResponse,
  type Manifest,
  type NormalizedPayload,
  type OpenData,
  type PublishData,
  type PublishMode,
  type PublishResult,
  type StatusData,
  type TargetConfig,
} from "./types.ts";

/** Bad user input: reported as a structured CLI error, never a stack trace. */
export class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

export interface BrowserTarget {
  platform: string;
  account: string;
  headless: boolean;
}

export interface PublishJob extends BrowserTarget {
  mode: PublishMode;
  video: string;
  cover?: string;
  title: string;
  description: string;
  tags: string[];
}

export interface PublishCommandOptions {
  manifest?: string;
  platform?: string;
  video?: string;
  title?: string;
  description?: string;
  /** Comma separated: "AI,开源" */
  tags?: string;
  cover?: string;
  mode?: string;
  account?: string;
  /** Debug override: force a visible window for draft/publish. */
  headed?: boolean;
  concurrency?: number;
}

/* ------------------------------------------------------------------ */
/* Session bookkeeping (review mode leaves a window open)              */
/* ------------------------------------------------------------------ */

const openSessions = new Set<BrowserSession>();

export function hasOpenSessions(): boolean {
  return openSessions.size > 0;
}

export async function closeAllSessions(): Promise<void> {
  const sessions = [...openSessions];
  openSessions.clear();
  await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
}

/**
 * review mode: the caller has already printed its JSON and now waits until the
 * human closes the window (or sends SIGINT, handled by the CLI).
 */
export async function waitForReviewToEnd(): Promise<void> {
  if (openSessions.size === 0) return;
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (openSessions.size === 0) {
        clearInterval(timer);
        resolve();
      }
    }, 1_000);
  });
}

/* ------------------------------------------------------------------ */
/* Input resolution                                                    */
/* ------------------------------------------------------------------ */

function splitTags(input: string | undefined): string[] {
  if (!input) return [];
  return input
    .split(",")
    .map((tag) => tag.trim().replace(/^#+/, ""))
    .filter((tag) => tag.length > 0);
}

function headlessFor(mode: PublishMode, headed: boolean | undefined): boolean {
  if (mode === "review") return false; // review always needs a visible window
  return !headed;
}

function parseMode(raw: string | undefined, fallback: PublishMode): PublishMode {
  if (raw === undefined || raw === "") return fallback;
  const value = raw.trim();
  if (value === "draft" || value === "review" || value === "publish") return value;
  throw new InputError(`Invalid mode "${raw}". Expected draft | review | publish.`);
}

function resolveCover(value: string | undefined, baseDir: string): string | undefined {
  if (!value) return undefined;
  return expandPath(value, baseDir);
}

function jobFromManifest(
  manifest: Manifest,
  platform: string,
  target: TargetConfig,
  baseDir: string,
  overrides: PublishCommandOptions,
): PublishJob {
  const mode = overrides.mode ? parseMode(overrides.mode, manifest.mode) : (target.mode ?? manifest.mode);
  const defaults = manifest.defaults ?? {};
  return {
    platform,
    account: overrides.account ?? target.account ?? "default",
    headless: headlessFor(mode, overrides.headed),
    mode,
    video: expandPath(target.video ?? manifest.video, baseDir),
    cover: resolveCover(target.cover ?? defaults.cover, baseDir),
    title: (target.title ?? defaults.title ?? "").trim(),
    description: target.description ?? defaults.description ?? "",
    tags: target.tags ?? defaults.tags ?? [],
  };
}

/** Turn CLI flags or a manifest into concrete jobs. Throws InputError. */
export function resolveJobs(options: PublishCommandOptions): PublishJob[] {
  const wantsManifest = Boolean(options.manifest);
  const wantsSingle = Boolean(options.platform || options.video || options.title);

  if (wantsManifest && wantsSingle) {
    throw new InputError("Use either --manifest or -p/--platform with --video/--title, not both.");
  }

  if (wantsManifest) {
    const manifestPath = expandPath(options.manifest!);
    if (!isFile(manifestPath)) throw new InputError(`Manifest not found: ${manifestPath}`);

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (error) {
      throw new InputError(`Manifest is not valid JSON: ${errorMessage(error)}`);
    }

    const parsed = ManifestSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      throw new InputError(`Manifest failed validation: ${issues}`);
    }

    const enabled = Object.entries(parsed.data.targets).filter(([, target]) => target.enabled !== false);
    if (enabled.length === 0) throw new InputError("Manifest has no enabled targets.");

    const baseDir = path.dirname(manifestPath);
    return enabled.map(([platform, target]) =>
      jobFromManifest(parsed.data, platform, target, baseDir, options),
    );
  }

  if (!options.platform) {
    throw new InputError("publish needs --manifest <path> or -p/--platform <name>.");
  }
  if (!options.video) throw new InputError("--video <path> is required with --platform.");
  if (!options.title) throw new InputError("--title <text> is required with --platform.");

  const mode = parseMode(options.mode, "draft");
  return [
    {
      platform: options.platform,
      account: options.account ?? "default",
      headless: headlessFor(mode, options.headed),
      mode,
      video: expandPath(options.video),
      cover: resolveCover(options.cover, process.cwd()),
      title: options.title.trim(),
      description: options.description ?? "",
      tags: splitTags(options.tags),
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Adapter contexts                                                    */
/* ------------------------------------------------------------------ */

/** Placeholder page for browserless adapters; any access is a bug. */
const nullPage = new Proxy({} as Page, {
  get(_target, property) {
    throw new Error(
      `This adapter runs without a browser but tried to use page.${String(property)}. ` +
        `Set requiresBrowser = true or stop touching the page.`,
    );
  },
});

function makeContext(adapter: PlatformAdapter, target: BrowserTarget, session?: BrowserSession): AdapterContext {
  const screenshotDir = screenshotsDir(target.platform, target.account);
  if (session) {
    return {
      page: session.page,
      account: target.account,
      headless: target.headless,
      screenshotDir,
      takeScreenshot: createScreenshotter(session.page, target.platform, target.account),
    };
  }
  return {
    page: nullPage,
    account: target.account,
    headless: target.headless,
    screenshotDir,
    takeScreenshot: async (label: string) => {
      logger.warn("Screenshot skipped: adapter runs without a browser", {
        adapter: adapter.name,
        label,
      });
      return undefined;
    },
  };
}

async function createSession(target: BrowserTarget): Promise<BrowserSession> {
  const session = await launchBrowser({
    platform: target.platform,
    account: target.account,
    headless: target.headless,
  });
  openSessions.add(session);
  // The human may just close the window: that must end the review wait too.
  session.context.once("close", () => openSessions.delete(session));
  const originalClose = session.close.bind(session);
  session.close = async () => {
    openSessions.delete(session);
    await originalClose();
  };
  return session;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function validateJob(job: PublishJob): string[] {
  const problems: string[] = [];
  if (!isFile(job.video)) {
    problems.push(`Video file not found: ${job.video}`);
  } else if (!VIDEO_EXTENSIONS.has(path.extname(job.video).toLowerCase())) {
    problems.push(`Unsupported video extension "${path.extname(job.video)}" (${job.video})`);
  }
  if (job.cover) {
    if (!isFile(job.cover)) problems.push(`Cover file not found: ${job.cover}`);
    else if (!IMAGE_EXTENSIONS.has(path.extname(job.cover).toLowerCase())) {
      problems.push(`Unsupported cover extension "${path.extname(job.cover)}" (${job.cover})`);
    }
  }
  if (!job.title) problems.push("Title is required (manifest defaults.title or target.title).");
  if (job.title.length > 1000) problems.push("Title is unreasonably long (max 1000 characters).");
  return problems;
}

function unknownPlatformMessage(platform: string): string {
  return `Unknown platform "${platform}". Known platforms: ${listAdapters().join(", ") || "(none registered)"}`;
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

async function executeJob(job: PublishJob): Promise<PublishResult> {
  const startedAt = Date.now();
  const base = { platform: job.platform, account: job.account };
  const finish = (result: Omit<PublishResult, "durationMs">): PublishResult => ({
    ...result,
    durationMs: Date.now() - startedAt,
  });

  const problems = validateJob(job);
  if (problems.length > 0) {
    logger.error("Job validation failed", { platform: job.platform, account: job.account, problems });
    return finish({ ...base, status: "failed", error: problems.join("; ") });
  }

  const adapter = getAdapter(job.platform);
  if (!adapter) {
    logger.error("Unknown platform", { platform: job.platform });
    return finish({ ...base, status: "failed", error: unknownPlatformMessage(job.platform) });
  }

  const payload: NormalizedPayload = {
    videoPath: job.video,
    ...(job.cover ? { coverPath: job.cover } : {}),
    title: job.title,
    description: job.description,
    tags: job.tags,
    mode: job.mode,
  };

  let session: BrowserSession | undefined;
  let ctx: AdapterContext | undefined;
  let keepOpen = false;

  try {
    session = adapter.requiresBrowser === false ? undefined : await createSession(job);
    ctx = makeContext(adapter, job, session);

    logger.info("Checking auth", { platform: job.platform, account: job.account });
    if (!(await adapter.checkAuth(ctx))) {
      const screenshotPath = await ctx.takeScreenshot(`${job.platform}-needs-auth`);
      logger.warn("Authentication required", {
        platform: job.platform,
        account: job.account,
        screenshotPath,
      });
      return finish({
        ...base,
        status: "needs_auth",
        screenshotPath,
        error: `Not logged in for ${job.platform}/${job.account}. Run: vidpub auth ${job.platform} --account ${job.account}`,
      });
    }

    logger.info("Publishing", { platform: job.platform, account: job.account, mode: job.mode });
    const result = await adapter.publish(ctx, payload);
    if (result.status === "draft_saved") {
      logger.warn(
        `草稿只存在 vidpub 的浏览器 Profile 里（平台把草稿存为浏览器本地数据），不是账号云端。` +
          `查看/发布请运行：vidpub open ${job.platform} --account ${job.account}`,
        { platform: job.platform, account: job.account },
      );
    }
    keepOpen = job.mode === "review" && !job.headless && result.status === "ready_for_review";
    if (keepOpen) {
      logger.info("Browser left open for manual review", {
        platform: job.platform,
        account: job.account,
        profileDir: profileDir(job.platform, job.account),
      });
    }
    logger.info("Job finished", {
      platform: job.platform,
      account: job.account,
      status: result.status,
      url: result.url,
    });
    return finish(result);
  } catch (error) {
    const isCaptcha = error instanceof CaptchaRequiredError;
    const isAuth = error instanceof AuthRequiredError;
    const status = isCaptcha ? "needs_captcha" : isAuth ? "needs_auth" : "failed";
    const screenshotPath = ctx
      ? await ctx.takeScreenshot(`${job.platform}-${isCaptcha ? "captcha" : isAuth ? "auth" : "error"}`)
      : undefined;
    logger.error("Job failed", {
      platform: job.platform,
      account: job.account,
      status,
      ...errorDetails(error),
    });
    return finish({ ...base, status, screenshotPath, error: errorMessage(error) });
  } finally {
    if (session && !keepOpen) await session.close();
  }
}

async function runPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(lanes);
  return results;
}

export async function runPublish(options: PublishCommandOptions): Promise<CliResponse<PublishData>> {
  let jobs: PublishJob[];
  try {
    jobs = resolveJobs(options);
  } catch (error) {
    if (error instanceof InputError) {
      logger.error("Invalid publish input", { error: error.message });
      return { ok: false, command: "publish", data: { results: [] }, error: error.message };
    }
    throw error;
  }

  const wantsReview = jobs.some((job) => job.mode === "review");
  const requested = options.concurrency ?? 1;
  const concurrency = Math.max(1, Math.min(wantsReview ? 1 : requested, 4));

  logger.info("Publish start", {
    jobs: jobs.length,
    mode: options.mode ?? jobs[0]?.mode,
    concurrency,
  });

  const results = await runPool(jobs, concurrency, executeJob);
  const ok = results.every((result) => SUCCESS_STATUSES.has(result.status));
  const failedSummary = results
    .filter((result) => !SUCCESS_STATUSES.has(result.status))
    .map((result) => `${result.platform}/${result.account}: ${result.status}`)
    .join(", ");

  return {
    ok,
    command: "publish",
    data: { ...(jobs[0] ? { mode: jobs[0].mode } : {}), results },
    ...(ok ? {} : { error: `Unfinished targets: ${failedSummary}` }),
  };
}

/* ------------------------------------------------------------------ */
/* Human handoff                                                       */
/* ------------------------------------------------------------------ */

/**
 * Open a visible window on the persisted profile and leave it there.
 * Needed because platform drafts (e.g. 小红书) live in the browser profile,
 * not on the account — the human must act inside this exact window.
 */
export async function runOpen(
  platform: string,
  account = "default",
  url?: string,
): Promise<CliResponse<OpenData>> {
  const startedAt = Date.now();
  const adapter = getAdapter(platform);
  if (!adapter) {
    return { ok: false, command: "open", data: null, error: unknownPlatformMessage(platform) };
  }
  if (adapter.requiresBrowser === false) {
    return {
      ok: false,
      command: "open",
      data: null,
      error: `${platform} runs without a browser, so there is no profile window to open.`,
    };
  }

  try {
    const session = await createSession({ platform, account, headless: false });
    const landing = url ?? adapter.entryUrl;
    if (landing) {
      await session.page
        .goto(landing, { waitUntil: "domcontentloaded", timeout: 60_000 })
        .catch((error: unknown) => logger.warn("Open navigation failed", { url: landing, error: errorMessage(error) }));
    }
    logger.info("Browser opened for the human; close the window to exit", {
      platform,
      account,
      url: session.page.url(),
    });
    return {
      ok: true,
      command: "open",
      data: {
        platform,
        account,
        url: session.page.url(),
        profileDir: profileDir(platform, account),
        durationMs: Date.now() - startedAt,
      },
    };
  } catch (error) {
    logger.error("Open failed", { platform, account, ...errorDetails(error) });
    return { ok: false, command: "open", data: null, error: errorMessage(error) };
  }
}

export async function runStatus(
  platform: string,
  account = "default",
): Promise<CliResponse<StatusData>> {
  const startedAt = Date.now();
  const target: BrowserTarget = { platform, account, headless: true };
  const adapter = getAdapter(platform);
  if (!adapter) {
    return { ok: false, command: "status", data: null, error: unknownPlatformMessage(platform) };
  }

  let session: BrowserSession | undefined;
  try {
    session = adapter.requiresBrowser === false ? undefined : await createSession(target);
    const ctx = makeContext(adapter, target, session);
    const authed = await adapter.checkAuth(ctx);
    logger.info("Status checked", { platform, account, authed });
    return {
      ok: authed,
      command: "status",
      data: {
        platform,
        account,
        authed,
        profileDir: profileDir(platform, account),
        durationMs: Date.now() - startedAt,
      },
      ...(authed ? {} : { error: `Not logged in for ${platform}/${account}. Run: vidpub auth ${platform} --account ${account}` }),
    };
  } catch (error) {
    logger.error("Status check failed", { platform, account, ...errorDetails(error) });
    return {
      ok: false,
      command: "status",
      data: {
        platform,
        account,
        authed: false,
        profileDir: profileDir(platform, account),
        durationMs: Date.now() - startedAt,
      },
      error: errorMessage(error),
    };
  } finally {
    if (session) await session.close();
  }
}

export async function runAuth(
  platform: string,
  account = "default",
  timeoutSec = 180,
): Promise<CliResponse<AuthData>> {
  const startedAt = Date.now();
  const adapter = getAdapter(platform);
  if (!adapter) {
    return { ok: false, command: "auth", data: null, error: unknownPlatformMessage(platform) };
  }

  // auth is always headed: a human has to scan a QR code or sign in.
  const target: BrowserTarget = { platform, account, headless: false };
  const clampedTimeout = Math.max(10, Math.min(Number.isFinite(timeoutSec) ? timeoutSec : 180, 900));

  let session: BrowserSession | undefined;
  let ctx: AdapterContext | undefined;
  const data = (authed: boolean, extra: Partial<AuthData> = {}): AuthData => ({
    platform,
    account,
    authed,
    profileDir: profileDir(platform, account),
    durationMs: Date.now() - startedAt,
    ...extra,
  });

  try {
    session = adapter.requiresBrowser === false ? undefined : await createSession(target);
    ctx = makeContext(adapter, target, session);
    logger.info("Waiting for manual login", { platform, account, timeoutSec: clampedTimeout });
    const authed = await adapter.login(ctx, clampedTimeout);
    if (!authed) {
      const screenshotPath = await ctx.takeScreenshot(`${platform}-login-timeout`);
      logger.warn("Login not detected before timeout", { platform, account, screenshotPath });
      return {
        ok: false,
        command: "auth",
        data: data(false, { ...(screenshotPath ? { screenshotPath } : {}) }),
        error: `Login was not detected within ${clampedTimeout}s. Re-run and finish the QR scan in the opened window.`,
      };
    }
    logger.info("Login detected, profile persisted", { platform, account });
    return { ok: true, command: "auth", data: data(true) };
  } catch (error) {
    const screenshotPath = ctx ? await ctx.takeScreenshot(`${platform}-auth-error`) : undefined;
    logger.error("Auth failed", { platform, account, ...errorDetails(error) });
    return {
      ok: false,
      command: "auth",
      data: data(false, { ...(screenshotPath ? { screenshotPath } : {}) }),
      error: errorMessage(error),
    };
  } finally {
    if (session) await session.close();
  }
}
