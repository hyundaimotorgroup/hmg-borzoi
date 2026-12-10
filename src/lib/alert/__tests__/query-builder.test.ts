import { describe, expect, it } from 'vitest';

import { buildThresholdFilteredQuery } from '../query-builder';

describe('buildThresholdFilteredQuery', () => {
  it('injects threshold conditions into multiline WHERE clauses before ORDER BY', () => {
    const query = `SELECT
  hostname() AS host,
  getMacro('shard') AS shard,
  getMacro('replica') AS replica,
  database,
  table,
  absolute_delay
FROM clusterAllReplicas('ckc02', system.replicas)
WHERE absolute_delay > 0
  AND is_readonly = 0
  AND is_session_expired = 0
ORDER BY shard`;

    const result = buildThresholdFilteredQuery(query, {
      columnName: 'absolute_delay',
      thresholds: [
        { operator: '>=', value: 1800 },
        { operator: '>=', value: 3600 },
      ],
    });

    expect(result.query).toContain('AND is_session_expired = 0 AND ({alertThresholdColumn:Identifier} >= {alertThresholdValue0:Float64} OR {alertThresholdColumn:Identifier} >= {alertThresholdValue1:Float64})');
    expect(result.queryParams).toEqual({
      alertThresholdColumn: 'absolute_delay', alertThresholdValue0: 1800, alertThresholdValue1: 3600,
    });
    expect(result.query).not.toContain('ORDER BY shard AND');
  });

  it('injects WHERE before ORDER BY for multiline queries without an existing WHERE clause', () => {
    const query = `SELECT
  host,
  absolute_delay
FROM system.replicas
ORDER BY host`;

    const result = buildThresholdFilteredQuery(query, {
      columnName: 'absolute_delay',
      thresholds: [{ operator: '>=', value: 1800 }],
    });

    expect(result.query).toContain('FROM system.replicas WHERE {alertThresholdColumn:Identifier} >= {alertThresholdValue0:Float64}');
    expect(result.query).not.toContain('ORDER BY host WHERE');
  });
  it('binds a generated aggregate column name as an identifier', () => {
    const result = buildThresholdFilteredQuery('SELECT count() FROM system.one', {
      columnName: 'count()',
      thresholds: [{ operator: '>=', value: 1 }],
    });
    expect(result.query).toContain('AS alert_result WHERE {alertThresholdColumn:Identifier}');
    expect(result.queryParams?.alertThresholdColumn).toBe('count()');
  });

  it('rejects an unsupported saved threshold operator', () => {
    expect(() => buildThresholdFilteredQuery('SELECT 5 AS total', {
      columnName: 'total',
      thresholds: [{ operator: 'contains', value: 1 }],
    })).toThrow('Invalid alert threshold');
  });
});
