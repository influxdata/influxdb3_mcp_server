/**
 * Size limit for the rows that `query_sql` and `query_influxql` return.
 *
 * `maxRows` bounds the number of rows, but one wide row, such as a large text
 * field, can still fill an agent's context. This limit bounds the serialized
 * size of the returned rows as well. It drops whole rows from the end, never
 * part of a row, and the caller reports the cut as
 * `metadata.completeness: "capped"` with `cap_source: "size_bound"`.
 *
 *   INFLUX_MCP_QUERY_MAX_CHARS  characters of the serialized rows, default 50000, 0 off
 */

export const DEFAULT_QUERY_MAX_CHARS = 50_000;

export function loadQueryMaxChars(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.INFLUX_MCP_QUERY_MAX_CHARS;
  const parsed = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_QUERY_MAX_CHARS;
}

export interface SizeFit {
  /** How many leading records stay. */
  keep: number;
  /** True when records were dropped to fit. */
  limited: boolean;
}

/**
 * The largest number of leading records whose rendered rows fit `maxChars`.
 * `render` turns kept records into the rows the response carries, so csv and
 * jsonl payloads, which fold many records into one row, are measured as sent.
 * Rows are measured as indented JSON, the way the server returns them.
 * `keep` is 0 when even the first record is over the limit.
 */
export function fitRecordsToSize(
  records: unknown[],
  render: (kept: unknown[]) => unknown[],
  maxChars: number,
): SizeFit {
  const fits = (count: number) =>
    JSON.stringify(render(records.slice(0, count)), null, 2).length <= maxChars;
  if (maxChars === 0 || fits(records.length)) {
    return { keep: records.length, limited: false };
  }
  // Rendered size only grows with more records, so a binary search finds the cut.
  let low = 0;
  let high = records.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return { keep: low, limited: true };
}
