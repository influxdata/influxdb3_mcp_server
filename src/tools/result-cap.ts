import { splitCsvRecordsKeepingNewlines } from "../services/query-payload.js";

/**
 * Optional size cap for the result of `execute_query`.
 *
 * `execute_query` is the deprecated, unbounded query tool, and since 2.0.0 it
 * keeps its behavior for existing clients. So the cap is off unless a
 * deployment turns it on. One unlucky query can return megabytes, which an LLM
 * client then has to carry in its context for the rest of the session. With
 * the cap on, this module trims a result to a row budget and a character
 * budget and says so in a notice that tells the caller how to ask a smaller
 * question. `query_sql` and `query_influxql` have their own bounds and report
 * them as `metadata.completeness`; see `services/result-size.ts`.
 *
 * Limits come from the environment, and each is off when unset or `0`:
 *   INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS   rows per result
 *   INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS  characters of the serialized result
 */

export interface ResultCapLimits {
  maxRows: number;
  maxChars: number;
}

export interface CappedResult {
  /** The serialized result, possibly trimmed. Does not include the notice. */
  text: string;
  truncated: boolean;
  /** Present only when `truncated`: tells the caller how to narrow the query. */
  notice?: string;
  rowsReturned: number;
  rowsTotal: number;
}

/** A value that is not a non-negative integer counts as unset, so the limit stays off. */
function limitFromEnv(raw: string | undefined): number {
  const parsed = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function loadResultCapLimits(
  env: Record<string, string | undefined> = process.env,
): ResultCapLimits {
  return {
    maxRows: limitFromEnv(env.INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS),
    maxChars: limitFromEnv(env.INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS),
  };
}

/** True when a deployment turned on at least one limit. */
export const resultCapEnabled = (limits: ResultCapLimits): boolean =>
  limits.maxRows > 0 || limits.maxChars > 0;

interface V1Series {
  values?: unknown[][];
  [key: string]: unknown;
}
interface V1Result {
  series?: V1Series[];
  [key: string]: unknown;
}
interface V1Body {
  results: V1Result[];
  [key: string]: unknown;
}

const isV1Body = (value: unknown): value is V1Body =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { results?: unknown }).results);

const seriesOf = (result: V1Result): V1Series[] =>
  Array.isArray(result?.series) ? result.series : [];

const valuesOf = (series: V1Series): unknown[][] =>
  Array.isArray(series?.values) ? series.values : [];

function countV1Rows(body: V1Body): number {
  return body.results
    .flatMap(seriesOf)
    .reduce((total, series) => total + valuesOf(series).length, 0);
}

/** A copy of a v1 body that keeps only the first `budget` rows, in order. */
function limitV1Rows(body: V1Body, budget: number): V1Body {
  let remaining = budget;
  const take = (series: V1Series): V1Series => {
    const values = valuesOf(series);
    const kept = values.slice(0, remaining);
    remaining -= kept.length;
    return { ...series, values: kept };
  };
  return {
    ...body,
    results: body.results.map((result) =>
      Array.isArray(result?.series)
        ? { ...result, series: result.series.map(take) }
        : result,
    ),
  };
}

/**
 * A result viewed as `total` rows that can be re-cut to any smaller row count.
 * Results with no row structure (an object, a scalar) have total 0 and are only
 * subject to the character cap.
 */
interface RowView {
  total: number;
  limit: (rows: number) => unknown;
  serialize: (value: unknown) => string;
}

// Indented like the uncapped output, so a result inside the limits is unchanged.
const prettyJson = (value: unknown): string =>
  JSON.stringify(value, null, 2) ?? "null";

