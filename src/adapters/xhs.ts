import type { Page } from "patchright";
import { CaptchaRequiredError, type AdapterContext, type PlatformAdapter } from "./base.ts";
import {
  anyVisible,
  clickSafe,
  firstVisible,
  mustFind,
  uploadVideoThroughInput,
  type LocatorFactory,
} from "./dom.ts";
import { logger } from "../core/logger.ts";
import type { NormalizedPayload, PublishResult } from "../core/types.ts";

const PUBLISH_URL = "https://creator.xiaohongshu.com/publish/publish";
const LOGIN_URL = "https://creator.xiaohongshu.com/login";
const HOME_URL = "https://creator.xiaohongshu.com/new/home";

/** 小红书标题上限（字符数）。 */
const TITLE_LIMIT = 20;
/** 视频上传 + 转码的等待上限。 */
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

type Ctx = AdapterContext;

/**
 * All DOM knowledge lives here. Prefer semantics (role / text / placeholder /
 * maxlength) over generated class names, which change without notice.
 */
const SELECTORS = {
  videoTab: [
    (p: Page) => p.getByRole("button", { name: "上传视频", exact: true }),
    (p: Page) => p.locator("div.creator-tab", { hasText: /^上传视频$/ }),
  ] as LocatorFactory[],

  loginMarkers: [
    (p: Page) => p.getByText("扫码登录", { exact: false }),
    (p: Page) => p.getByText("手机号登录", { exact: false }),
    (p: Page) => p.getByText("短信登录", { exact: false }),
    (p: Page) => p.getByRole("button", { name: /^登录/ }),
    (p: Page) => p.locator('input[placeholder*="手机号"]'),
  ] as LocatorFactory[],

  loggedInMarkers: [
    (p: Page) => p.getByText("发布笔记", { exact: false }),
    (p: Page) => p.getByText("数据看板", { exact: false }),
    (p: Page) => p.getByText("笔记管理", { exact: false }),
  ] as LocatorFactory[],

  titleInput: [
    (p: Page) => p.locator('input[placeholder*="填写标题"]'),
    (p: Page) => p.locator('input[placeholder*="标题"]'),
    (p: Page) => p.locator('input[maxlength="20"]'),
  ] as LocatorFactory[],

  editor: [
    (p: Page) => p.locator("div.ql-editor[contenteditable='true']"),
    (p: Page) => p.locator("div[contenteditable='true']"),
    (p: Page) => p.locator('textarea[placeholder*="正文"]'),
  ] as LocatorFactory[],

  uploadDone: [
    (p: Page) => p.getByText("上传成功", { exact: false }),
    (p: Page) => p.getByText("重新上传", { exact: false }),
    (p: Page) => p.getByText("视频处理完成", { exact: false }),
  ] as LocatorFactory[],

  uploadFailed: [
    (p: Page) => p.getByText("上传失败", { exact: false }),
    (p: Page) => p.getByText("视频上传失败", { exact: false }),
  ] as LocatorFactory[],

  captchaMarkers: [
    (p: Page) => p.getByText("拖动滑块", { exact: false }),
    (p: Page) => p.getByText("请完成安全验证", { exact: false }),
    (p: Page) => p.getByText("短信验证", { exact: false }),
    (p: Page) => p.getByText("你操作得太快了", { exact: false }),
    (p: Page) => p.locator('iframe[src*="captcha"]'),
  ] as LocatorFactory[],

  publishButton: [
    (p: Page) => p.getByRole("button", { name: /^发布$/ }),
    (p: Page) => p.locator('button:has-text("发布")').filter({ hasNotText: "暂存" }).last(),
    (p: Page) => p.getByText("发布", { exact: true }).last(),
  ] as LocatorFactory[],

  draftButton: [
    (p: Page) => p.getByRole("button", { name: /暂存离开/ }),
    (p: Page) => p.getByText("暂存离开", { exact: false }),
    (p: Page) => p.getByText("存草稿", { exact: false }),
  ] as LocatorFactory[],

  draftSaved: [
    (p: Page) => p.getByText("已保存", { exact: false }),
    (p: Page) => p.getByText("保存成功", { exact: false }),
    (p: Page) => p.getByText("草稿已保存", { exact: false }),
  ] as LocatorFactory[],

  draftConfirm: [
    (p: Page) => p.getByRole("button", { name: /^(确定|确认|仍要离开)$/ }),
    (p: Page) => p.getByText("仍要离开", { exact: false }),
  ] as LocatorFactory[],

  publishSuccess: [
    (p: Page) => p.getByText("发布成功", { exact: false }),
  ] as LocatorFactory[],

  coverTrigger: [
    (p: Page) => p.getByText("修改封面", { exact: false }),
    (p: Page) => p.getByText("上传封面", { exact: false }),
    (p: Page) => p.getByText("编辑封面", { exact: false }),
  ] as LocatorFactory[],

  coverConfirm: [
    (p: Page) => p.getByRole("button", { name: /^(确定|完成|保存)$/ }),
  ] as LocatorFactory[],
} as const;

