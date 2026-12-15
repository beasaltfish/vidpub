import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Root of all vidpub state. Override with VIDPUB_HOME (useful for tests). */
export function vidpubRoot(): string {
  const custom = process.env.VIDPUB_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".vidpub");
}

export function profilesRoot(): string {
  return path.join(vidpubRoot(), "profiles");
}

/** One persistent browser profile per platform + account. */
export function profileDir(platform: string, account: string): string {
  return path.join(profilesRoot(), safeSegment(platform), safeSegment(account));
}

export function screenshotsDir(platform: string, account: string): string {
  return path.join(vidpubRoot(), "screenshots", safeSegment(platform), safeSegment(account));
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Reject path separators and traversal so <platform>/<account> stay one segment each. */
export function safeSegment(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^\.+/, "");
  if (!cleaned) throw new Error(`Invalid name: "${value}"`);
  return cleaned;
}

/** Expand `~`, resolve relative paths against `baseDir` (defaults to cwd). */
export function expandPath(input: string, baseDir: string = process.cwd()): string {
  let value = input.trim();
  if (value === "~") value = os.homedir();
  else if (value.startsWith("~/")) value = path.join(os.homedir(), value.slice(2));
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDir, value);
}

export function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
]);

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
]);
