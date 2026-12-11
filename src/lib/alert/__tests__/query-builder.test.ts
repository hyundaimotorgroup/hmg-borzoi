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
FROM clusterAllReplicas('example-cluster-2', system.replicas)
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

    expect(result.query).toContain('AND is_session_expired = 0 AND (`absolute_delay` >= {alertThresholdValue0:Int64} OR `absolute_delay` >= {alertThresholdValue1:Int64})');
    expect(result.queryParams).toEqual({
      alertThresholdValue0: 1800, alertThresholdValue1: 3600,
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

    expect(result.query).toContain('FROM system.replicas WHERE `absolute_delay` >= {alertThresholdValue0:Int64}');
    expect(result.query).not.toContain('ORDER BY host WHERE');
  });
  it('quotes an unaliased aggregate result column that contains apostrophes', () => {
    const aggregate = "sumIf(amount, status = 'ok')";
    const result = buildThresholdFilteredQuery(`SELECT ${aggregate} FROM payment_totals`, {
      columnName: aggregate,
      thresholds: [{ operator: '>=', value: 1 }],
    });
    expect(result.query).toContain("AS alert_result WHERE `sumIf(amount, status = 'ok')` >= {alertThresholdValue0:Int64}");
    expect(result.queryParams).toEqual({ alertThresholdValue0: 1 });
  });

  it('keeps integer thresholds exact and binds fractional thresholds as floats', () => {
    const result = buildThresholdFilteredQuery('SELECT amount FROM payment_totals', {
      columnName: 'amount',
      thresholds: [{ operator: '>=', value: -1 }, { operator: '>=', value: 2.5 }],
    });
    expect(result.query).toContain('`amount` >= {alertThresholdValue0:Int64} OR `amount` >= {alertThresholdValue1:Float64}');
    expect(result.queryParams).toEqual({ alertThresholdValue0: -1, alertThresholdValue1: 2.5 });
  });

  it('binds large integer literals without converting them to floating point', () => {
    const result = buildThresholdFilteredQuery('SELECT amount FROM payment_totals', {
      columnName: 'amount',
      thresholds: [{ operator: '>=', value: 1000000000000000000 }, { operator: '>=', value: 100000000000000000000 }],
    });
    expect(result.query).toContain('{alertThresholdValue0:Int64}');
    expect(result.query).toContain('{alertThresholdValue1:Int128}');
    expect(result.queryParams).toEqual({
      alertThresholdValue0: '1000000000000000000',
      alertThresholdValue1: '100000000000000000000',
    });
  });

  it('keeps replacement syntax in a quoted name literal', () => {
    const result = buildThresholdFilteredQuery('SELECT * FROM payment_totals', {
      columnName: 'total$&',
      thresholds: [{ operator: '>=', value: 1 }],
    });
    expect(result.query).toBe('SELECT * FROM payment_totals WHERE `total$&` >= {alertThresholdValue0:Int64}');
  });

  it('rejects an unsupported saved threshold operator', () => {
    expect(() => buildThresholdFilteredQuery('SELECT 5 AS total', {
      columnName: 'total',
      thresholds: [{ operator: 'contains', value: 1 }],
    })).toThrow('Invalid alert threshold');
  });
});
