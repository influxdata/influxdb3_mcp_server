import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WriteService } from "../src/services/write.service.js";
import { OperationError } from "../src/services/error-resolution.service.js";
import { InfluxProductType } from "../src/helpers/enums/influx-product-types.enum.js";
import { stubBaseService } from "./helpers/write-service.js";
import {
  CORE_429_V3_WAL_BUFFER_FULL,
  SYNTHETIC_429_RETRY_AFTER_2S,
} from "./fixtures/write-errors-3.12.2.js";
import { SYNTHETIC_503_WITHOUT_BODY } from "./fixtures/write-errors.js";

const LINE = "m,host=a v=1 1700000000";
const ACCEPTED = { status: 204, data: "" };

const refusedConnection = Object.assign(new Error("connect ECONNREFUSED"), {
  code: "ECONNREFUSED",
});
const resetConnection = Object.assign(new Error("socket hang up"), {
  code: "ECONNRESET",
});
const retryAfter = (seconds: number) => ({
  ...SYNTHETIC_429_RETRY_AFTER_2S,
  response: {
    ...SYNTHETIC_429_RETRY_AFTER_2S.response,
    headers: { "retry-after": String(seconds) },
  },
});

/** A Core write whose HTTP client answers with `replies` in order. */
function writeAnswering(...replies: unknown[]) {
  return send(LINE, replies);
}

function send(lines: string, replies: unknown[]) {
  const post = vi.fn();
  for (const reply of replies) {
    if (reply === ACCEPTED) post.mockResolvedValueOnce(reply);
    else post.mockRejectedValueOnce(reply);
  }
  const base = stubBaseService(InfluxProductType.Core);
  vi.mocked(base.getInfluxHttpClient).mockReturnValue({ post } as any);
  const write = new WriteService(base).writeLineProtocol(lines, "db", {
    precision: "second",
  });
  // Recorded now so a rejection before the timers run isn't unhandled.
  const outcome = write.then(
    () => undefined,
    (error: unknown) => error,
  );
  return { post, outcome };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a write the server refused, so nothing was stored", () => {
  it.each([
    ["a WAL-full 429", CORE_429_V3_WAL_BUFFER_FULL],
    ["a 503", SYNTHETIC_503_WITHOUT_BODY],
    ["a refused connection", refusedConnection],
  ])("is resent after 1 s, then 2 s, for %s", async (_case, refusal) => {
    const { post, outcome } = writeAnswering(refusal, refusal, ACCEPTED);

    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(post).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("stops after three attempts and says nothing was written", async () => {
    const { post, outcome } = writeAnswering(
      CORE_429_V3_WAL_BUFFER_FULL,
      CORE_429_V3_WAL_BUFFER_FULL,
      CORE_429_V3_WAL_BUFFER_FULL,
    );
    await vi.runAllTimersAsync();

    const error = (await outcome) as OperationError;
    expect(post).toHaveBeenCalledTimes(3);
    expect(error.code).toBe("write_unavailable");
    expect(error.recovery).toBe("none");
    expect(error.write).toMatchObject({ stored: "none", attempts: 3 });
    expect(error.fix).toMatch(/sent the request 3 times/);
    expect(error.fix).toMatch(/Don't resend in this turn/);
  });

  it("waits as long as Retry-After asks, up to 5 s", async () => {
    const { post, outcome } = writeAnswering(retryAfter(2), ACCEPTED);

    await vi.advanceTimersByTimeAsync(1999);
    expect(post).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toBeUndefined();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("doesn't wait when Retry-After asks for longer than 5 s", async () => {
    const { post, outcome } = writeAnswering(retryAfter(30));

    const error = (await outcome) as OperationError;
    expect(post).toHaveBeenCalledTimes(1);
    expect(error.retry_after_ms).toBe(30_000);
    expect(error.write?.attempts).toBeUndefined();
    expect(error.fix).toMatch(/asked to wait 30 s/);
  });
});

describe("a write that may have been stored", () => {
  it.each([429, 503])(
    "never replays a partial batch on HTTP %i",
    async (status) => {
      const data = [{ line_number: 2, error_message: "bad field" }];
      const { post, outcome } = send("m v=1\nm v=2", [
        { response: { status, data: { data } } },
      ]);
      await vi.runAllTimersAsync();

      const error = (await outcome) as OperationError;
      expect(post).toHaveBeenCalledTimes(1);
      expect(error.code).toBe("write_lines_rejected");
      expect(error.write?.stored).toBe("some");
      expect(error.fix).toContain("resend only the rejected lines");
    },
  );

  it("isn't resent by the server", async () => {
    const { post, outcome } = writeAnswering(resetConnection);

    const error = (await outcome) as OperationError;
    expect(post).toHaveBeenCalledTimes(1);
    expect(error.code).toBe("write_outcome_unknown");
    expect(error.write?.stored).toBe("unknown");
  });
});
