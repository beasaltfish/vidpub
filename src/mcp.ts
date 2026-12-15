#!/usr/bin/env bun
/**
 * Thin MCP server (stdio) over the vidpub CLI.
 *
 * Protocol traffic owns stdout, so this file must never print anything there.
 * Every tool simply shells out to `src/cli.ts` and returns its JSON response,
 * which keeps a single source of truth for behaviour and contracts.
 */
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { CliResponse } from "./core/types.ts";

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.ts");

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runCli(args: string[], timeoutMs: number): Promise<CliRun> {
  return new Promise((resolve) => {
    const child = spawn("bun", ["run", CLI_PATH, ...args], {
      env: { ...process.env, VIDPUB_DEBUG: process.env.VIDPUB_DEBUG ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      // Surface child logs on our stderr so clients can debug.
      process.stderr.write(chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function parseResponse(run: CliRun): CliResponse {
  const raw = run.stdout.trim();
  if (!raw) {
    return {
      ok: false,
      command: "unknown",
      data: null,
      error: run.timedOut ? "vidpub CLI timed out" : `vidpub CLI produced no output (exit ${run.code})`,
    };
  }
  try {
    return JSON.parse(raw) as CliResponse;
  } catch {
    return {
      ok: false,
      command: "unknown",
      data: null,
      error: `vidpub CLI returned non-JSON output: ${raw.slice(0, 300)}`,
    };
  }
}

function toolResult(response: CliResponse) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(response) }],
    isError: !response.ok,
  };
}

const server = new McpServer(
  { name: "vidpub", version: "0.1.0" },
  { capabilities: { logging: {} } },
);

server.registerTool(
  "vidpub_status",
  {
    title: "Check platform login status",
    description:
      "Check whether the stored browser profile for a platform/account is still logged in. " +
      "Returns JSON with data.authed. authed=false means the human must run `vidpub auth <platform>`.",
    inputSchema: {
      platform: z.string().describe("Platform id, e.g. xhs"),
      account: z.string().optional().describe("Profile name, defaults to 'default'"),
    },
  },
  async ({ platform, account }) => {
    const args = ["status", platform, ...(account ? ["--account", account] : [])];
    return toolResult(parseResponse(await runCli(args, 120_000)));
  },
);

server.registerTool(
  "vidpub_auth",
  {
    title: "Log in to a platform",
    description:
      "Open a real browser window on the local machine and wait for the human to scan the QR code / sign in. " +
      "The profile is persisted under ~/.vidpub/profiles/<platform>/<account>. " +
      "Tell the user a window will appear and ask them to finish the login there.",
    inputSchema: {
      platform: z.string().describe("Platform id, e.g. xhs"),
      account: z.string().optional().describe("Profile name, defaults to 'default'"),
      timeoutSec: z.number().int().min(10).max(900).optional().describe("Login wait timeout, default 180s"),
    },
  },
  async ({ platform, account, timeoutSec }) => {
    const args = [
      "auth",
      platform,
      ...(account ? ["--account", account] : []),
      ...(timeoutSec ? ["--timeout", String(timeoutSec)] : []),
    ];
    // Human-paced step: allow the full timeout plus browser startup headroom.
    const budget = ((timeoutSec ?? 180) + 60) * 1_000;
    return toolResult(parseResponse(await runCli(args, budget)));
  },
);

const publishShape = {
  platform: z.string().optional().describe("Single platform shortcut, e.g. xhs"),
  manifest: z.string().optional().describe("Path to a multi-platform job manifest (JSON)"),
  video: z.string().optional().describe("Video file path (required with platform)"),
  title: z.string().optional().describe("Title (required with platform)"),
  description: z.string().optional().describe("Body / description text"),
  tags: z.string().optional().describe("Comma separated tags, e.g. \"AI,开源\""),
  cover: z.string().optional().describe("Cover image path"),
  mode: z.enum(["draft", "review", "publish"]).optional().describe("draft (default) | review | publish"),
  account: z.string().optional().describe("Profile name, defaults to 'default'"),
  concurrency: z.number().int().min(1).max(4).optional().describe("Parallel targets when using a manifest"),
};

server.registerTool(
  "vidpub_publish",
  {
    title: "Publish a video",
    description:
      "Publish a video to one or more platforms. Prefer mode=draft: it fills the form and saves a draft so a human " +
      "can verify. mode=review opens a visible browser and blocks until the human finishes. " +
      "Returns per-target status: published | draft_saved | ready_for_review | needs_auth | needs_captcha | failed. " +
      "When status is needs_auth, ask the human to run vidpub_auth first. When needs_captcha or failed, " +
      "show them the screenshotPath.",
    inputSchema: publishShape,
  },
  async (input) => {
    const args = ["publish"];
    if (input.manifest) args.push("--manifest", input.manifest);
    if (input.platform) args.push("--platform", input.platform);
    if (input.video) args.push("--video", input.video);
    if (input.title) args.push("--title", input.title);
    if (input.description) args.push("--desc", input.description);
    if (input.tags) args.push("--tags", input.tags);
    if (input.cover) args.push("--cover", input.cover);
    if (input.mode) args.push("--mode", input.mode);
    if (input.account) args.push("--account", input.account);
    if (input.concurrency) args.push("--concurrency", String(input.concurrency));

    // Uploads and transcoding are slow; review mode additionally waits on a human.
    const budget = input.mode === "review" ? 30 * 60_000 : 15 * 60_000;
    return toolResult(parseResponse(await runCli(args, budget)));
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `${JSON.stringify({ level: "info", msg: "vidpub MCP server ready (stdio)", tools: ["vidpub_status", "vidpub_auth", "vidpub_publish"] })}\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({ level: "error", msg: "vidpub MCP server failed", error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  process.exit(1);
});
