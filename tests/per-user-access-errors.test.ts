import { describe, expect, it } from "vitest";
import {
  markPerUserTokenError,
  operationErrorDetails,
  resolveOperationError,
} from "../src/services/error-resolution.service.js";

const refused = (status: number) => ({
  isAxiosError: true,
  message: `Request failed with status code ${status}`,
  response: {
    status,
    data: status === 401 ? { error: "not authenticated" } : "",
  },
});

describe("access failures by token origin", () => {
  it("asks to renew a shared token that InfluxDB refuses", () => {
    const error = resolveOperationError(refused(401));

    expect(error.code).toBe("credential_invalid");
    expect(error.recovery).toBe("renew_credential");
    expect(error.fix).toBeUndefined();
  });

  it("names the person's InfluxDB user when their own token is refused", () => {
    const error = resolveOperationError(markPerUserTokenError(refused(401)));

    expect(error.code).toBe("influxdb_identity_rejected");
    expect(error.recovery).toBe("none");
  });

  it("carries the per-user fix into a table's error in investigate_database", () => {
    const details = operationErrorDetails(
      markPerUserTokenError(refused(403)),
      "metadata_unavailable",
    );

    expect(details.code).toBe("not_found_or_denied");
    expect(details.fix).toContain("your own InfluxDB user's roles");
  });
});
