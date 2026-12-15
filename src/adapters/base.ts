import type { Page } from "patchright";
import type { NormalizedPayload, PublishResult } from "../core/types.ts";

export interface AdapterContext {
  /** Patchright page. Never touch it from a `requiresBrowser: false` adapter. */
  page: Page;
  account: string;
  headless: boolean;
  screenshotDir: string;
  takeScreenshot: (label: string) => Promise<string | undefined>;
}

/** Thrown when the platform shows a slider / SMS / safety check. */
export class CaptchaRequiredError extends Error {
  constructor(message = "Platform requires human verification (captcha / slider / sms)") {
    super(message);
    this.name = "CaptchaRequiredError";
  }
}

/** Thrown when the adapter itself detects an expired session mid-flight. */
export class AuthRequiredError extends Error {
  constructor(message = "Login required or session expired") {
    super(message);
    this.name = "AuthRequiredError";
  }
}

export interface PlatformAdapter {
  /** Registry key, also used as the CLI `<platform>` argument. */
  readonly name: string;
  /** false => the runner must not launch a browser (mock / API-based platforms). */
  readonly requiresBrowser?: boolean;
  /** Where `vidpub open` should land the human (publish page is a good default). */
  readonly entryUrl?: string;

  /** Is the stored profile currently logged in? */
  checkAuth(ctx: AdapterContext): Promise<boolean>;

  /** Open the login page and wait for the human to finish, until timeout. */
  login(ctx: AdapterContext, timeoutSec: number): Promise<boolean>;

  /** Upload the video, fill the form, and finish according to payload.mode. */
  publish(ctx: AdapterContext, payload: NormalizedPayload): Promise<Omit<PublishResult, "durationMs">>;
}

const registry = new Map<string, PlatformAdapter>();

export function registerAdapter(adapter: PlatformAdapter): PlatformAdapter {
  if (registry.has(adapter.name)) {
    throw new Error(`Adapter "${adapter.name}" is already registered`);
  }
  registry.set(adapter.name, adapter);
  return adapter;
}

export function getAdapter(name: string): PlatformAdapter | undefined {
  return registry.get(name);
}

export function listAdapters(): string[] {
  return [...registry.keys()].sort();
}
