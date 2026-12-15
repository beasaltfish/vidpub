import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { launchBrowser } from "../src/core/browser.ts";

/**
 * Opt-in smoke test: proves Patchright + a persistent profile + screenshots
 * really work on this machine. Run with VIDPUB_BROWSER_SMOKE=1 bun test.
 */
test.skipIf(process.env.VIDPUB_BROWSER_SMOKE !== "1")(
  "launches Chrome with a persistent profile and captures a screenshot",
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vidpub-browser-"));
    process.env.VIDPUB_HOME = home;

    const first = await launchBrowser({ platform: "smoke", account: "default", headless: true });
    await first.page.goto("about:blank");
    await first.page.setContent("<h1>vidpub smoke</h1>");
    const shot = await first.page.screenshot({ path: path.join(home, "shot.png") });
    expect(shot.byteLength).toBeGreaterThan(0);
    await first.close();

    // Same profile can be reopened: the lock was released.
    const second = await launchBrowser({ platform: "smoke", account: "default", headless: true });
    await second.page.goto("about:blank");
    expect(second.page.url()).toBe("about:blank");
    await second.close();

    expect(fs.existsSync(path.join(home, "profiles/smoke/default"))).toBe(true);
    expect(fs.existsSync(path.join(home, "profiles/smoke/default/.vidpub.lock"))).toBe(false);
  },
  120_000,
);
