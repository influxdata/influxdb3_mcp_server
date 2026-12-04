import { Server } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  GetPromptResult,
  ListToolsResult,
} from "@modelcontextprotocol/server";

import { loadConfig, McpServerConfig, validateConfig } from "../config.js";
import { InfluxDBMasterService } from "../services/influxdb-master.service.js";
import { createTools, McpTool } from "../tools/index.js";
import { createResources } from "../resources/index.js";
import { createPrompts } from "../prompts/index.js";
import { createRequestId, logToolCall } from "../services/telemetry.service.js";
import { errorResponse } from "../tools/response.js";
import { OperationError } from "../services/error-resolution.service.js";
import type { ZodError } from "zod";

function parseToolPayload(result: {
  content: Array<{ type: string; text: string }>;
}): any | undefined {
  const text = result.content.find((item) => item.type === "text")?.text;
  if (!text) {
    return undefined;
  }

  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function logMcpToolResult(
  toolName: string,
  fallbackRequestId: string,
  startedAt: number,
  result: {
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  },
): void {
  const payload = result.structuredContent ?? parseToolPayload(result);
  const metadata = payload?.metadata || {};
  const success = !result.isError && payload?.ok !== false;

  logToolCall({
    tool_name: toolName,
    request_id: metadata.request_id || fallbackRequestId,
    query_id: metadata.query_id,
    timestamp_ms: startedAt,
    duration_ms: Date.now() - startedAt,
    db: payload?.db,
    row_count: metadata.row_count,
    completeness: metadata.completeness,
    cap_source: metadata.cap_source,
    success,
    error_code: success ? undefined : payload?.error?.code || "tool_error",
  });
}

function acceptedArgumentNames(tool: McpTool): Set<string> {
  return new Set([
    ...Object.keys(tool.inputSchema.properties || {}),
    ...(tool.refusedLegacyArguments ?? []),
  ]);
}

function describeIssuesWithoutSubmittedValues(
  issues: ZodError["issues"],
): string {
  return issues
    .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
    .join("; ");
}

export function createServer(): Server {
  const { server, summary } = createServerWithConfig(loadConfig());
  console.warn(`[MCP] Server initialized with ${summary}`);
  return server;
}

/**
 * Build a server and its InfluxDB services from an explicit configuration.
 * The HTTP transport calls this once per request, so it logs nothing itself.
 */
export function createServerWithConfig(config: McpServerConfig): {
  server: Server;
  influxService: InfluxDBMasterService;
  summary: string;
} {
  validateConfig(config);

  const influxService = new InfluxDBMasterService(config);

  const tools = createTools(influxService);
  const resources = createResources(influxService);
  const prompts = createPrompts(influxService);

  const server = new Server(
    {
      name: config.server.name,
      version: config.server.version,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  server.setRequestHandler("tools/list", async () => {
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })) as ListToolsResult["tools"],
    };
  });

  server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args } = request.params;
    const tool = tools.find((t) => t.name === name);
    const requestId = createRequestId();
    const startedAt = Date.now();

    if (!tool) {
      logToolCall({
        tool_name: name,
        request_id: requestId,
        timestamp_ms: startedAt,
        duration_ms: Date.now() - startedAt,
        success: false,
        error_code: "unknown_tool",
      });
      throw new Error(`Unknown tool: ${name}`);
    }

    try {
      const allowed = acceptedArgumentNames(tool);
      const unexpected = Object.keys(args || {}).filter(
        (key) => !allowed.has(key),
      );
      if (
        tool.inputSchema.additionalProperties === false &&
        unexpected.length
      ) {
        throw new OperationError(
          `Unexpected fields: ${unexpected.join(", ")}. Expected fields: ${[...allowed].join(", ") || "none"}.`,
          "invalid_arguments",
        );
      }
      const parsed = tool.zodSchema.safeParse(args || {});
      if (!parsed.success) {
        const issues = describeIssuesWithoutSubmittedValues(
          parsed.error.issues,
        );
        throw new OperationError(
          `Invalid arguments: ${issues}. Expected fields: ${[...allowed].join(", ") || "none"}.`,
          "invalid_arguments",
        );
      }
      const validatedArgs = parsed.data;
      const result = await tool.handler(validatedArgs);
      logMcpToolResult(name, requestId, startedAt, result);
      return result as CallToolResult;
    } catch (error) {
      const result = errorResponse(error, "tool_exception");
      logMcpToolResult(name, requestId, startedAt, result);
      return result as CallToolResult;
    }
  });

  server.setRequestHandler("resources/list", async () => {
    return {
      resources: resources.map((resource) => ({
        name: resource.name,
        uri: resource.uri,
        description: resource.description,
        mimeType: "application/json",
      })),
    };
  });

  server.setRequestHandler("resources/read", async (request) => {
    const { uri } = request.params;
    const resource = resources.find((r) => r.uri === uri);

    if (!resource) {
      throw new Error(`Unknown resource: ${uri}`);
    }

    return await resource.handler();
  });

  server.setRequestHandler("prompts/list", async () => {
    return {
      prompts: prompts.map((prompt) => ({
        name: prompt.name,
        description: prompt.description,
        arguments: prompt.arguments || [],
      })),
    };
  });

  server.setRequestHandler("prompts/get", async (request) => {
    const { name, arguments: args } = request.params;
    const prompt = prompts.find((p) => p.name === name);

    if (!prompt) {
      throw new Error(`Unknown prompt: ${name}`);
    }

    return (await prompt.handler(args)) as GetPromptResult;
  });

  server.setRequestHandler("ping", async () => {
    return {};
  });

  return {
    server,
    influxService,
    summary: `${tools.length} tools, ${resources.length} resources, ${prompts.length} prompts`,
  };
}
