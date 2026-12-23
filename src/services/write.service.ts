import type { WritePrecision } from "@influxdata/influxdb3-client";
import { BaseConnectionService } from "./base-connection.service.js";
import { InfluxProductType } from "../helpers/enums/influx-product-types.enum.js";
import {
  OperationError,
  resolveWriteError,
} from "./error-resolution.service.js";
import { lineProtocolRecords } from "./line-protocol.js";

export type Precision = "nanosecond" | "microsecond" | "millisecond" | "second";

export interface LineProtocolWriteOptions {
  precision: Precision;
  acceptPartial?: boolean;
  noSync?: boolean;
}

const SHORT_PRECISION_UNIT: Record<Precision, WritePrecision> = {
  nanosecond: "ns",
  microsecond: "us",
  millisecond: "ms",
  second: "s",
};

// An agent can't wait between calls, so this server waits for it, but only
// when the server refused the write and so stored nothing: then a resend
// can't write a second copy (#163). Each entry is the wait before one more
// attempt. A Retry-After longer than RETRY_AFTER_LIMIT_MS ends the retries,
// so a tool call doesn't hang on a server that asks for a long pause.
const RETRY_DELAYS_MS = [1000, 2000];
const RETRY_AFTER_LIMIT_MS = 5000;
const CODES_THAT_STORED_NOTHING = [
  "write_unavailable",
  "write_connection_refused",
];

const sleep = (ms: number) =>
  new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms));

function delayBeforeResend(
  error: OperationError,
  attempt: number,
): number | undefined {
  if (error.write?.stored !== "none") return undefined;
  if (!CODES_THAT_STORED_NOTHING.includes(error.code)) return undefined;
  const planned = RETRY_DELAYS_MS[attempt - 1];
  if (planned === undefined) return undefined;
  const asked = error.retry_after_ms;
  if (asked === undefined) return planned;
  return asked <= RETRY_AFTER_LIMIT_MS ? asked : undefined;
}

const LINE_PROTOCOL_REQUEST_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  Accept: "application/json",
};

export class WriteService {
  constructor(private readonly baseService: BaseConnectionService) {}

  async writeLineProtocol(
    lineProtocol: string,
    database: string,
    options: LineProtocolWriteOptions,
  ): Promise<void> {
    this.baseService.validateDataCapabilities();
    // InfluxDB accepts an empty body and can create the database from it.
    if (lineProtocolRecords(lineProtocol).length === 0) {
      throw new OperationError(
        "Invalid arguments: data has no line protocol records. Nothing was sent to InfluxDB.",
        "invalid_arguments",
      );
    }
    const product = this.baseService.getConnectionInfo().type;
    const { precision, noSync = false } = options;

    let send: () => Promise<unknown>;
    let acceptPartial: boolean | undefined;
    switch (product) {
      case InfluxProductType.Core:
      case InfluxProductType.Enterprise:
        acceptPartial = options.acceptPartial ?? true;
        send = () =>
          this.postLineProtocol("/api/v3/write_lp", lineProtocol, {
            db: database,
            precision,
            accept_partial: String(acceptPartial),
            no_sync: String(noSync),
          });
        break;
      case InfluxProductType.Clustered:
        send = () =>
          this.postLineProtocol("/api/v2/write", lineProtocol, {
            bucket: database,
            precision: SHORT_PRECISION_UNIT[precision],
          });
        break;
      case InfluxProductType.CloudDedicated:
      case InfluxProductType.CloudServerless:
        send = () =>
          this.writeThroughClientLibrary(lineProtocol, database, precision);
        break;
      default:
        throw new Error(`Unsupported InfluxDB product type: ${product}`);
    }

    for (let attempt = 1; ; attempt++) {
      try {
        await send();
        return;
      } catch (error) {
        const resolved = resolveWriteError(error, database, {
          lineProtocol,
          acceptPartial,
          attempts: attempt,
        });
        const delay = delayBeforeResend(resolved, attempt);
        if (delay === undefined) throw resolved;
        await sleep(delay);
      }
    }
  }

  private postLineProtocol(
    path: string,
    lineProtocol: string,
    query: Record<string, string>,
  ): Promise<unknown> {
    return this.baseService
      .getInfluxHttpClient()
      .post(`${path}?${new URLSearchParams(query)}`, lineProtocol, {
        headers: LINE_PROTOCOL_REQUEST_HEADERS,
      });
  }

  private async writeThroughClientLibrary(
    lineProtocol: string,
    database: string,
    precision: Precision,
  ): Promise<void> {
    const client = this.baseService.getClient();
    if (!client) throw new Error("InfluxDB client not initialized");
    await client.write(lineProtocol, database, undefined, {
      precision: SHORT_PRECISION_UNIT[precision],
    });
  }
}
