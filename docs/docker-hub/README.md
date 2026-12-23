# InfluxDB 3 MCP Server

Connect AI agents and other Model Context Protocol (MCP) clients to InfluxDB 3.
The server provides tools to explore schemas, run SQL and InfluxQL queries,
write line protocol, and manage databases and tokens.

It works with self-managed and InfluxData-hosted InfluxDB 3 products. For the
supported products, see
[Product coverage](https://github.com/influxdata/influxdb3_mcp_server#product-coverage).

## Supported tags

- `latest`: the most recent stable release
- `X.Y.Z`: a specific release

To control when you upgrade, use a specific release. For available versions, see
[Tags](https://hub.docker.com/r/influxdata/influxdb3-mcp-server/tags).

## Quick start

Your MCP client starts the container and communicates with it over standard
input and output. You need Docker, a running InfluxDB instance, and an InfluxDB
token.

Add the server to your MCP client configuration. This example connects to
InfluxDB 3 Core on the same machine:

```json
{
  "mcpServers": {
    "influxdb": {
      "command": "docker",
      "args": [
        "run",
        "--rm",
        "--interactive",
        "--add-host=host.docker.internal:host-gateway",
        "--env",
        "INFLUX_DB_INSTANCE_URL",
        "--env",
        "INFLUX_DB_TOKEN",
        "--env",
        "INFLUX_DB_PRODUCT_TYPE",
        "--env",
        "INFLUX_MCP_TOOL_PROFILE",
        "influxdata/influxdb3-mcp-server:latest"
      ],
      "env": {
        "INFLUX_DB_INSTANCE_URL": "http://host.docker.internal:8181/",
        "INFLUX_DB_TOKEN": "YOUR_INFLUXDB_TOKEN",
        "INFLUX_DB_PRODUCT_TYPE": "core",
        "INFLUX_MCP_TOOL_PROFILE": "readonly"
      }
    }
  }
}
```

Replace `YOUR_INFLUXDB_TOKEN` with your token. In a container, `localhost` is the
container itself, so use `host.docker.internal` to reach InfluxDB on the host.
For a remote instance, use its URL and remove the `--add-host` argument.

If Docker reports `no matching manifest` for your platform, add
`"--platform", "linux/amd64"` after `"run"`. Docker then runs the image with
emulation.

Restart your MCP client, and then ask it to list your databases.

## Configuration

Pass each variable to the container with `--env`.

| Environment variable      | Description                                                                                                               |
| :------------------------ | :------------------------------------------------------------------------------------------------------------------------ |
| `INFLUX_DB_PRODUCT_TYPE`  | Your InfluxDB product, for example `core` or `enterprise`.                                                                |
| `INFLUX_DB_INSTANCE_URL`  | The URL of your InfluxDB instance.                                                                                        |
| `INFLUX_DB_TOKEN`         | Your InfluxDB token.                                                                                                      |
| `INFLUX_MCP_TOOL_PROFILE` | The tools that the server provides: `readonly`, `readwrite`, or `operator`. The default, `operator`, provides every tool. |

Required variables depend on your product. For the values to use, see
[Set environment variables](https://github.com/influxdata/influxdb3_mcp_server#1-set-environment-variables).

The tool profile doesn't restrict the token. Use a token that has only the
permissions your agent needs.

## Learn more

- [Full README](https://github.com/influxdata/influxdb3_mcp_server#readme):
  tools, product coverage, and HTTP transport
- [Release notes](https://github.com/influxdata/influxdb3_mcp_server/releases)
- [InfluxDB 3 documentation](https://docs.influxdata.com/influxdb3/)
- [Report an issue](https://github.com/influxdata/influxdb3_mcp_server/issues)

## License

[MIT](https://github.com/influxdata/influxdb3_mcp_server/blob/main/LICENSE-MIT.txt)
or [Apache 2.0](https://github.com/influxdata/influxdb3_mcp_server/blob/main/LICENSE-APACHE.txt)
