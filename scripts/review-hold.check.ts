/**
 * Verifies the review-mode hold contract with a real browser:
 * ready_for_review keeps the session open, draft closes it.
 * Run: bun run scripts/review-hold.check.ts
 */
import { registerAdapter } from "../src/adapters/base.ts";
import { closeAllSessions, hasOpenSessions, runPublish } from "../src/core/runner.ts";
import type { PublishData } from "../src/core/types.ts";

registerAdapter({
  name: "holdcheck",
  checkAuth: async () => true,
  login: async () => true,
  publish: async (ctx) => ({
    platform: "holdcheck",
    account: ctx.account,
    status: ctx.headless ? "draft_saved" : "ready_for_review",
  }),
});

const base = {
  platform: "holdcheck",
  video: "examples/assets/demo.mp4",
  title: "hold check",
} as const;

const review = await runPublish({ ...base, mode: "review" });
const reviewStatus = (review.data as PublishData).results[0]?.status;
const reviewOpen = hasOpenSessions();
await closeAllSessions();

const draft = await runPublish({ ...base, mode: "draft" });
const draftStatus = (draft.data as PublishData).results[0]?.status;
const draftOpen = hasOpenSessions();
await closeAllSessions();

console.log(
  JSON.stringify(
    {
      review: { status: reviewStatus, browserKeptOpen: reviewOpen },
      draft: { status: draftStatus, browserKeptOpen: draftOpen },
      pass: reviewStatus === "ready_for_review" && reviewOpen && draftStatus === "draft_saved" && !draftOpen,
    },
    null,
    2,
  ),
);
process.exit(0);
