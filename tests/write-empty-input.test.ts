import { describe, expect, it, vi } from "vitest";
import { WriteService } from "../src/services/write.service.js";
import { OperationError } from "../src/services/error-resolution.service.js";
import { InfluxProductType } from "../src/helpers/enums/influx-product-types.enum.js";
import {
  httpClientRecording,
  sdkClientRecording,
  stubBaseService,
} from "./helpers/write-service.js";

async function write(type: InfluxProductType, lineProtocol: string) {
  const base = stubBaseService(type);
  const http = httpClientRecording();
  const sdk = sdkClientRecording();
  vi.mocked(base.getInfluxHttpClient).mockReturnValue(http as any);
  vi.mocked(base.getClient).mockReturnValue(sdk as any);
  const error = await new WriteService(base)
    .writeLineProtocol(lineProtocol, "db", { precision: "second" })
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  const requests = http.post.mock.calls.length + sdk.write.mock.calls.length;
  return { error, requests };
}

describe("a write with no line protocol records", () => {
  // InfluxDB 3 Enterprise 3.12.4 accepts an empty body and creates the database.
  it.each(Object.values(InfluxProductType))(
    "is rejected before any request is sent to %s",
    async (type) => {
      const { error, requests } = await write(type, "");

      expect(requests).toBe(0);
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).code).toBe("invalid_arguments");
      expect((error as OperationError).message).toContain("Nothing was sent");
    },
  );

  it.each([
    ["whitespace", " \n\t\r\n"],
    ["comments", "# one\n  # two\n"],
  ])("is rejected when it holds only %s", async (_case, lineProtocol) => {
    const { error, requests } = await write(
      InfluxProductType.Core,
      lineProtocol,
    );

    expect(requests).toBe(0);
    expect((error as OperationError).code).toBe("invalid_arguments");
  });

  it("doesn't affect a record that follows a comment", async () => {
    const { error, requests } = await write(
      InfluxProductType.Core,
      "# note\nm v=1 1700000000",
    );

    expect(error).toBeUndefined();
    expect(requests).toBe(1);
  });
});
