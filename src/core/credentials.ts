import fs from "node:fs";
import path from "node:path";
import { ensureDir, vidpubRoot } from "./config.ts";

/**
 * Credential storage. Values come from the environment first, then
 * ~/.vidpub/credentials.json (created with mode 0600). Nothing here is ever
 * committed: the repo only ships .env.example with key names.
 */
export interface GoogleCredentials {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
}

export interface R2Credentials {
  accountId?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  bucket?: string;
  publicBaseUrl?: string;
}

export interface MetaCredentials {
  appId?: string;
  appSecret?: string;
  accessToken?: string;
  igUserId?: string;
}

export interface CredentialStore {
  google?: GoogleCredentials;
  r2?: R2Credentials;
  meta?: MetaCredentials;
  [key: string]: unknown;
}

const ENV_MAP = {
  google: {
    clientId: "GOOGLE_CLIENT_ID",
    clientSecret: "GOOGLE_CLIENT_SECRET",
    refreshToken: "GOOGLE_REFRESH_TOKEN",
  },
  r2: {
    accountId: "R2_ACCOUNT_ID",
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
    bucket: "R2_BUCKET",
    publicBaseUrl: "R2_PUBLIC_BASE_URL",
  },
  meta: {
    appId: "META_APP_ID",
    appSecret: "META_APP_SECRET",
    accessToken: "META_ACCESS_TOKEN",
    igUserId: "IG_USER_ID",
  },
} as const;

export function credentialsPath(): string {
  return path.join(vidpubRoot(), "credentials.json");
}

/** Minimal dotenv parser: KEY=VALUE, # comments, optional quotes/`export`. */
export function parseDotenv(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * `.env` files vidpub reads, lowest priority first:
 * ~/.vidpub/.env, then <cwd>/.env. Real environment variables always win.
 */
function dotenvValues(): Record<string, string> {
  const files = [path.join(vidpubRoot(), ".env"), path.join(process.cwd(), ".env")];
  const merged: Record<string, string> = {};
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      for (const [key, value] of Object.entries(parseDotenv(fs.readFileSync(file, "utf8")))) {
        // An empty assignment in a higher-priority file must not shadow a real value.
        if (value.trim()) merged[key] = value;
      }
    } catch {
      // Unreadable .env is not fatal; keep the others.
    }
  }
  return merged;
}

export function readCredentials(): CredentialStore {
  const file = credentialsPath();
  let store: CredentialStore = {};
  if (fs.existsSync(file)) {
    try {
      store = JSON.parse(fs.readFileSync(file, "utf8")) as CredentialStore;
    } catch {
      // A broken file should not brick the CLI; env vars still work.
      store = {};
    }
  }
  return applyEnv(store, dotenvValues());
}

function applyEnv(store: CredentialStore, dotenv: Record<string, string> = {}): CredentialStore {
  const merged: CredentialStore = { ...store };
  for (const [section, mapping] of Object.entries(ENV_MAP)) {
    const target = { ...((merged[section] as Record<string, string> | undefined) ?? {}) };
    for (const [key, envName] of Object.entries(mapping)) {
      const value = process.env[envName]?.trim() || dotenv[envName]?.trim();
      if (value) target[key] = value;
    }
    merged[section] = target;
  }
  return merged;
}

/** Merge a patch into the on-disk store (0600) without dropping other keys. */
export function writeCredentials(patch: CredentialStore): string {
  const file = credentialsPath();
  ensureDir(path.dirname(file));

  let current: CredentialStore = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8")) as CredentialStore;
    } catch {
      current = {};
    }
  }

  const next: CredentialStore = { ...current };
  for (const [section, values] of Object.entries(patch)) {
    next[section] = { ...((current[section] as Record<string, unknown> | undefined) ?? {}), ...(values as Record<string, unknown>) };
  }

  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

export function googleCredentials(): GoogleCredentials {
  return readCredentials().google ?? {};
}

export function r2Credentials(): R2Credentials {
  return readCredentials().r2 ?? {};
}

export function metaCredentials(): MetaCredentials {
  return readCredentials().meta ?? {};
}
