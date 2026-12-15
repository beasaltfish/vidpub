import fs from "node:fs";
import path from "node:path";
import { profileDir, ensureDir } from "../core/config.ts";
import { logger, timestampSlug } from "../core/logger.ts";
import type { NormalizedPayload, PublishResult } from "../core/types.ts";
import type { AdapterContext, PlatformAdapter } from "./base.ts";

/**
 * Deterministic test double for the full auth -> status -> publish chain.
 * `requiresBrowser: false`: it exercises the runner without touching Chrome.
 */
const sessionFile = (account: string) => path.join(profileDir("mock", account), "session.json");

export const mockAdapter: PlatformAdapter = {
  name: "mock",
  requiresBrowser: false,

  async checkAuth(ctx: AdapterContext): Promise<boolean> {
    const authed = fs.existsSync(sessionFile(ctx.account));
    logger.debug("mock.checkAuth", { account: ctx.account, authed });
    return authed;
  },

  async login(ctx: AdapterContext, timeoutSec: number): Promise<boolean> {
    const file = sessionFile(ctx.account);
    ensureDir(path.dirname(file));
    fs.writeFileSync(
      file,
      JSON.stringify({ account: ctx.account, loggedInAt: new Date().toISOString(), timeoutSec }),
      "utf8",
    );
    logger.info("mock.login: session marker written", { file });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return true;
  },

  async publish(
    ctx: AdapterContext,
    payload: NormalizedPayload,
  ): Promise<Omit<PublishResult, "durationMs">> {
    if (/\bFAIL\b/i.test(payload.title)) {
      throw new Error("Mock failure requested: title contains FAIL");
    }
    const outbox = ensureDir(path.join(profileDir("mock", ctx.account), "outbox"));
    const stamp = timestampSlug();
    const record = path.join(outbox, `${stamp}-${payload.mode}.json`);
    fs.writeFileSync(
      record,
      JSON.stringify({ ...payload, platform: "mock", account: ctx.account }, null, 2),
      "utf8",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    const result: Omit<PublishResult, "durationMs"> = {
      platform: "mock",
      account: ctx.account,
      status:
        payload.mode === "publish" ? "published" : payload.mode === "review" ? "ready_for_review" : "draft_saved",
    };
    if (payload.mode === "publish") result.url = `file://${record}`;
    logger.info("mock.publish finished", { mode: payload.mode, record });
    return result;
  },
};
