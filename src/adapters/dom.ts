import type { Locator, Page } from "patchright";
import { logger } from "../core/logger.ts";

/** A lazy locator, so a candidate can be tried without failing on a stale DOM. */
export type LocatorFactory = (page: Page) => Locator;

async function candidateVisible(factory: LocatorFactory, page: Page): Promise<Locator | undefined> {
  try {
    const locator = factory(page);
    if ((await locator.count()) === 0) return undefined;
    const first = locator.first();
    return (await first.isVisible()) ? first : undefined;
  } catch {
    return undefined;
  }
}

/** Poll the candidates until one is visible or the budget runs out. */
export async function firstVisible(
  page: Page,
  candidates: readonly LocatorFactory[],
  timeoutMs = 15_000,
): Promise<Locator | undefined> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const factory of candidates) {
      const locator = await candidateVisible(factory, page);
      if (locator) return locator;
    }
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  return undefined;
}

export async function anyVisible(
  page: Page,
  candidates: readonly LocatorFactory[],
  timeoutMs = 2_000,
): Promise<boolean> {
  return Boolean(await firstVisible(page, candidates, timeoutMs));
}

export async function mustFind(
  page: Page,
  candidates: readonly LocatorFactory[],
  label: string,
  timeoutMs = 20_000,
): Promise<Locator> {
  const locator = await firstVisible(page, candidates, timeoutMs);
  if (!locator) throw new Error(`页面元素未找到：${label}（页面可能已改版）`);
  return locator;
}

/** Click, and fall back to a forced click when an overlay swallows the event. */
export async function clickSafe(locator: Locator, label: string): Promise<void> {
  try {
    await locator.click({ timeout: 10_000 });
  } catch (error) {
    logger.warn(`点击「${label}」被拦截，改用强制点击`, {
      error: error instanceof Error ? error.message : String(error),
    });
    await locator.click({ timeout: 5_000, force: true });
  }
}

/**
 * Upload a video straight through the hidden file input (the fresh publish
 * page on both 小红书 and 视频号 already has one). Only when it is missing do
 * we click the upload tab and retry.
 */
export async function uploadVideoThroughInput(
  page: Page,
  videoPath: string,
  options: {
    acceptToken?: string;
    fallbackTab?: readonly LocatorFactory[];
    tabLabel?: string;
    timeoutMs?: number;
  } = {},
): Promise<void> {
  const acceptToken = options.acceptToken ?? "mp4";
  const timeoutMs = options.timeoutMs ?? 20_000;
  const input = page.locator(`input[type="file"][accept*="${acceptToken}"]`).first();

  let attached = await input
    .waitFor({ state: "attached", timeout: 8_000 })
    .then(() => true)
    .catch(() => false);

  if (!attached && options.fallbackTab) {
    const tab = await firstVisible(page, options.fallbackTab, 5_000);
    if (tab) {
      await clickSafe(tab, options.tabLabel ?? "上传视频");
      await page.waitForTimeout(800);
    }
    attached = await input
      .waitFor({ state: "attached", timeout: timeoutMs })
      .then(() => true)
      .catch(() => false);
  }
  if (!attached) {
    throw new Error(`找不到视频文件输入框（input[type=file][accept*=${acceptToken}]），页面可能已改版`);
  }

  await input.setInputFiles(videoPath);
  logger.info("视频已提交上传", { videoPath });
}
