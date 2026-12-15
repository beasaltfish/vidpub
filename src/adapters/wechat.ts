import type { Locator, Page } from "patchright";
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

const PUBLISH_URL = "https://channels.weixin.qq.com/platform/post/create";
const LOGIN_URL = "https://channels.weixin.qq.com/login.html";

/** 视频号短标题上限（字符数）。 */
const SHORT_TITLE_LIMIT = 16;
const UPLOAD_TIMEOUT_MS = 8 * 60 * 1000;

type Ctx = AdapterContext;

/**
 * 视频号助手的选择器。首版基于其公开 UI 语义（按钮文字/placeholder），
 * 尚未在登录态下实测过；页面改版或命名变化时只改这里。
 * 校准方式：`bun run scripts/inspect-elements.ts wechat <url>`。
 */
const SELECTORS = {
  loginMarkers: [
    (p: Page) => p.getByText("登录视频号助手", { exact: false }),
    (p: Page) => p.getByText("微信扫码登录", { exact: false }),
    (p: Page) => p.getByText("请使用微信扫码", { exact: false }),
    (p: Page) => p.locator('img[src*="qrcode"], canvas'),
  ] as LocatorFactory[],

  loggedInMarkers: [
    (p: Page) => p.getByRole("button", { name: /^发表$/ }),
    (p: Page) => p.getByText("发表动态", { exact: false }),
    (p: Page) => p.getByText("视频号名字", { exact: false }),
    (p: Page) => p.getByText("内容管理", { exact: false }),
  ] as LocatorFactory[],

  /** 未登录时页面会跳到 /login.html，这是最稳的判据。 */
  videoTab: [
    (p: Page) => p.getByText("发表视频", { exact: true }),
    (p: Page) => p.locator('div[role="tab"]:has-text("发表视频")'),
  ] as LocatorFactory[],

  shortTitleInput: [
    (p: Page) => p.locator('input[placeholder*="短标题"]'),
    (p: Page) => p.locator('input[maxlength="16"]'),
  ] as LocatorFactory[],

  editor: [
    (p: Page) => p.locator('div[contenteditable="true"]'),
    (p: Page) => p.locator('textarea[placeholder*="描述"]'),
  ] as LocatorFactory[],

  uploadDone: [
    (p: Page) => p.getByText("上传成功", { exact: false }),
    (p: Page) => p.getByText("重新上传", { exact: false }),
    (p: Page) => p.getByText("上传完成", { exact: false }),
  ] as LocatorFactory[],

  uploadFailed: [
    (p: Page) => p.getByText("上传失败", { exact: false }),
    (p: Page) => p.getByText("视频上传失败", { exact: false }),
  ] as LocatorFactory[],

  captchaMarkers: [
    (p: Page) => p.getByText("拖动滑块", { exact: false }),
    (p: Page) => p.getByText("请完成验证", { exact: false }),
    (p: Page) => p.getByText("安全验证", { exact: false }),
    (p: Page) => p.getByText("操作过于频繁", { exact: false }),
    (p: Page) => p.locator('iframe[src*="captcha"]'),
  ] as LocatorFactory[],

  publishButton: [
    (p: Page) => p.getByRole("button", { name: /^发表$/ }),
    (p: Page) => p.locator('button:has-text("发表")').last(),
  ] as LocatorFactory[],

  draftButton: [
    (p: Page) => p.getByRole("button", { name: /保存草稿|存草稿|暂存/ }),
    (p: Page) => p.getByText(/保存草稿|存草稿|暂存/, { exact: false }),
  ] as LocatorFactory[],

  draftSaved: [
    (p: Page) => p.getByText("已保存", { exact: false }),
    (p: Page) => p.getByText("保存成功", { exact: false }),
  ] as LocatorFactory[],

  publishSuccess: [
    (p: Page) => p.getByText("发表成功", { exact: false }),
    (p: Page) => p.getByText("发布成功", { exact: false }),
  ] as LocatorFactory[],

  coverTrigger: [
    (p: Page) => p.getByText("更换封面", { exact: false }),
    (p: Page) => p.getByText("上传封面", { exact: false }),
    (p: Page) => p.getByText("编辑封面", { exact: false }),
  ] as LocatorFactory[],

  coverConfirm: [(p: Page) => p.getByRole("button", { name: /^(确定|完成|保存)$/ })] as LocatorFactory[],
} as const;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function assertNoCaptcha(page: Page): Promise<void> {
  const marker = await firstVisible(page, SELECTORS.captchaMarkers, 300);
  if (marker) {
    const text = await marker.innerText().catch(() => "");
    throw new CaptchaRequiredError(`视频号触发风控验证：${text.trim() || "captcha"}`);
  }
}

function truncateShortTitle(title: string): string {
  const chars = Array.from(title.trim());
  if (chars.length <= SHORT_TITLE_LIMIT) return title.trim();
  const clipped = chars.slice(0, SHORT_TITLE_LIMIT).join("");
  logger.warn(`视频号短标题超过 ${SHORT_TITLE_LIMIT} 字，已安全截断`, { original: title, clipped });
  return clipped;
}

