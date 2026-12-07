import { InfluxDBClient } from "@influxdata/influxdb3-client";
import { InfluxConfig, McpServerConfig } from "../config.js";
import { HttpClientService } from "./http-client.service.js";
import { InfluxProductType } from "../helpers/enums/influx-product-types.enum.js";
import { redactErrorDetails } from "./error-resolution.service.js";

export interface ConnectionInfo {
  isDataClientInitialized: boolean;
  url: string;
  hasToken: boolean;
  database?: string;
  type?: string;
}

export type ProbeOutcome = "ok" | "unreachable" | "credential_cannot_check";
export type HealthOutcome = ProbeOutcome | "endpoint_absent";

function failedProbeOutcome(status: number): ProbeOutcome {
  return status === 401 || status === 403
    ? "credential_cannot_check"
    : "unreachable";
}

export class BaseConnectionService {
  private client: InfluxDBClient | null = null;
  private config: McpServerConfig;
  private httpClient: HttpClientService;

  constructor(config: McpServerConfig) {
    this.config = config;
    this.httpClient = new HttpClientService();
    this.initializeClient();
  }

  private getDataHost(): string | undefined {
    const influx = this.config.influx;
    if (influx.type === InfluxProductType.CloudDedicated && influx.cluster_id) {
      return `https://${influx.cluster_id}.a.influxdb.io`;
    }
    if (influx.type === InfluxProductType.CloudServerless) {
      return influx.url;
    }
    return influx.url;
  }

  private getManagementHost(): string | undefined {
    const influx = this.config.influx;
    if (influx.type === InfluxProductType.CloudDedicated) {
      return "https://console.influxdata.com";
    }
    if (influx.type === InfluxProductType.CloudServerless) {
      return influx.url;
    }
    return influx.url;
  }

  private initializeClient(): void {
    try {
      const influxConfig = this.config.influx;
      if (this.hasDataClientConfig(influxConfig)) {
        const clientConfig: any = {
          host: this.getDataHost(),
          token: influxConfig.token,
        };
        this.client = new InfluxDBClient(clientConfig);
      }
    } catch (error) {
      console.error("Failed to initialize InfluxDB client:", error);
      this.client = null;
    }
  }

  private createAuthHeader(): string {
    const token = this.config.influx.token || "";
    if (this.config.influx.type === InfluxProductType.CloudServerless) {
      return `Token ${token}`;
    }
    return `Bearer ${token}`;
  }
  private hasDataClientConfig(config: InfluxConfig): boolean {
    if (config.type === InfluxProductType.CloudDedicated) {
      return !!(config.cluster_id && config.token);
    }
    if (config.type === InfluxProductType.CloudServerless) {
      return !!(config.url && config.token);
    }
    return !!(config.url && config.token);
  }

  hasDataCapabilities(): boolean {
    return this.hasDataClientConfig(this.config.influx);
  }

  hasManagementCapabilities(): boolean {
    const config = this.config.influx;
    if (config.type === InfluxProductType.CloudDedicated) {
      return !!(
        config.cluster_id &&
        config.account_id &&
        config.management_token
      );
    }
    if (config.type === InfluxProductType.Clustered) {
      return !!config.management_token;
    }
    if (config.type === InfluxProductType.CloudServerless) {
      return !!(config.url && config.token);
    }
    return !!(config.url && config.token);
  }

  validateDataCapabilities(): void {
    if (!this.hasDataCapabilities()) {
      const config = this.config.influx;
      if (config.type === InfluxProductType.CloudDedicated) {
        if (!config.cluster_id) {
          throw new Error(
            "Cloud Dedicated data operations require cluster_id in configuration",
          );
        }
        if (!config.token) {
          throw new Error(
            "Cloud Dedicated data operations require database token in configuration",
          );
        }
      } else if (config.type === InfluxProductType.CloudServerless) {
        if (!config.url) {
          throw new Error(
            "Cloud Serverless data operations require url (region-specific endpoint) in configuration",
          );
        }
        if (!config.token) {
          throw new Error(
            "Cloud Serverless data operations require database token in configuration",
          );
        }
      } else {
        if (!config.url) {
          throw new Error(
            "Core/Enterprise data operations require url in configuration",
          );
        }
        if (!config.token) {
          throw new Error(
            "Core/Enterprise data operations require token in configuration",
          );
        }
      }
    }
  }

  validateManagementCapabilities(): void {
    if (!this.hasManagementCapabilities()) {
      const config = this.config.influx;
      if (
        config.type === InfluxProductType.CloudDedicated ||
        config.type === InfluxProductType.Clustered
      ) {
        const missing = [];
        if (!config.cluster_id) missing.push("cluster_id");
        if (!config.account_id) missing.push("account_id");
        if (!config.management_token) missing.push("management_token");
        throw new Error(
          `Cloud Dedicated/Clustered management operations require: ${missing.join(", ")}`,
        );
      } else if (config.type === InfluxProductType.CloudServerless) {
        if (!config.url) {
          throw new Error(
            "Cloud Serverless management operations require url (region-specific endpoint) in configuration",
          );
        }
        if (!config.token) {
          throw new Error(
            "Cloud Serverless management operations require database token in configuration",
          );
        }
      } else {
        if (!config.url) {
          throw new Error(
            "Core/Enterprise management operations require url in configuration",
          );
        }
        if (!config.token) {
          throw new Error(
            "Core/Enterprise management operations require token with management permissions",
          );
        }
      }
    }
  }

