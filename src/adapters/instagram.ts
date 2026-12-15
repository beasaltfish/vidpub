import type { Page } from "patchright";
import { CaptchaRequiredError, type AdapterContext, type PlatformAdapter } from "./base.ts";
import { anyVisible, clickSafe, firstVisible, mustFind, type LocatorFactory } from "./dom.ts";
import { logger } from "../core/logger.ts";
import type { NormalizedPayload, PublishResult } from "../core/types.ts";

const HOME_URL = "https://www.instagram.com/";
const CREATE_URL = "https://www.instagram.com/create/select/";
const UPLOAD_TIMEOUT_MS = 8 * 60 * 1000;

type Ctx = AdapterContext;

/**
 * Instagram 网页版上传。未登录环境只能验证到登录页；以下选择器基于
 * 语义（按钮文案 / aria-label）编写，登录后用
 * `bun run scripts/inspect-elements.ts instagram` 校准。
 */
const SELECTORS = {
  loginMarkers: [
    (p: Page) => p.locator('input[name="username"]'),
    (p: Page) => p.getByRole("button", { name: /^(登录|Log in)$/ }),
    (p: Page) => p.getByText("手机号、用户名或邮箱", { exact: false }),
    (p: Page) => p.getByText("用 Facebook 登录", { exact: false }),
  ] as LocatorFactory[],

  createButton: [
    (p: Page) => p.getByRole("link", { name: /新帖子|New post/ }),
    (p: Page) => p.locator('svg[aria-label*="新帖子"], svg[aria-label*="New post"]'),
    (p: Page) => p.getByText("新帖子", { exact: false }),
  ] as LocatorFactory[],

  captionBox: [
    (p: Page) => p.locator('textarea[aria-label*="说明"], textarea[aria-label*="caption" i]'),
    (p: Page) => p.locator('div[contenteditable="true"][aria-label*="说明"]'),
    (p: Page) => p.locator('textarea[placeholder*="说明"], textarea[placeholder*="caption" i]'),
  ] as LocatorFactory[],

  nextButton: [
    (p: Page) => p.getByRole("button", { name: /^(下一步|Next)$/ }),
  ] as LocatorFactory[],

  shareButton: [
    (p: Page) => p.getByRole("button", { name: /^(分享|Share)$/ }),
  ] as LocatorFactory[],

  shareSuccess: [
    (p: Page) => p.getByText("你的帖子已分享", { exact: false }),
    (p: Page) => p.getByText("已分享", { exact: false }),
    (p: Page) => p.getByText("Your post has been shared", { exact: false }),
  ] as LocatorFactory[],

  captchaMarkers: [
    (p: Page) => p.getByText("确认你是真人", { exact: false }),
    (p: Page) => p.getByText("我们怀疑有异常活动", { exact: false }),
    (p: Page) => p.getByText("请稍后再试", { exact: false }),
    (p: Page) => p.locator('iframe[src*="captcha"]'),
  ] as LocatorFactory[],
} as const;

async function assertNoCaptcha(page: Page): Promise<void> {
  const marker = await firstVisible(page, SELECTORS.captchaMarkers, 300);
  if (marker) {
    const text = await marker.innerText().catch(() => "");
    throw new CaptchaRequiredError(`Instagram 触发风控验证：${text.trim() || "captcha"}`);
  }
}

async function gotoCreate(page: Page): Promise<void> {
  await page.goto(CREATE_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(3_000);
}

async function isAuthed(page: Page): Promise<boolean> {
  if (/accounts\/login|\/login/.test(page.url())) return false;
  if (await anyVisible(page, SELECTORS.loginMarkers, 800)) return false;
  return anyVisible(page, SELECTORS.createButton, 1_500);
}

/** /create/select/ 登录后才会渲染上传器；否则回到首页点「新帖子」。 */
async function openUploader(page: Page, videoPath: string): Promise<void> {
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 20_000 }).catch(() => undefined);
  await gotoCreate(page);
  await clickSafe(await mustFind(page, SELECTORS.createButton, "「新帖子」入口", 15_000), "新帖子");

  const chooser = await chooserPromise;
  if (chooser) {
    await chooser.setFiles(videoPath);
  } else {
    const input = page.locator('input[type="file"][accept*="video"]').first();
    const attached = await input
      .waitFor({ state: "attached", timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!attached) throw new Error("找不到视频文件输入框，Instagram 上传入口可能已改版");
    await input.setInputFiles(videoPath);
  }
  logger.info("视频已提交上传", { videoPath });
}

