import { once } from "node:events";
import { getDb } from "@mf-dashboard/db";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertDatabasePathConfigured, getHttpPort } from "./config.js";
import { createHttpServer } from "./http.js";
import { startMcpServer } from "./server.js";

async function main() {
  assertDatabasePathConfigured();
  const port = getHttpPort();

  if (port === undefined) {
    await startMcpServer(getDb(), new StdioServerTransport());
    return;
  }

  const httpServer = createHttpServer(getDb());
  await once(httpServer.listen(port), "listening");

  // Node running as PID 1 in a container ignores SIGTERM unless it is handled.
  process.once("SIGTERM", () => {
    httpServer.close();
    // A client that never finishes its request must not hold the process open.
    setTimeout(() => httpServer.closeAllConnections(), 5000).unref();
  });
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