function rowViewOf(result: unknown, format: string): RowView {
  if (Array.isArray(result)) {
    return {
      total: result.length,
      limit: (rows) => result.slice(0, rows),
      serialize: prettyJson,
    };
  }
  if (isV1Body(result)) {
    return {
      total: countV1Rows(result),
      limit: (rows) => limitV1Rows(result, rows),
      serialize: prettyJson,
    };
  }
  if (typeof result === "string") {
    if (format === "csv") {
      const [header = "", ...records] = splitCsvRecordsKeepingNewlines(result);
      return {
        total: records.length,
        limit: (rows) => header + records.slice(0, rows).join(""),
        serialize: String,
      };
    }
    const lines = result.split("\n");
    return {
      total: lines.length,
      limit: (rows) => lines.slice(0, rows),
      serialize: (value) =>
        typeof value === "string" ? value : (value as string[]).join("\n"),
    };
  }
  return { total: 0, limit: (): unknown => result, serialize: prettyJson };
}

/** Largest row count in [0, upper] whose serialization fits `maxChars`. */
function largestFittingRowCount(
  view: RowView,
  upper: number,
  maxChars: number,
): number {
  const fits = (rows: number) =>
    view.serialize(view.limit(rows)).length <= maxChars;
  const search = (low: number, high: number): number =>
    low >= high
      ? low
      : fits(Math.ceil((low + high) / 2))
        ? search(Math.ceil((low + high) / 2), high)
        : search(low, Math.ceil((low + high) / 2) - 1);
  return search(0, upper);
}

function buildNotice(
  returned: number,
  total: number,
  limits: ResultCapLimits,
  hardCut: boolean,
): string {
  const sizeBudget = [
    limits.maxRows > 0 ? `${limits.maxRows} rows` : undefined,
    limits.maxChars > 0 ? `${limits.maxChars} characters` : undefined,
  ]
    .filter(Boolean)
    .join(" / ");
  const shape =
    total > 0 && !hardCut
      ? `Returned ${returned} of ${total} rows`
      : "The result was cut";
  return [
    `RESULT TRUNCATED: ${shape} (limit ${sizeBudget}${hardCut ? "; the remainder was cut mid-record" : ""}).`,
    "The rest was dropped and cannot be fetched with this query.",
    "Do not repeat the same query: aggregate (COUNT, mean, max, last with GROUP BY), add a smaller LIMIT, filter on more columns, or narrow the time range.",
  ].join(" ");
}

export function capQueryResult(
  result: unknown,
  format: string,
  limits: ResultCapLimits,
): CappedResult {
  const view = rowViewOf(result, format);
  const rowCap = limits.maxRows > 0 ? limits.maxRows : Infinity;
  const rowsKept = Math.min(view.total, rowCap);
  const rowsTrimmed = rowsKept < view.total;

  const afterRowCap = rowsTrimmed ? view.limit(rowsKept) : result;
  const afterRowCapText = view.serialize(afterRowCap);
  const fitsChars =
    limits.maxChars === 0 || afterRowCapText.length <= limits.maxChars;

  if (fitsChars) {
    return {
      text: afterRowCapText,
      truncated: rowsTrimmed,
      ...(rowsTrimmed && {
        notice: buildNotice(rowsKept, view.total, limits, false),
      }),
      rowsReturned: rowsKept,
      rowsTotal: view.total,
    };
  }

  // Too many characters for the row count: drop whole rows until it fits. If
  // even zero rows (or a result with no rows at all) does not fit, hard-cut.
  const fitting =
    view.total > 0
      ? largestFittingRowCount(view, rowsKept, limits.maxChars)
      : 0;
  const fittingText = view.total > 0 ? view.serialize(view.limit(fitting)) : "";
  const hardCut = view.total === 0 || fittingText.length > limits.maxChars;
  const text = hardCut
    ? afterRowCapText.slice(0, limits.maxChars)
    : fittingText;
  return {
    text,
    truncated: true,
    notice: buildNotice(hardCut ? 0 : fitting, view.total, limits, hardCut),
    rowsReturned: hardCut ? 0 : fitting,
    rowsTotal: view.total,
  };
}
