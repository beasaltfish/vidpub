import { describe, expect, test } from "bun:test";
import { buildMetadata, privacyForMode } from "../src/adapters/youtube.ts";
import type { NormalizedPayload } from "../src/core/types.ts";

function payload(overrides: Partial<NormalizedPayload> = {}): NormalizedPayload {
  return {
    videoPath: "/tmp/video.mp4",
    title: "title",
    description: "desc",
    tags: ["AI"],
    mode: "draft",
    ...overrides,
  };
}

describe("youtube api adapter", () => {
  test("only publish mode goes public", () => {
    expect(privacyForMode("publish")).toBe("public");
    expect(privacyForMode("draft")).toBe("private");
    expect(privacyForMode("review")).toBe("private");
  });

  test("truncates the title to YouTube's 100 character limit", () => {
    const meta = buildMetadata(payload({ title: "a".repeat(150) }));
    expect(Array.from(meta.snippet.title)).toHaveLength(100);
  });

  test("keeps tags inside the 450 character budget", () => {
    const tags = Array.from({ length: 10 }, (_, index) => `tag${index}-${"x".repeat(60)}`);
    const meta = buildMetadata(payload({ tags }));
    const total = meta.snippet.tags.join(",").length;
    expect(total).toBeLessThanOrEqual(450);
    expect(meta.snippet.tags.length).toBeGreaterThan(0);
    expect(meta.snippet.tags.length).toBeLessThan(tags.length);
  });

  test("strips leading # from tags and never declares kid content", () => {
    const meta = buildMetadata(payload({ tags: ["#AI", "  #开源 "] }));
    expect(meta.snippet.tags).toEqual(["AI", "开源"]);
    expect(meta.status.selfDeclaredMadeForKids).toBe(false);
    expect(meta.snippet.categoryId).toBe("22");
  });
});