async function gotoPublishPage(page: Page): Promise<void> {
  await page.goto(PUBLISH_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(2_000);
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

async function fillShortTitle(page: Page, title: string): Promise<void> {
  const input = await firstVisible(page, SELECTORS.shortTitleInput, 4_000);
  if (!input) {
    logger.info("视频号未提供短标题输入框，跳过（描述里已含标题）");
    return;
  }
  await input.click();
  await input.fill(truncateShortTitle(title));
}

async function fillDescription(page: Page, payload: NormalizedPayload): Promise<void> {
  const editor = await mustFind(page, SELECTORS.editor, "描述编辑器");
  await editor.click();
  await page.waitForTimeout(300);

  const body = [payload.title, payload.description].filter(Boolean).join("\n");
  if (body) await page.keyboard.type(body, { delay: 15 });

  // 视频号的话题格式是 #话题#，空格结束输入。
  for (const tag of payload.tags) {
    await page.keyboard.type(` #${tag}#`, { delay: 20 });
    await page.waitForTimeout(600);
    await page.keyboard.press("Space");
    await page.waitForTimeout(250);
  }
  logger.info("描述与话题已填写", { tags: payload.tags.length });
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
  if (confirm) await confirm.click().catch(() => undefined);
  logger.info("封面已上传", { coverPath });
}

async function finishAsDraft(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await firstVisible(page, SELECTORS.draftButton, 5_000);
  if (!button) {
    throw new Error("视频号没有找到草稿按钮（可能不支持草稿）。请改用 --mode review 人工确认后发表。");
  }
  await clickSafe(button, "保存草稿");
  const saved = await anyVisible(page, SELECTORS.draftSaved, 12_000);
  if (!saved) logger.warn("未检测到草稿保存提示，请到视频号助手的草稿列表确认");
  return { platform: "wechat", account: ctx.account, status: "draft_saved" };
}

async function finishAsReview(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await firstVisible(page, SELECTORS.publishButton, 10_000);
  if (button) await button.scrollIntoViewIfNeeded().catch(() => undefined);
  logger.info("review 模式：请在窗口里人工确认后点「发表」");
  return { platform: "wechat", account: ctx.account, status: "ready_for_review" };
}

async function finishAsPublish(page: Page, ctx: Ctx): Promise<Omit<PublishResult, "durationMs">> {
  const button = await mustFind(page, SELECTORS.publishButton, "发表按钮");
  await clickSafe(button, "发表");

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await assertNoCaptcha(page);
    if (await anyVisible(page, SELECTORS.publishSuccess, 500)) {
      return { platform: "wechat", account: ctx.account, status: "published", url: page.url() };
    }
    if (!/post\/create/.test(page.url())) {
      return { platform: "wechat", account: ctx.account, status: "published", url: page.url() };
    }
    await page.waitForTimeout(1_500);
  }
  throw new Error("点击发表后 90s 内未检测到成功");
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

export const wechatAdapter: PlatformAdapter = {
  name: "wechat",
  entryUrl: PUBLISH_URL,

  async checkAuth(ctx: AdapterContext): Promise<boolean> {
    const page = ctx.page;
    await gotoPublishPage(page);
    if (/login/i.test(page.url())) return false;
    if (await anyVisible(page, SELECTORS.loginMarkers, 1_200)) return false;
    return firstVisible(page, [...SELECTORS.editor, ...SELECTORS.publishButton], 6_000).then(Boolean);
  },

  async login(ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    const page = ctx.page;
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    logger.info("请在弹出的浏览器窗口里用微信扫码登录视频号助手", { timeoutSec });

    const deadline = Date.now() + timeoutSec * 1_000;
    while (Date.now() < deadline) {
      if (!/login/i.test(page.url()) && !(await anyVisible(page, SELECTORS.loginMarkers, 500))) {
        // 扫码成功后落到内容管理/发表页，再确认一次能拿到发布界面。
        const authed = await firstVisible(page, [...SELECTORS.editor, ...SELECTORS.publishButton], 3_000);
        if (authed) {
          logger.info("视频号登录成功", { account: ctx.account });
          return true;
        }
      }
      await page.waitForTimeout(2_000);
    }
    return false;
  },

  async publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">> {
    const page = ctx.page;

    await gotoPublishPage(page);
    await assertNoCaptcha(page);

    await uploadVideoThroughInput(page, payload.videoPath, {
      fallbackTab: SELECTORS.videoTab,
      tabLabel: "发表视频",
      timeoutMs: 30_000,
    });
    await waitForUploadSettled(page);

    await fillShortTitle(page, payload.title);
    await fillDescription(page, payload);

    if (payload.coverPath) {
      await uploadCover(page, payload.coverPath).catch((error: unknown) => {
        logger.warn("封面上传失败，继续", {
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