async function assertNoCaptcha(page: Page): Promise<void> {
  const marker = await firstVisible(page, SELECTORS.captchaMarkers, 300);
  if (marker) {
    const text = await marker.innerText().catch(() => "");
    throw new CaptchaRequiredError(`小红书触发风控验证：${text.trim() || "captcha"}`);
  }
}

function truncateTitle(title: string): string {
  const chars = Array.from(title.trim());
  if (chars.length <= TITLE_LIMIT) return title.trim();
  const clipped = chars.slice(0, TITLE_LIMIT).join("");
  logger.warn("小红书标题超过 20 字，已安全截断", { original: title, clipped });
  return clipped;
}

async function isLoggedIn(page: Page): Promise<boolean> {
  const url = page.url();
  if (/\/login/i.test(url)) return false;
  if (await anyVisible(page, SELECTORS.loginMarkers, 800)) return false;
  return anyVisible(page, SELECTORS.loggedInMarkers, 800);
}

async function gotoPublishPage(page: Page): Promise<void> {
  await page.goto(PUBLISH_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(1_500);
}

/* ------------------------------------------------------------------ */
/* Publish steps                                                       */
/* ------------------------------------------------------------------ */

async function uploadVideo(page: Page, videoPath: string): Promise<void> {
  await uploadVideoThroughInput(page, videoPath, {
    fallbackTab: SELECTORS.videoTab,
    tabLabel: "上传视频",
  });
}

async function waitForUploadSettled(page: Page): Promise<void> {
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await assertNoCaptcha(page);
    if (await anyVisible(page, SELECTORS.uploadFailed, 200)) {
      throw new Error("平台提示视频上传失败");
    }
    if (await anyVisible(page, SELECTORS.uploadDone, 200)) {
      logger.info("视频上传完成");
      await page.waitForTimeout(1_500);
      return;
    }
    await page.waitForTimeout(2_000);
  }
  throw new Error(`视频上传/转码在 ${Math.round(UPLOAD_TIMEOUT_MS / 1000)}s 内未完成`);
}

async function fillTitle(page: Page, title: string): Promise<void> {
  const input = await mustFind(page, SELECTORS.titleInput, "标题输入框");
  await input.click();
  await input.fill(truncateTitle(title));
}

async function fillBody(page: Page, payload: NormalizedPayload): Promise<void> {
  const editor = await mustFind(page, SELECTORS.editor, "正文编辑器");
  await editor.click();
  await page.waitForTimeout(300);

  if (payload.description) {
    await page.keyboard.type(payload.description, { delay: 15 });
  }
  for (const tag of payload.tags) {
    await page.keyboard.type(` #${tag}`, { delay: 20 });
    // Typing "#tag" opens the topic suggestion list; space commits the chip.
    await page.waitForTimeout(600);
    await page.keyboard.press("Space");
    await page.waitForTimeout(250);
  }
  logger.info("正文与话题已填写", { tags: payload.tags.length, descriptionLength: payload.description.length });
}

async function uploadCover(page: Page, coverPath: string): Promise<void> {
  const trigger = await firstVisible(page, SELECTORS.coverTrigger, 4_000);
  if (!trigger) {
    logger.warn("未找到封面上传入口，跳过封面", { coverPath });
    return;
  }
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
  await clickSafe(trigger, "上传封面");
  const chooser = await chooserPromise;
  await chooser.setFiles(coverPath);
  await page.waitForTimeout(1_500);
  const confirm = await firstVisible(page, SELECTORS.coverConfirm, 3_000);
  if (confirm) await confirm.click().catch(() => logger.warn("封面对话框确认按钮点击失败"));
  logger.info("封面已上传", { coverPath });
}

