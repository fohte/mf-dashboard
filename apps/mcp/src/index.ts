import { once } from "node:events";
import { getDb } from "@mf-dashboard/db";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertDatabasePathConfigured, getExpenseApiConfig, getHttpPort } from "./config.js";
import { createHttpServer } from "./http.js";
import { captureExceptionOnce, initializeObservability } from "./observability.js";
import { NoCurrentGroupError, startMcpServer } from "./server.js";

const observability = initializeObservability();

async function main() {
  assertDatabasePathConfigured();
  const port = getHttpPort();
  getExpenseApiConfig(process.env, console.warn);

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

void main().catch(async (error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  if (!(error instanceof NoCurrentGroupError)) captureExceptionOnce(error);
  process.exitCode = 1;
  await observability?.shutdown();
});
