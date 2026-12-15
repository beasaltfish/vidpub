#!/usr/bin/env bun
/**
 * vidpub CLI. stdout carries exactly one JSON object (see CliResponse);
 * everything else — logs, progress, help, errors — goes to stderr.
 */
import { Command, CommanderError } from "commander";
import { errorMessage, logger, setVerbose } from "./core/logger.ts";
import {
  closeAllSessions,
  hasOpenSessions,
  runAuth,
  runOpen,
  runPublish,
  runStatus,
  waitForReviewToEnd,
} from "./core/runner.ts";
import type { CliCommand, CliResponse } from "./core/types.ts";

const COMMANDS: ReadonlySet<string> = new Set(["auth", "status", "publish", "open"]);

/** The only stdout write in the process: one JSON object, nothing else. */
function writeResponse(result: CliResponse): void {
  console.log(JSON.stringify(result));
}

function inferCommand(argv: string[]): CliCommand {
  const candidate = argv[2];
  return candidate && COMMANDS.has(candidate) ? (candidate as CliCommand) : "unknown";
}

const program = new Command();
program
  .name("vidpub")
  .description("Agent-native multi-platform video publishing CLI")
  .version("0.1.0", "-V, --version", "print version")
  .option("--debug", "verbose logs on stderr")
  .hook("preAction", () => {
    if (program.opts().debug) setVerbose(true);
  })
  // Help and usage output must never pollute stdout.
  .configureOutput({
    writeOut: (text) => process.stderr.write(text),
    writeErr: (text) => process.stderr.write(text),
  })
  .exitOverride();

function positiveInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

export function buildProgram(onResponse: (response: CliResponse) => void): Command {
  program
    .command("auth <platform>")
    .description("Log in with a visible browser and persist the profile")
    .option("-a, --account <name>", "profile name", "default")
    .option("--timeout <seconds>", "how long to wait for the human login", "180")
    .action(async (platform: string, opts: { account: string; timeout: string }) => {
      const timeout = Number.parseInt(opts.timeout, 10);
      onResponse(await runAuth(platform, opts.account, Number.isFinite(timeout) ? timeout : 180));
    });

  program
    .command("status <platform>")
    .description("Check whether the stored profile is still logged in")
    .option("-a, --account <name>", "profile name", "default")
    .action(async (platform: string, opts: { account: string }) => {
      onResponse(await runStatus(platform, opts.account));
    });

  program
    .command("open <platform>")
    .description("Open the persisted profile in a visible window (local drafts live there)")
    .option("-a, --account <name>", "profile name", "default")
    .option("--url <url>", "start page, defaults to the platform publish page")
    .action(async (platform: string, opts: { account: string; url?: string }) => {
      onResponse(await runOpen(platform, opts.account, opts.url));
    });

  program
    .command("publish")
    .description("Publish a video (manifest or single-platform flags)")
    .option("-m, --manifest <path>", "multi-platform job manifest")
    .option("-p, --platform <name>", "single platform shortcut")
    .option("--video <path>", "video file path")
    .option("--title <text>", "title")
    .option("--desc <text>", "description / body text")
    .option("--tags <list>", "comma separated tags, e.g. \"AI,开源\"")
    .option("--cover <path>", "cover image path")
    .option("--mode <mode>", "draft | review | publish (default draft)")
    .option("-a, --account <name>", "profile name", "default")
    .option("--headed", "force a visible window for draft/publish")
    .option("--concurrency <n>", "parallel targets (default 1)")
    .action(
      async (opts: {
        manifest?: string;
        platform?: string;
        video?: string;
        title?: string;
        desc?: string;
        tags?: string;
        cover?: string;
        mode?: string;
        account: string;
        headed?: boolean;
        concurrency?: string;
      }) => {
        onResponse(
          await runPublish({
            manifest: opts.manifest,
            platform: opts.platform,
            video: opts.video,
            title: opts.title,
            description: opts.desc,
            tags: opts.tags,
            cover: opts.cover,
            mode: opts.mode,
            account: opts.account,
            headed: opts.headed,
            concurrency: positiveInt(opts.concurrency, "--concurrency"),
          }),
        );
      },
    );

  return program;
}

async function main(): Promise<void> {
  let response: CliResponse | undefined;

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  buildProgram((next) => {
    response = next;
  });

  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.help" ||
        error.code === "commander.version"
      ) {
        process.exit(0);
      }
      response = { ok: false, command: inferCommand(process.argv), data: null, error: error.message };
    } else {
      logger.error("Unhandled CLI error", { error: errorMessage(error) });
      response = { ok: false, command: inferCommand(process.argv), data: null, error: errorMessage(error) };
    }
  }

  const result: CliResponse =
    response ?? {
      ok: false,
      command: inferCommand(process.argv),
      data: null,
      error: "No command produced a response. Try: vidpub --help",
    };

  // The single stdout write of the whole process.
  writeResponse(result);
  process.exitCode = result.ok ? 0 : 1;

  if (result.ok && hasOpenSessions()) {
    if (process.env.VIDPUB_NO_HOLD === "1") {
      // Non-interactive callers (MCP, CI) get their JSON and their browser back.
      await closeAllSessions();
    } else {
      logger.warn("Browser left open. Finish in the window, then close it or press Ctrl+C.");
      await waitForReviewToEnd();
    }
  }
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  logger.warn("Shutting down, closing browser sessions", { signal });
  await closeAllSessions();
  process.exit(signal === "SIGINT" ? 130 : 143);
}

main().catch((error: unknown) => {
  logger.error("Fatal CLI error", { error: errorMessage(error) });
  writeResponse({
    ok: false,
    command: inferCommand(process.argv),
    data: null,
    error: `Fatal CLI error: ${errorMessage(error)}`,
  });
  process.exit(1);
});
