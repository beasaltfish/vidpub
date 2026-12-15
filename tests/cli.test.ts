import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "bun:test";
import type { CliResponse, PublishData, StatusData } from "../src/core/types.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src/cli.ts");
let home: string;

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "vidpub-test-"));
});

function runCli(args: string[]): { code: number | null; json: CliResponse; stdout: string; stderr: string } {
  const result = spawnSync("bun", ["run", cliPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, VIDPUB_HOME: home, VIDPUB_DEBUG: "", VIDPUB_NO_HOLD: "1" },
    encoding: "utf8",
  });
  const stdout = result.stdout ?? "";
  return {
    code: result.status,
    stdout,
    stderr: result.stderr ?? "",
    json: JSON.parse(stdout.trim()) as CliResponse,
  };
}

describe("Phase 1 acceptance", () => {
  test("status before auth reports logged out with pure JSON on stdout", () => {
    const { code, json, stdout } = runCli(["status", "mock"]);
    expect(code).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.command).toBe("status");
    expect((json.data as StatusData).authed).toBe(false);
    expect(stdout.trim().split("\n")).toHaveLength(1);
  });

  test("auth mock, then status returns authed: true", () => {
    const auth = runCli(["auth", "mock", "--account", "default"]);
    expect(auth.json.ok).toBe(true);
    expect(auth.json.command).toBe("auth");

    const status = runCli(["status", "mock"]);
    expect(status.code).toBe(0);
    expect(status.json.ok).toBe(true);
    expect((status.json.data as StatusData).authed).toBe(true);
  });

  test("publish --manifest merges defaults with target overrides", () => {
    const { code, json } = runCli(["publish", "--manifest", "examples/job.mock.json"]);
    expect(code).toBe(0);
    const data = json.data as PublishData;
    expect(data.results).toHaveLength(1);
    expect(data.results[0]?.status).toBe("draft_saved");

    const outbox = path.join(home, "profiles/mock/default/outbox");
    const record = JSON.parse(
      fs.readFileSync(path.join(outbox, fs.readdirSync(outbox).sort().at(-1)!), "utf8"),
    ) as Record<string, unknown>;
    expect(record.title).toBe("vidpub mock 自测"); // target override wins
    expect(record.tags).toEqual(["vidpub", "mock"]); // defaults fallback
    expect(record.videoPath).toBe(path.join(repoRoot, "examples/assets/demo.mp4")); // relative -> absolute
    expect(record.mode).toBe("draft");
  });

  test("single-platform shortcut works", () => {
    const { code, json } = runCli([
      "publish",
      "-p",
      "mock",
      "--video",
      "examples/assets/demo.mp4",
      "--title",
      "快捷参数",
      "--tags",
      "#AI, 开源",
      "--mode",
      "draft",
    ]);
    expect(code).toBe(0);
    const data = json.data as PublishData;
    expect(data.results[0]?.status).toBe("draft_saved");
  });

  test("review mode returns ready_for_review without publishing", () => {
    const { json } = runCli([
      "publish",
      "-p",
      "mock",
      "--video",
      "examples/assets/demo.mp4",
      "--title",
      "review",
      "--mode",
      "review",
    ]);
    const data = json.data as PublishData;
    expect(data.results[0]?.status).toBe("ready_for_review");
  });

  test("missing video file yields failed with a clear error", () => {
    const { code, json } = runCli(["publish", "-p", "mock", "--video", "/nope.mp4", "--title", "x"]);
    expect(code).toBe(1);
    const data = json.data as PublishData;
    expect(data.results[0]?.status).toBe("failed");
    expect(data.results[0]?.error).toContain("/nope.mp4");
  });

  test("youtube uses the API adapter: logged out, no browser, fast", () => {
    const { code, json } = runCli(["status", "youtube"]);
    expect(code).toBe(1);
    expect((json.data as StatusData).authed).toBe(false);
    // Browserless adapters finish in milliseconds, not seconds.
    expect((json.data as StatusData).durationMs).toBeLessThan(2_000);
  });

  test("open refuses adapters that run without a browser", () => {
    const { code, json } = runCli(["open", "mock"]);
    expect(code).toBe(1);
    expect(json.command).toBe("open");
    expect(json.error).toContain("without a browser");
  });

  test("unknown platform is reported, not thrown", () => {
    const { code, json } = runCli(["status", "douyin"]);
    expect(code).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("Unknown platform");
    // Every built-in adapter is registered, so the hint must list them.
    expect(json.error).toContain("xhs");
    expect(json.error).toContain("wechat");
    expect(json.error).toContain("youtube");
    expect(json.error).toContain("instagram");
    expect(json.error).toContain("mock");
  });

  test("invalid manifest is rejected with one JSON error", () => {
    const bad = path.join(home, "bad.json");
    fs.writeFileSync(bad, JSON.stringify({ video: "x.mp4", targets: {} }), "utf8");
    const { code, json, stdout } = runCli(["publish", "--manifest", bad]);
    expect(code).toBe(1);
    expect(json.error).toContain("no enabled targets");
    expect(stdout.trim().split("\n")).toHaveLength(1);
  });

  test("help never reaches stdout", () => {
    const result = spawnSync("bun", ["run", cliPath, "--help"], {
      cwd: repoRoot,
      env: { ...process.env, VIDPUB_HOME: home },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage");
  });
});
