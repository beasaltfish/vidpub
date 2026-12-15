import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { putVideo } from "../src/adapters/youtube.ts";

const servers: http.Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serve(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

function tempVideo(content: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vidpub-upload-")), "video.mp4");
  fs.writeFileSync(file, content);
  return file;
}

describe("youtube chunked resumable upload", () => {
  test("sends sequential chunks and finishes on 200", async () => {
    const seen: string[] = [];
    const url = await serve((request, response) => {
      request.resume();
      request.on("end", () => {
        seen.push(`${request.headers["content-range"]}|${request.headers["content-length"]}`);
        if (seen.length === 1) {
          response.writeHead(308, { range: "bytes 0-4" });
          response.end();
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "vid-1" }));
      });
    });

    const result = await putVideo(url, tempVideo("0123456789"), { chunkSize: 5 });
    expect(result.id).toBe("vid-1");
    expect(seen).toEqual(["bytes 0-4/10|5", "bytes 5-9/10|5"]);
  });

  test("surfaces quota errors instead of hanging", async () => {
    const url = await serve((request, response) => {
      request.resume();
      request.on("end", () => {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded", message: "quota" }] },
          }),
        );
      });
    });

    await expect(putVideo(url, tempVideo("0123456789"), { chunkSize: 5 })).rejects.toThrow(/配额/);
  });
});