async function finishAsDraft(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await mustFind(page, SELECTORS.draftButton, "“暂存离开”按钮");
  await clickSafe(button, "暂存离开");

  const deadline = Date.now() + 12_000;
  let saved = false;
  while (Date.now() < deadline) {
    const confirm = await firstVisible(page, SELECTORS.draftConfirm, 300);
    if (confirm) await confirm.click().catch(() => undefined);
    if (await anyVisible(page, SELECTORS.draftSaved, 300)) {
      saved = true;
      break;
    }
    // Leaving the publish page also means the draft was stored.
    if (!/publish\/publish/.test(page.url())) {
      saved = true;
      break;
    }
    await page.waitForTimeout(500);
  }
  if (!saved) logger.warn("未检测到草稿保存成功提示，请到草稿箱确认", { account: ctx.account });
  logger.warn(
    `小红书的草稿只存在 vidpub 的浏览器 Profile 里（平台把草稿存为浏览器本地数据），不是账号云端。` +
      `查看/发布请运行：vidpub open xhs --account ${ctx.account}`,
    { account: ctx.account },
  );
  return { platform: "xhs", account: ctx.account, status: "draft_saved" };
}

async function finishAsReview(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await firstVisible(page, SELECTORS.publishButton, 10_000);
  if (button) {
    await button.scrollIntoViewIfNeeded().catch(() => undefined);
  } else {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => undefined);
  }
  logger.info("review 模式：表单已填完，请在打开的窗口中人工确认并点击发布");
  return { platform: "xhs", account: ctx.account, status: "ready_for_review" };
}

async function finishAsPublish(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await mustFind(page, SELECTORS.publishButton, "发布按钮");
  await clickSafe(button, "发布");

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await assertNoCaptcha(page);
    if (await anyVisible(page, SELECTORS.publishSuccess, 500)) {
      const url = page.url();
      return {
        platform: "xhs",
        account: ctx.account,
        status: "published",
        ...(/publish/.test(url) ? {} : { url }),
      };
    }
    if (!/publish\/publish/.test(page.url())) {
      // The creator console redirects after a successful publish.
      return { platform: "xhs", account: ctx.account, status: "published", url: page.url() };
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error("点击发布后 60s 内未检测到发布成功");
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const xhsAdapter: PlatformAdapter = {
  name: "xhs",
  entryUrl: PUBLISH_URL,

  async checkAuth(ctx: AdapterContext): Promise<boolean> {
    const page = ctx.page;
    await gotoPublishPage(page);
    if (/\/login/i.test(page.url())) return false;
    if (await anyVisible(page, SELECTORS.loginMarkers, 1_500)) return false;
    // The publish form itself is the strongest "logged in" signal.
    return firstVisible(
      page,
      [...SELECTORS.titleInput, ...SELECTORS.videoTab],
      5_000,
    ).then(Boolean);
  },

  async login(ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    const page = ctx.page;
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    logger.info("请在弹出的浏览器窗口中扫码登录小红书", { timeoutSec });

    const deadline = Date.now() + timeoutSec * 1_000;
    while (Date.now() < deadline) {
      if (await isLoggedIn(page)) {
        await page.goto(HOME_URL, { waitUntil: "domcontentloaded" }).catch(() => undefined);
        logger.info("小红书登录成功", { account: ctx.account });
        return true;
      }
      await page.waitForTimeout(2_000);
    }
    return false;
  },

  async publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">> {
    const page = ctx.page;

    await gotoPublishPage(page);
    await assertNoCaptcha(page);

    await uploadVideo(page, payload.videoPath);
    await waitForUploadSettled(page);

    await fillTitle(page, payload.title);
    await fillBody(page, payload);

    if (payload.coverPath) {
      await uploadCover(page, payload.coverPath).catch((error: unknown) => {
        logger.warn("封面上传失败，继续发布", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    await assertNoCaptcha(page);

    switch (payload.mode) {
      case "draft":
        return finishAsDraft(page, ctx);
      case "review":
        return finishAsReview(page, ctx);
      case "publish":
        return finishAsPublish(page, ctx);
      default: {
        const never: never = payload.mode;
        throw new Error(`不支持的发布模式：${String(never)}`);
      }
    }
  },
};
