import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  credentialsPath,
  googleCredentials,
  r2Credentials,
  writeCredentials,
} from "../src/core/credentials.ts";

beforeAll(() => {
  process.env.VIDPUB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "vidpub-creds-"));
});

describe("credentials store", () => {
  test("writes ~/.vidpub/credentials.json with mode 0600", () => {
    const file = writeCredentials({ google: { clientId: "cid", clientSecret: "secret" } });
    expect(file).toBe(credentialsPath());
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(googleCredentials().clientId).toBe("cid");
  });

  test("merges sections instead of overwriting them", () => {
    writeCredentials({ google: { refreshToken: "rt" } });
    expect(googleCredentials().clientId).toBe("cid");
    expect(googleCredentials().clientSecret).toBe("secret");
    expect(googleCredentials().refreshToken).toBe("rt");
  });

  test("environment variables win over the file", () => {
    process.env.GOOGLE_CLIENT_ID = "env-id";
    expect(googleCredentials().clientId).toBe("env-id");
    delete process.env.GOOGLE_CLIENT_ID;
    expect(googleCredentials().clientId).toBe("cid");
  });

  test("reads R2 credentials from the environment", () => {
    process.env.R2_BUCKET = "vidpub-media";
    process.env.R2_PUBLIC_BASE_URL = "https://media.example.com";
    expect(r2Credentials().bucket).toBe("vidpub-media");
    expect(r2Credentials().publicBaseUrl).toBe("https://media.example.com");
    delete process.env.R2_BUCKET;
    delete process.env.R2_PUBLIC_BASE_URL;
  });

  test("reads .env from ~/.vidpub as a fallback", () => {
    fs.mkdirSync(process.env.VIDPUB_HOME!, { recursive: true });
    fs.writeFileSync(
      path.join(process.env.VIDPUB_HOME!, ".env"),
      "# comment\nexport R2_BUCKET=from-dotenv\nR2_PUBLIC_BASE_URL=\"https://cdn.example.com\"\n",
      "utf8",
    );
    expect(r2Credentials().bucket).toBe("from-dotenv");
    expect(r2Credentials().publicBaseUrl).toBe("https://cdn.example.com");
  });

  test("real environment variables beat .env", () => {
    process.env.R2_BUCKET = "from-env";
    expect(r2Credentials().bucket).toBe("from-env");
    delete process.env.R2_BUCKET;
    expect(r2Credentials().bucket).toBe("from-dotenv");
  });

  test("a corrupt credentials file does not throw", () => {
    fs.writeFileSync(credentialsPath(), "{not json", "utf8");
    expect(() => googleCredentials()).not.toThrow();
    expect(googleCredentials().clientId).toBeUndefined();
  });
});