async function waitForEditor(page: Page): Promise<void> {
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await assertNoCaptcha(page);
    if (await anyVisible(page, SELECTORS.captionBox, 500)) return;
    // Video processing shows a progress screen with a Next button once ready.
    if (await anyVisible(page, SELECTORS.nextButton, 500)) {
      const next = await firstVisible(page, SELECTORS.nextButton, 300);
      if (next) await clickSafe(next, "下一步");
    }
    await page.waitForTimeout(2_000);
  }
  throw new Error(`视频上传/处理在 ${Math.round(UPLOAD_TIMEOUT_MS / 1000)}s 内未完成`);
}

async function fillCaption(page: Page, payload: NormalizedPayload): Promise<void> {
  const box = await mustFind(page, SELECTORS.captionBox, "说明输入框");
  await box.click();
  const caption = [payload.title, payload.description, ...payload.tags.map((tag) => `#${tag}`)]
    .filter(Boolean)
    .join("\n");
  await box.fill(caption).catch(async () => {
    // contenteditable variant has no fill(); type instead.
    await page.keyboard.type(caption, { delay: 15 });
  });
  logger.info("说明已填写", { tags: payload.tags.length });
}

async function advanceToShare(page: Page): Promise<void> {
  for (let step = 0; step < 2; step += 1) {
    const next = await firstVisible(page, SELECTORS.nextButton, 8_000);
    if (!next) break;
    await clickSafe(next, "下一步");
    await page.waitForTimeout(1_200);
  }
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const instagramAdapter: PlatformAdapter = {
  name: "instagram",
  entryUrl: CREATE_URL,

  async checkAuth(ctx: AdapterContext): Promise<boolean> {
    await gotoCreate(ctx.page);
    return isAuthed(ctx.page);
  },

  async login(ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    const page = ctx.page;
    await page.goto(HOME_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    logger.info("请在窗口里登录 Instagram（账号密码 / 已保存会话）", { timeoutSec });

    const deadline = Date.now() + timeoutSec * 1_000;
    while (Date.now() < deadline) {
      if (await isAuthed(page)) {
        logger.info("Instagram 登录成功", { account: ctx.account });
        return true;
      }
      await page.waitForTimeout(2_000);
    }
    return false;
  },

  async publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">> {
    const page = ctx.page;
    if (payload.mode === "draft") {
      throw new Error("Instagram 没有草稿概念。请用 --mode review（人工确认后分享）或 --mode publish。");
    }
    if (payload.coverPath) logger.warn("Instagram 封面由平台取首帧/手动选择，忽略 --cover");

    await gotoCreate(page);
    await assertNoCaptcha(page);
    await openUploader(page, payload.videoPath);
    await waitForEditor(page);
    await fillCaption(page, payload);
    await advanceToShare(page);
    await assertNoCaptcha(page);

    if (payload.mode === "review") {
      logger.info("review 模式：请在窗口里确认后点「分享」");
      return { platform: "instagram", account: ctx.account, status: "ready_for_review" };
    }

    const share = await mustFind(page, SELECTORS.shareButton, "分享按钮", 20_000);
    await clickSafe(share, "分享");

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      await assertNoCaptcha(page);
      if (await anyVisible(page, SELECTORS.shareSuccess, 800)) {
        return { platform: "instagram", account: ctx.account, status: "published", url: page.url() };
      }
      if (!/create/i.test(page.url())) {
        return { platform: "instagram", account: ctx.account, status: "published", url: page.url() };
      }
      await page.waitForTimeout(1_500);
    }
    throw new Error("点击分享后 120s 内未检测到成功提示（视频可能仍在处理中）");
  },
};