  validateOperationSupport(
    operation: string,
    supportedTypes: InfluxProductType[],
  ): void {
    const currentType = this.config.influx.type as InfluxProductType;
    if (!supportedTypes.includes(currentType)) {
      const supportedNames = supportedTypes
        .map((type) => {
          switch (type) {
            case InfluxProductType.Core:
              return "Core";
            case InfluxProductType.Enterprise:
              return "Enterprise";
            case InfluxProductType.CloudDedicated:
              return "Cloud Dedicated";
            case InfluxProductType.CloudServerless:
              return "Cloud Serverless";
            case InfluxProductType.Clustered:
              return "Clustered";
            default:
              return type;
          }
        })
        .join(", ");

      const currentName =
        currentType === InfluxProductType.Core
          ? "Core"
          : currentType === InfluxProductType.Enterprise
            ? "Enterprise"
            : currentType === InfluxProductType.CloudDedicated
              ? "Cloud Dedicated"
              : currentType === InfluxProductType.CloudServerless
                ? "Cloud Serverless"
                : currentType === InfluxProductType.Clustered
                  ? "Clustered"
                  : currentType;

      throw new Error(
        `Operation '${operation}' is not supported for ${currentName}. Supported types: ${supportedNames}`,
      );
    }
  }

  getClient(): InfluxDBClient | null {
    return this.client;
  }

  getConnectionInfo(): ConnectionInfo {
    const influxConfig = this.config.influx;
    return {
      isDataClientInitialized: !!this.client,
      url: this.getDataHost() || "",
      hasToken: !!influxConfig.token,
      type: influxConfig.type,
    };
  }

  async ping(): Promise<{
    ok: boolean;
    outcome?: ProbeOutcome;
    version?: string;
    build?: string;
    cluster_uuid?: string;
    message?: string;
  }> {
    const url = this.getDataHost();
    if (!url) {
      return { ok: false, message: "No data host configured" };
    }
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/ping`, {
        headers: {
          Authorization: this.createAuthHeader(),
        },
      });
      const clusterUuid = response.headers.get("cluster-uuid") || undefined;
      const clusterIdentity = clusterUuid ? { cluster_uuid: clusterUuid } : {};
      if (response.ok) {
        const version = response.headers.get("x-influxdb-version") || undefined;
        let build = response.headers.get("x-influxdb-build") || undefined;
        if (!build) {
          if (version) {
            build = "Other";
          }
        }
        return { ok: true, version, build, ...clusterIdentity };
      } else {
        return {
          ok: false,
          ...clusterIdentity,
          outcome: failedProbeOutcome(response.status),
          message:
            failedProbeOutcome(response.status) === "credential_cannot_check"
              ? "This credential cannot check ping; permitted database reads may still work."
              : `Ping failed with status ${response.status}`,
        };
      }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getHealthStatus(): Promise<{
    status: string;
    checks?: any[];
    outcome?: HealthOutcome;
  }> {
    const url = this.getDataHost();
    if (!url || !this.client) {
      return { status: "fail" };
    }
    try {
      const response = await fetch(`${url.replace(/\/$/, "")}/health`, {
        headers: {
          Authorization: this.createAuthHeader(),
        },
      });
      if (response.ok) {
        try {
          const healthData: unknown = await response.json();
          if (healthData && typeof healthData === "object") {
            const status =
              "status" in healthData && typeof healthData.status === "string"
                ? healthData.status
                : "pass";
            const checks =
              "checks" in healthData && Array.isArray(healthData.checks)
                ? healthData.checks.map(redactErrorDetails)
                : undefined;
            return { status, checks };
          }
          return { status: "pass" };
        } catch {
          return { status: "pass" };
        }
      } else if (response.status === 404) {
        return { status: "unknown", outcome: "endpoint_absent" };
      } else {
        const outcome = failedProbeOutcome(response.status);
        return {
          status: outcome === "credential_cannot_check" ? "unknown" : "fail",
          outcome,
        };
      }
    } catch (_error) {
      return { status: "fail" };
    }
  }

  getInfluxHttpClient(forManagement = false): HttpClientService {
    const influxConfig = this.config.influx;
    const host =
      (forManagement ? this.getManagementHost() : this.getDataHost()) || "";

    let token: string = "";
    if (
      forManagement &&
      (influxConfig.type === InfluxProductType.CloudDedicated ||
        influxConfig.type === InfluxProductType.Clustered)
    ) {
      token = influxConfig.management_token || "";
    } else {
      token = influxConfig.token || "";
    }

    return HttpClientService.createInfluxClient(
      host,
      token,
      influxConfig.type,
      influxConfig.per_user_token === true,
    );
  }

  getConfig(): McpServerConfig {
    return this.config;
  }
}
