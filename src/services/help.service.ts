export class HelpService {
  getHelp(): string {
    return INFLUXDB_HELP_CONTENT;
  }
}

const INFLUXDB_HELP_CONTENT = `
INFLUXDB 3 MCP SERVER HELP

Capability evidence: supported routes below describe configured product behavior,
not the current credential's permissions. Query and metadata permissions are
unknown until the corresponding call succeeds. A health or ping denial does not
mean that permitted database reads are unavailable.

Recovery: inspect error.code and error.recovery. Renew invalid credentials;
influxdb_identity_rejected means InfluxDB refused the token issued for the
signed-in person: usually it has no user for them, or its OAuth issuer or
audience doesn't match this server's. Follow error.fix and don't sign in again;
use describe_table or list_tables for schema reference failures. Retry the same
call only when retryable is true. Unverified server error signatures retain
recovery=none. EXPLAIN inspects a SQL plan; EXPLAIN ANALYZE executes the query
with the normal bounds. query_sql and query_influxql accept database/db and
query/q aliases; differing values are invalid_arguments.

Enterprise user JWTs: a 401 does not distinguish an expired or malformed JWT
from a node that does not accept it. Check the credential and use the node
that issued it before signing in again. Listing databases does not prove
query permission: the Auditor role can list databases but cannot query them,
and list_tables requires query permission. A 403 alone does not identify a role.

=== LINE PROTOCOL WRITING ===

Line Protocol Format:
measurement,tag1=value1,tag2=value2 field1=value1,field2=value2 timestamp

Examples:
- temperature,location=office value=23.5 1640995200000000000
- sensor_data,device=sensor1,location=room1 temperature=22.5,humidity=45.2,status="ok"
- cpu_usage,host=server1,region=us-east cpu_percent=85.2,memory_percent=67.1 1640995200000000000

Rules:
- Tags are indexed metadata (strings only), fields contain actual data
- Tag values cannot contain spaces, use quotes for field string values
- Timestamp is optional, but put one on every line. Its unit is the precision parameter. When a write's outcome is unknown, resending timestamped lines can't store a second point, and query_sql can match each line by its tags and time.
- Escape special characters in tag values: spaces, commas, equals signs
- Multiple measurements can be written in one call (separate by newlines)

Common Errors:
- Missing field (at least one field required)
- Invalid timestamp format
- Unescaped special characters in tag values
- Retention period violations (Cloud instances): Writing data outside retention window

=== QUERYING DATA ===

Supported Query Languages:
- InfluxDB 3 supports both SQL and InfluxQL. Flux is not supported.
- Use the MCP tool query_sql for SQL and query_influxql for InfluxQL across supported products. The server selects the appropriate transport and endpoint for the configured product.
- InfluxDB 3 Core, Enterprise, and InfluxDB 3 Cloud support /api/v3/query_influxql and the v1-compatible /query endpoint for InfluxQL.
- InfluxDB Cloud Serverless, InfluxDB Cloud Dedicated, and InfluxDB Clustered use the v1 /query endpoint for InfluxQL.

SQL Syntax for InfluxDB 3:
SELECT field1, field2 FROM measurement WHERE time >= 'timestamp' AND tag1 = 'value'

Time Filtering:
- WHERE time >= '2024-01-01T00:00:00Z'
- WHERE time >= now() - interval '1 hour'
- WHERE time BETWEEN '2024-01-01' AND '2024-01-02'

Common Queries:
- List measurements: SELECT DISTINCT table_name FROM information_schema.measurements
- Get schema: DESCRIBE measurement_name
- Recent data: SELECT * FROM measurement ORDER BY time DESC LIMIT 10
- Aggregates: SELECT AVG(field1), MAX(field2) FROM measurement WHERE time >= now() - interval '1 day'

Cloud Dedicated & Cloud Serverless Additional Requirements:
- CAST aggregations: Use CAST(COUNT(*) AS DOUBLE), CAST(AVG(field) AS DOUBLE), etc.
- GROUP BY compliance: Include all grouped columns in SELECT clause
- Information schema: Use SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'iox'
- Schema queries: SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'measurement' AND table_schema = 'iox'
- Required for: COUNT, SUM, AVG, MIN, MAX aggregation functions
- Without CAST: Aggregations may return empty results or be missing from response

Cloud Examples with CAST:
- Count records: SELECT building, CAST(COUNT(*) AS DOUBLE) AS count FROM sensors GROUP BY building
- Averages: SELECT region, CAST(AVG(cpu_usage) AS DOUBLE) AS avg_cpu FROM metrics GROUP BY region
- Mixed aggregations: SELECT service, CAST(SUM(requests) AS DOUBLE) AS total_requests, CAST(AVG(response_time) AS DOUBLE) AS avg_response FROM app_metrics GROUP BY service

Performance Tips:
- Always include time filters for better performance
- Use specific field names instead of SELECT *
- Index on tags for filtering, not fields
- Use LIMIT for large datasets to avoid memory issues
- Test with COUNT(*) first to check data size before complex queries

=== READING QUERY RESULTS ===

query_sql and query_influxql return rows, warnings, and metadata. Carry these
into your answer:
- metadata.completeness: "complete", "capped", or "interrupted". Say when a
  result is capped or interrupted; never present it as the whole data set.
- metadata.cap and metadata.cap_source when capped: the bound, and where it
  came from. server_bound: the row bound (raise maxRows or narrow the query).
  query_limit: the query's own LIMIT (raise the LIMIT). size_bound: the size
  limit on the returned rows, with cap in characters (raising maxRows does not
  help; select fewer columns, aggregate, or narrow the time range, then query
  again). Rows after the cut were dropped, not hidden.
- metadata.row_count: the rows the answer is based on.
- warnings: for example limit_added, limit_reached (more rows may exist),
  missing_time_predicate, format_mismatch.
- Errors: say the query failed and why. A failure is never "no data", and an
  empty successful result means no rows matched.
- An interrupted result returns ok: false with the rows received. Use them
  only as partial results, and say so.
Leave out request and query IDs and timings unless asked. Answer
conversationally; return raw JSON, with its metadata intact, only when asked.

=== TOKEN MANAGEMENT ===

Token Types:
1. Operator Token: Super admin with full system access (only one per instance)
2. Named Admin Tokens: Administrative access, can manage resource tokens but not other admin tokens
3. Resource Tokens (Enterprise only): Limited to specific databases with read/write permissions

Available Operations:
- Create named admin tokens: create_admin_token tool
- Create Enterprise resource tokens: create_resource_token tool
- List admin tokens: list_admin_tokens tool (filter by name)
- List Enterprise resource tokens: list_resource_tokens tool (filter by name, database, order by various fields)
- Delete any token: delete_token tool (provide exact token name)
- Regenerate operator token: regenerate_operator_token tool (⚠️ DANGEROUS - see admin tokens section)

Security Best Practices:
- Use Enterprise resource tokens for applications (principle of least privilege)
- Named admin tokens for administrative tasks including resource token management
- Operator token only for critical system operations and admin token management
- Set expiration times when possible (named admin and resource tokens support expiry_secs)
- Rotate tokens regularly
- Store tokens securely (environment variables, not in code)

Token Permissions Format:
- Operator: "*:*:*" (all permissions including admin token management)
- Named Admin: "*:*:*" (all permissions except managing other admin tokens)
- Resource: "database1:read,write" or "database1:read" etc.

=== ADMIN TOKENS ===

Admin Token Types:
1. Operator Token: Super admin with full permissions including admin token management
2. Named Admin Tokens: Administrative permissions, can manage resource tokens but not other admin tokens

Named Admin Token Operations:
- Create: Use create_admin_token tool (optionally provide name and expiry_secs)
- List: Use list_admin_tokens tool (can filter by token name - partial match)
- Delete: Use delete_token tool (provide exact token name)

Operator Token Operations:
- Regenerate: Use regenerate_operator_token tool (⚠️ USE WITH EXTREME CAUTION)

Key Differences:
- Operator token: Can create/delete/manage ALL tokens (admin and resource tokens)
- Named admin tokens: Full database and system access, can manage resource tokens but cannot manage other admin tokens
- Both have "*:*:*" permissions but operator has additional admin token management capabilities

Use Cases for Named Admin Tokens:
- Database management
- User administration
- Resource token management (create, list, delete resource tokens)
- System configuration
- Backup operations
- Dedicated token management role (create a named admin specifically for managing resource tokens)

⚠️ OPERATOR TOKEN REGENERATION WARNING:
The regenerate_operator_token tool will:
- Invalidate the current operator token immediately
- Generate a new operator token  
- Require updating INFLUX_TOKEN environment variable
- Require restarting the MCP server
- Cannot be undone (irreversible operation)
Use only when absolutely necessary and ensure you can update the environment!

=== RESOURCE TOKENS (ENTERPRISE ONLY) ===

Resource Token Operations:
- Create: Use create_resource_token tool with specific databases and actions
- List: Use list_resource_tokens tool with filtering options:
  * Filter by database name (partial match)
  * Filter by token name (partial match)  
  * Order by: created_at, token_id, or name
  * Order direction: ASC or DESC (default ASC)
- Delete: Use delete_token tool (provide exact token name)

Scope to specific databases with limited permissions.

Permission Examples:
- Read-only: databases=["mydb"], actions=["read"]
- Write-only: databases=["mydb"], actions=["write"]  
- Full access: databases=["mydb"], actions=["read", "write"]
- Multi-database: databases=["db1", "db2"], actions=["read", "write"]

Best Practices:
- Use separate tokens for different applications
- Grant minimal required permissions
- Set expiration times for temporary access (expiry_secs parameter)
- Use descriptive names for token identification

=== DATABASE MANAGEMENT ===

Database Operations:
- Create: Use create_database tool (provide database name, optional configuration parameters)
- Update: Use update_database tool (Cloud Dedicated and Cloud Serverless only - see parameters below)
- List: Use list_databases tool (no parameters - shows all databases)
- Delete: Use delete_database tool (provide exact database name - PERMANENT, no recovery)

Cloud Dedicated Parameters (create_database and update_database):
- maxTables: Maximum number of tables (default: 500)
- maxColumnsPerTable: Maximum columns per table (default: 200)
- retentionPeriod: Retention period in nanoseconds (default: 0 = no expiration)

Cloud Serverless Parameters (create_database and update_database):
- description: Bucket description for documentation
- retentionPeriod: Retention period in nanoseconds (default: 30 days)
- newName: New bucket name (update_database only - for renaming buckets)

Naming Rules:
- Alphanumeric characters, dashes (-), underscores (_), forward slashes (/)
- Must start with letter or number
- Maximum 64 characters
- Case sensitive

Database Structure:
- Contains measurements (tables)
- Each measurement has tags (indexed) and fields (data)
- Schema evolves dynamically with data (all InfluxDB versions)

Best Practices:
- Use descriptive database names
- Separate different data types into different databases
- Consider retention policies for large datasets
- Regular backups before deletion operations

Note: The list_databases tool returns all available databases with their details.
No filtering or querying parameters are supported - it shows the complete list.

=== TROUBLESHOOTING ===

Connection Issues:
1. Use health_check tool for comprehensive instance status (flexible assessment based on available endpoints)
2. Verify INFLUX_URL environment variable
3. Confirm INFLUX_TOKEN has proper permissions
4. Test network connectivity to InfluxDB server

Health Check Notes:
- Different InfluxDB product types support different endpoints
- Cloud Dedicated and InfluxDB 3 Cloud do not have a /health endpoint. A 404 from /health is reported as endpoint_absent, and /ping decides health.
- /ping reports cluster_uuid when the server sends it, including on a 403, so a run can show which cluster it reached.
- Different tokens may have not access to certain endpoints
- If /health or /ping passes, the instance is considered operational. SDK initialization is configured evidence only. A credential denied both checks leaves health unknown.

Authentication Errors:
- Token expired or invalid
- Insufficient permissions for operation
- Token not properly configured for target database

Query Errors:
- Invalid syntax for the selected query language (SQL or InfluxQL); Flux is not supported
- Missing time filters causing performance issues
- Incorrect measurement or field names
- Wrong database specified

Write Errors:
- Invalid line protocol format
- Missing required fields
- Tag value formatting issues
- Database doesn't exist
- Retention period violations (Cloud instances): Data timestamp outside allowed retention window

Performance Issues:
- Add time range filters to queries
- Use appropriate aggregation functions
- Index usage (tags vs fields)
- Consider data retention policies
`;
