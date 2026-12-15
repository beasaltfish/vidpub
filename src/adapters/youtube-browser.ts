import type { Page } from "patchright";
import { CaptchaRequiredError, type AdapterContext, type PlatformAdapter } from "./base.ts";
import { anyVisible, clickSafe, firstVisible, mustFind, type LocatorFactory } from "./dom.ts";
import { logger } from "../core/logger.ts";
import type { NormalizedPayload, PublishResult } from "../core/types.ts";

const STUDIO_URL = "https://studio.youtube.com";
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

type Ctx = AdapterContext;

/**
 * 未登录环境只能验证到 Google 登录页，以下选择器基于 YouTube Studio 的
 * 语义结构（contenteditable #textbox、aria-label、下一步/发布文案），
 * 登录后请用 `bun run scripts/inspect-elements.ts youtube` 实测校准。
 */
const SELECTORS = {
  loginMarkers: [
    (p: Page) => p.getByText("请使用您的 Google 账号登录", { exact: false }),
    (p: Page) => p.getByText("Sign in", { exact: false }),
  ] as LocatorFactory[],

  /** Studio 顶栏的「创建」菜单，登录后才有。 */
  createButton: [
    (p: Page) => p.getByRole("button", { name: /创建|Create/ }),
    (p: Page) => p.getByText("创建", { exact: true }),
  ] as LocatorFactory[],

  uploadMenuItem: [
    (p: Page) => p.getByText("上传视频", { exact: false }),
    (p: Page) => p.getByRole("menuitem", { name: /上传视频|Upload videos/ }),
  ] as LocatorFactory[],

  titleBox: [
    (p: Page) => p.locator('#textbox[contenteditable="true"]').first(),
    (p: Page) => p.locator('[aria-label*="标题"][contenteditable="true"]').first(),
  ] as LocatorFactory[],

  descriptionBox: [
    (p: Page) => p.locator('[aria-label*="说明"][contenteditable="true"]').first(),
    (p: Page) => p.locator('[aria-label*="描述"][contenteditable="true"]').first(),
    (p: Page) => p.locator('#textbox[contenteditable="true"]').nth(1),
  ] as LocatorFactory[],

  notMadeForKids: [
    (p: Page) => p.getByLabel(/不是为儿童打造|Not made for kids/),
    (p: Page) => p.getByText("否，它不是为儿童打造的", { exact: false }),
  ] as LocatorFactory[],

  nextButton: [
    (p: Page) => p.getByRole("button", { name: /^下一步$|^Next$/ }),
  ] as LocatorFactory[],

  privateVisibility: [
    (p: Page) => p.getByLabel(/^私享$|^Private$/),
    (p: Page) => p.getByText("私享", { exact: true }),
  ] as LocatorFactory[],

  publishButton: [
    (p: Page) => p.getByRole("button", { name: /^发布$|^Publish$/ }),
    (p: Page) => p.getByText("发布", { exact: true }).last(),
  ] as LocatorFactory[],

  publishSuccess: [
    (p: Page) => p.getByText("视频已发布", { exact: false }),
    (p: Page) => p.getByText("已发布", { exact: false }),
    (p: Page) => p.getByText("Video published", { exact: false }),
  ] as LocatorFactory[],

  captchaMarkers: [
    (p: Page) => p.getByText("确认您不是机器人", { exact: false }),
    (p: Page) => p.getByText(" unusual traffic", { exact: false }),
    (p: Page) => p.locator('iframe[src*="recaptcha"]'),
  ] as LocatorFactory[],
} as const;

async function assertNoCaptcha(page: Page): Promise<void> {
  const marker = await firstVisible(page, SELECTORS.captchaMarkers, 300);
  if (marker) {
    const text = await marker.innerText().catch(() => "");
    throw new CaptchaRequiredError(`YouTube 触发人机验证：${text.trim() || "captcha"}`);
  }
}

