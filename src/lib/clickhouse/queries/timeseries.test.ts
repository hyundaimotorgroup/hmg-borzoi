import { describe, expect, it } from 'vitest';
import { buildTimeseriesQuery } from './timeseries';

const window = {
  startUtc: '2026-06-01T00:00:00',
  endUtc: '2026-06-01T01:00:00',
  intervalSeconds: 60,
};

describe('buildTimeseriesQuery system log filters', () => {
  it('uses PREWHERE for metric_log metrics', () => {
    const query = buildTimeseriesQuery('currentQueryMemory', window).query;

    expect(query).toContain('as current_memory_bytes');
    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("event_time < toDateTime('2026-06-01T01:00:00', 'UTC')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses per-node host idle samples for the CPU history', () => {
    const { query, table } = buildTimeseriesQuery('cpu', window);

    expect(table).toBe('async_metric_log');
    expect(query).toContain("merge('system', '^asynchronous_metric_log");
    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("event_time < toDateTime('2026-06-01T01:00:00', 'UTC')");
    expect(query).toContain("coalesce(\n  avgOrNullIf(value, startsWith(metric, 'OSIdleTimeCPU') AND isFinite(value) AND value >= 0),");
    expect(query).toContain("avgOrNullIf(value, metric = 'OSIdleTimeNormalized' AND isFinite(value) AND value >= 0)");
    expect(query).toContain("WHERE (startsWith(metric, 'OSIdleTimeCPU') OR metric = 'OSIdleTimeNormalized')");
    expect(query).toContain('GROUP BY event_time, hostname');
    expect(query).toContain('HAVING idle_ratio IS NOT NULL');
    expect(query).toContain('round(100 * (1 - avg(least(idle_ratio, 1))), 2) as cpu_usage_percent');
    expect(query).toContain('GROUP BY time, hostname');
  });

  it('uses PREWHERE for async_metric_log metrics', () => {
    const query = buildTimeseriesQuery('memory', window).query;

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE metric IN ('MemoryResident', 'OSMemoryTotal')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses PREWHERE for query_log metrics', () => {
    const query = buildTimeseriesQuery('queryDuration', window).query;

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain("WHERE type IN ('QueryFinish')");
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });

  it('uses PREWHERE for error_log metrics', () => {
    const query = buildTimeseriesQuery('connectionErrors', window).query;

    expect(query).toContain("PREWHERE event_date >= toDate('2026-06-01')");
    expect(query).toContain('WHERE code = 210');
    expect(query).not.toMatch(/\n\s*WHERE event_date\b/);
  });
});
