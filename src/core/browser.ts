import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "patchright";
import { ensureDir, profileDir, screenshotsDir } from "./config.ts";
import { errorMessage, logger, sanitizeLabel, timestampSlug } from "./logger.ts";

const LOCK_FILE = ".vidpub.lock";

export class ProfileLockedError extends Error {
  readonly dir: string;
  constructor(dir: string, message: string) {
    super(message);
    this.name = "ProfileLockedError";
    this.dir = dir;
  }
}

export interface LaunchOptions {
  platform: string;
  account: string;
  headless: boolean;
  viewport?: { width: number; height: number };
}

export interface BrowserSession {
  platform: string;
  account: string;
  context: BrowserContext;
  page: Page;
  close(): Promise<void>;
}

export type Screenshotter = (label: string) => Promise<string | undefined>;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Exclusive lock per profile directory. Chromium cannot open the same user
 * data dir twice, and a stale lock from a crashed run should not brick the CLI.
 */
function acquireLock(dir: string): () => void {
  ensureDir(dir);
  const lockPath = path.join(dir, LOCK_FILE);

  if (fs.existsSync(lockPath)) {
    let pid = Number.NaN;
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown };
      pid = typeof raw.pid === "number" ? raw.pid : Number(raw.pid);
    } catch {
      // Corrupt lock file: treat as stale.
    }
    if (Number.isFinite(pid) && pid !== process.pid && isProcessAlive(pid)) {
      throw new ProfileLockedError(
        dir,
        `Profile "${dir}" is in use by process ${pid}. ` +
          `Finish that run (or close its browser window) before retrying. ` +
          `If the process is gone, delete ${lockPath}.`,
      );
    }
    logger.warn("Removing stale profile lock", { lockPath, pid: Number.isFinite(pid) ? pid : null });
    fs.rmSync(lockPath, { force: true });
  }

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    "utf8",
  );

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* best effort */
    }
  };
  process.once("exit", release);
  return release;
}

function looksLikeMissingChrome(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("channel") ||
    message.includes("executable doesn't exist") ||
    message.includes("executable does not exist") ||
    message.includes("browser was not found") ||
    (message.includes("chrome") && message.includes("not found"))
  );
}

/**
 * Launch a persistent Patchright context for <platform>/<account>.
 * Prefers the locally installed Google Chrome, falls back to Patchright's
 * bundled Chromium with a warning on stderr.
 */
export async function launchBrowser(options: LaunchOptions): Promise<BrowserSession> {
  const { platform, account } = options;
  const dir = profileDir(platform, account);
  const releaseLock = acquireLock(dir);
  const viewport = options.viewport ?? { width: 1440, height: 900 };

  let context: BrowserContext | undefined;
  try {
    // Dynamic import keeps CLI startup fast for browserless adapters.
    const { chromium } = await import("patchright");
    const shared = {
      headless: options.headless,
      viewport,
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      acceptDownloads: true,
      args: ["--disable-blink-features=AutomationControlled"],
    } satisfies Record<string, unknown>;

    try {
      context = await chromium.launchPersistentContext(dir, { ...shared, channel: "chrome" });
    } catch (error) {
      if (!looksLikeMissingChrome(error)) throw error;
      logger.warn("System Chrome unavailable, falling back to Patchright Chromium", {
        reason: errorMessage(error),
      });
      context = await chromium.launchPersistentContext(dir, shared);
    }
  } catch (error) {
    releaseLock();
    throw error;
  }

  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultTimeout(30_000);
  page.setDefaultNavigationTimeout(60_000);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await context?.close();
    } catch (error) {
      logger.warn("Failed to close browser context", { error: errorMessage(error) });
    } finally {
      releaseLock();
    }
  };

  // The user may close a headed window manually; release the lock either way.
  context.once("close", () => releaseLock());

  logger.info("Browser launched", {
    platform,
    account,
    headless: options.headless,
    profileDir: dir,
  });

  return { platform, account, context, page, close };
}

/** Capture a screenshot into ~/.vidpub/screenshots/<platform>/<account>/. */
export function createScreenshotter(page: Page, platform: string, account: string): Screenshotter {
  const dir = ensureDir(screenshotsDir(platform, account));
  return async (label: string) => {
    const file = path.join(dir, `${timestampSlug()}-${sanitizeLabel(label)}.png`);
    try {
      await page.screenshot({ path: file, timeout: 15_000 });
      logger.info("Screenshot saved", { file });
      return file;
    } catch (error) {
      logger.warn("Screenshot failed", { label, error: errorMessage(error) });
      return undefined;
    }
  };
}
