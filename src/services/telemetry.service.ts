import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface ToolTelemetryEvent {
  tool_name: string;
  request_id: string;
  query_id?: string;
  timestamp_ms: number;
  duration_ms: number;
  db?: string;
  row_count?: number;
  completeness?: "complete" | "capped" | "interrupted";
  cap_source?: "server_bound" | "query_limit";
  success: boolean;
  error_code?: string;
  /** Who made the call, when the transport verified it (HTTP oauth mode). */
  caller_sub?: string;
  caller_client_id?: string;
}

/** The verified caller of the request being served, if the transport has one. */
export interface ToolCaller {
  subject?: string;
  clientId?: string;
}

const toolCaller = new AsyncLocalStorage<ToolCaller>();

/** Run `fn` so that tool calls made inside it are logged with this caller. */
export function runWithToolCaller<T>(caller: ToolCaller, fn: () => T): T {
  return toolCaller.run(caller, fn);
}

export function createRequestId(): string {
  return randomUUID();
}

let missingLogFileWarningEmitted = false;
let fileWriteWarningEmitted = false;

function serializeToolTelemetry(event: ToolTelemetryEvent): string {
  const sanitized: ToolTelemetryEvent = {
    tool_name: event.tool_name,
    request_id: event.request_id,
    query_id: event.query_id,
    timestamp_ms: event.timestamp_ms,
    duration_ms: event.duration_ms,
    db: event.db,
    row_count: event.row_count,
    completeness: event.completeness,
    cap_source: event.cap_source,
    success: event.success,
    error_code: event.error_code,
    caller_sub: event.caller_sub,
    caller_client_id: event.caller_client_id,
  };

  return JSON.stringify(sanitized);
}

function logToStderr(line: string): void {
  console.error(line);
}

function logToFile(line: string): boolean {
  const logFile = process.env.MCP_LOG_FILE;

  if (!logFile) {
    if (!missingLogFileWarningEmitted) {
      console.error(
        "[MCP] MCP_LOG_BACKEND=file requires MCP_LOG_FILE; falling back to stderr",
      );
      missingLogFileWarningEmitted = true;
    }
    return false;
  }

  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${line}\n`, "utf8");
    return true;
  } catch (error) {
    if (!fileWriteWarningEmitted) {
      console.error(
        `[MCP] Failed to write telemetry log file; falling back to stderr: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      fileWriteWarningEmitted = true;
    }
    return false;
  }
}

export function logToolCall(event: ToolTelemetryEvent): void {
  if (process.env.MCP_LOG_TOOL_CALLS === "false") {
    return;
  }

  const backend = process.env.MCP_LOG_BACKEND || "stderr";
  const caller = toolCaller.getStore();
  const line = serializeToolTelemetry(
    caller
      ? {
          ...event,
          caller_sub: caller.subject,
          caller_client_id: caller.clientId,
        }
      : event,
  );

  if (backend === "stdout") {
    console.log(line);
    return;
  }

  if (backend === "file" && logToFile(line)) {
    return;
  }

  logToStderr(line);
}