async function gotoStudio(page: Page): Promise<void> {
  await page.goto(STUDIO_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(2_500);
}

async function isAuthed(page: Page): Promise<boolean> {
  if (!/studio\.youtube\.com/.test(page.url())) return false;
  return firstVisible(page, SELECTORS.createButton, 3_000).then(Boolean);
}

async function uploadVideo(page: Page, videoPath: string): Promise<void> {
  const create = await mustFind(page, SELECTORS.createButton, "「创建」按钮", 30_000);
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 15_000 }).catch(() => undefined);
  await clickSafe(create, "创建");

  const item = await firstVisible(page, SELECTORS.uploadMenuItem, 8_000);
  if (item) await clickSafe(item, "上传视频");

  const chooser = await chooserPromise;
  if (chooser) {
    await chooser.setFiles(videoPath);
  } else {
    const input = page.locator('input[type="file"]').first();
    await input.waitFor({ state: "attached", timeout: 15_000 });
    await input.setInputFiles(videoPath);
  }
  logger.info("视频已提交上传", { videoPath });
}

async function waitForDetailsDialog(page: Page): Promise<void> {
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await assertNoCaptcha(page);
    if (await anyVisible(page, SELECTORS.titleBox, 500)) return;
    await page.waitForTimeout(2_000);
  }
  throw new Error(`视频上传/转码在 ${Math.round(UPLOAD_TIMEOUT_MS / 1000)}s 内未完成（详情面板未出现）`);
}

async function fillDetails(page: Page, payload: NormalizedPayload): Promise<void> {
  const titleBox = await mustFind(page, SELECTORS.titleBox, "标题输入框");
  await titleBox.click();
  await titleBox.fill(payload.title);

  const description = [payload.description, ...payload.tags.map((tag) => `#${tag}`)]
    .filter(Boolean)
    .join("\n");
  const descBox = await firstVisible(page, SELECTORS.descriptionBox, 8_000);
  if (descBox && description) {
    await descBox.click();
    await descBox.fill(description);
  }

  const kids = await firstVisible(page, SELECTORS.notMadeForKids, 8_000);
  if (kids) await kids.click().catch(() => logger.warn("未能选择“不是为儿童打造”，请在窗口内确认"));
  logger.info("标题/说明已填写", { tags: payload.tags.length });
}

async function advanceToVisibility(page: Page): Promise<void> {
  for (let step = 0; step < 3; step += 1) {
    const next = await firstVisible(page, SELECTORS.nextButton, 10_000);
    if (!next) break;
    await clickSafe(next, "下一步");
    await page.waitForTimeout(1_200);
  }
  const priv = await firstVisible(page, SELECTORS.privateVisibility, 10_000);
  if (priv) await clickSafe(priv, "私享").catch(() => logger.warn("未能选择私享可见性"));
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const youtubeBrowserAdapter: PlatformAdapter = {
  name: "youtube-browser",
  entryUrl: STUDIO_URL,

  async checkAuth(ctx: AdapterContext): Promise<boolean> {
    await gotoStudio(ctx.page);
    return isAuthed(ctx.page);
  },

  async login(ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    const page = ctx.page;
    await gotoStudio(page);
    logger.info("请在窗口里登录 Google 账号（YouTube Studio）", { timeoutSec });

    const deadline = Date.now() + timeoutSec * 1_000;
    while (Date.now() < deadline) {
      if (await isAuthed(page)) {
        logger.info("YouTube 登录成功", { account: ctx.account });
        return true;
      }
      await page.waitForTimeout(2_000);
    }
    return false;
  },

  async publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">> {
    const page = ctx.page;
    if (payload.mode === "draft") {
      throw new Error("YouTube Studio 浏览器版没有草稿概念。请用 --mode review（人工确认后发布）或 --mode publish。");
    }
    if (payload.coverPath) logger.warn("YouTube 由平台自动生成封面，忽略 --cover");

    await gotoStudio(page);
    await assertNoCaptcha(page);
    await uploadVideo(page, payload.videoPath);
    await waitForDetailsDialog(page);
    await fillDetails(page, payload);
    await advanceToVisibility(page);

    if (payload.mode === "review") {
      logger.info("review 模式：请在窗口里确认后点「发布」");
      return { platform: "youtube-browser", account: ctx.account, status: "ready_for_review" };
    }

    const publish = await mustFind(page, SELECTORS.publishButton, "发布按钮", 20_000);
    await clickSafe(publish, "发布");

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      await assertNoCaptcha(page);
      if (await anyVisible(page, SELECTORS.publishSuccess, 800)) {
        return { platform: "youtube-browser", account: ctx.account, status: "published", url: page.url() };
      }
      await page.waitForTimeout(1_500);
    }
    throw new Error("点击发布后 90s 内未检测到成功提示（视频可能仍在处理中）");
  },
};
