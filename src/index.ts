#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server/index.js";
import { startHttpServer } from "./http-server.js";

async function main() {
  try {
    const transportMode = process.env.MCP_TRANSPORT || "stdio";
    if (transportMode === "http") {
      await startHttpServer();
      return;
    }
    if (transportMode !== "stdio") {
      throw new Error(
        `MCP_TRANSPORT must be "stdio" or "http" (got "${transportMode}")`,
      );
    }

    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("[MCP] InfluxDB 3 MCP Server started successfully");
  } catch (error) {
    console.error("[MCP] Failed to start server:", error);
    process.exit(1);
  }
}

process.on("SIGINT", async () => {
  console.error("[MCP] Shutting down...");
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.error("[MCP] Shutting down...");
  process.exit(0);
});

main().catch((error) => {
  console.error("[MCP] Server error:", error);
  process.exit(1);
});
