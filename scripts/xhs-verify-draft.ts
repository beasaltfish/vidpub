/**
 * Opens the latest draft from 小红书创作服务平台 and reports what the platform
 * actually stored (title, body, tags). Read-only: never clicks publish.
 * Run: bun run scripts/xhs-verify-draft.ts
 */
import path from "node:path";
import { launchBrowser } from "../src/core/browser.ts";
import { ensureDir, screenshotsDir } from "../src/core/config.ts";
import { errorMessage, timestampSlug } from "../src/core/logger.ts";

const session = await launchBrowser({ platform: "xhs", account: "default", headless: true });
const page = session.page;

try {
  await page.goto("https://creator.xiaohongshu.com/new/home", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3_000);

  const hint = await page.getByText("草稿箱中有未发布的作品", { exact: false }).count();
  const openDraft = page.getByText("编辑最新笔记", { exact: false }).first();
  const hasButton = (await openDraft.count()) > 0;
  if (!hasButton) throw new Error("首页没有“编辑最新笔记”，可能没有草稿");
  await openDraft.click();
  await page.waitForTimeout(6_000);

  const state = await page.evaluate(() => {
    const titleInput = document.querySelector<HTMLInputElement>(
      'input[placeholder*="标题"], input[maxlength="20"]',
    );
    const editor = document.querySelector<HTMLElement>("div.ql-editor[contenteditable='true'], div[contenteditable='true']");
    const topicChips = [...document.querySelectorAll('[class*="topic"], [class*="tag"]')]
      .map((el) => (el.textContent ?? "").trim())
      .filter((text) => text.startsWith("#"))
      .slice(0, 10);
    const videos = [...document.querySelectorAll("video")].map((v) => ({
      src: v.currentSrc || v.src,
      duration: v.duration,
      width: v.videoWidth,
      height: v.videoHeight,
    }));
    return {
      url: location.href,
      title: titleInput?.value ?? null,
      body: editor?.innerText ?? null,
      topicChips,
      videos,
    };
  });

  const dir = ensureDir(screenshotsDir("xhs", "default"));
  const shot = path.join(dir, `${timestampSlug()}-verify-draft.png`);
  await page.screenshot({ path: shot, fullPage: false });

  console.log(JSON.stringify({ draftHintVisible: hint > 0, ...state, screenshot: shot }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: errorMessage(error) }));
  process.exitCode = 1;
} finally {
  await session.close();
}
process.exit(process.exitCode ?? 0);
