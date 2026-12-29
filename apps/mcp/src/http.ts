import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Db } from "@mf-dashboard/db";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { captureExceptionOnce } from "./observability.js";
import { createMcpServer } from "./server.js";

async function handleRequest(db: Db, request: IncomingMessage, response: ServerResponse) {
  if (request.url?.split("?")[0] !== "/mcp") {
    response.writeHead(404).end();
    return;
  }

  // Browsers send Origin and MCP clients do not; refusing it blocks DNS rebinding.
  if (request.headers.origin !== undefined) {
    response.writeHead(403).end();
    return;
  }

  // Without sessions there is no stream for GET to open and nothing for DELETE to end.
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST" }).end();
    return;
  }

  // This group ID is never queried: each tool call resolves the current group.
  const server = createMcpServer(db, "");
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on("close", () => void server.close());
  await server.connect(transport);
  await transport.handleRequest(request, response);
}

export function createHttpServer(db: Db, requestHandler: typeof handleRequest = handleRequest) {
  return createServer((request, response) => {
    requestHandler(db, request, response).catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      captureExceptionOnce(error);

      if (response.headersSent) {
        response.destroy();
      } else {
        response.writeHead(500).end();
      }
    });
  });
}
