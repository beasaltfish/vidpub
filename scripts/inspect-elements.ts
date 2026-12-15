/**
 * Dumps the DOM affordances vidpub relies on (buttons, tabs, inputs,
 * contenteditable) so SELECTORS can be checked against reality after a UI change.
 *
 * Usage: bun run scripts/inspect-elements.ts [platform] [url] [account]
 *   bun run scripts/inspect-elements.ts xhs
 *   bun run scripts/inspect-elements.ts wechat https://channels.weixin.qq.com/platform/post/create
 *
 * Requires an already-logged-in profile for pages behind auth.
 */
import { launchBrowser } from "../src/core/browser.ts";

const platform = process.argv[2] ?? "xhs";
const account = process.argv[4] ?? "default";
const url =
  process.argv[3] ??
  (platform === "wechat"
    ? "https://channels.weixin.qq.com/platform/post/create"
    : "https://creator.xiaohongshu.com/publish/publish?source=official");

const session = await launchBrowser({ platform, account, headless: true });
const page = session.page;

await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
await page.waitForTimeout(4_000);

const dump = await page.evaluate(() => {
  const visible = (el: Element) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);

  return {
    url: location.href,
    title: document.title,
    bodyText: document.body.innerText.replace(/\n{2,}/g, "\n").slice(0, 1_500),
    buttons: [...document.querySelectorAll("button")].filter(visible).map(text),
    roleTab: [...document.querySelectorAll('[role="tab"], [class*="tab"]')]
      .filter(visible)
      .map((el) => `${el.tagName.toLowerCase()}.${(el.className || "").toString().split(" ")[0]} :: ${text(el)}`)
      .slice(0, 25),
    inputs: [...document.querySelectorAll("input")].map((el) => ({
      type: el.type,
      placeholder: el.placeholder,
      maxlength: el.maxLength > 0 ? el.maxLength : null,
      accept: el.accept,
      visible: visible(el),
    })),
    editables: [...document.querySelectorAll("[contenteditable='true'], textarea")].map((el) => ({
      tag: el.tagName.toLowerCase(),
      cls: (el.className || "").toString().slice(0, 40),
      placeholder: (el as HTMLElement).getAttribute("placeholder"),
      visible: visible(el),
    })),
  };
});

console.log(JSON.stringify(dump, null, 2));
await session.close();
process.exit(0);
