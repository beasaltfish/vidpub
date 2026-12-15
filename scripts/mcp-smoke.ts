import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", "/Users/hanlynn/Projects/my/vidpub/src/mcp.ts"],
  env: { ...process.env, VIDPUB_HOME: process.env.VIDPUB_HOME ?? "" } as Record<string, string>,
  stderr: "pipe",
});
transport.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[server] ${chunk}`));

const client = new Client({ name: "smoke", version: "0.0.1" });
await client.connect(transport);

const tools = await client.listTools();
console.log("TOOLS:", tools.tools.map((t) => t.name).join(", "));

const status = await client.callTool({ name: "vidpub_status", arguments: { platform: "mock" } });
console.log("STATUS_RESULT:", JSON.stringify(status));

await client.close();
process.exit(0);
