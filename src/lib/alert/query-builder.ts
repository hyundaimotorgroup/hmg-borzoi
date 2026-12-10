import { isAlertThresholdOperator } from './thresholds';

export interface FilterOptions {
  columnName?: string;
  thresholds?: Array<{
    operator?: string;
    value?: number;
  }>;
}

export function buildThresholdFilteredQuery(
  originalQuery: string,
  { columnName, thresholds }: FilterOptions,
): { query: string; queryParams?: Record<string, unknown> } {
  if (!columnName || !thresholds?.length) return { query: originalQuery };

  const queryParams: Record<string, string | number> = { alertThresholdColumn: columnName };
  const conditions = thresholds.map(({ operator, value }, index) => {
    if (!isAlertThresholdOperator(operator) || typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('Invalid alert threshold');
    }
    const key = `alertThresholdValue${index}`;
    queryParams[key] = value;
    return `{alertThresholdColumn:Identifier} ${operator} {${key}:Float64}`;
  });
  const thresholdCondition = conditions.length === 1 ? conditions[0] : `(${conditions.join(' OR ')})`;
  const queryTrimmed = originalQuery.trim().replace(/;$/, '');
  const wrap = () => ({
    query: `SELECT * FROM (${queryTrimmed}) AS alert_result WHERE ${thresholdCondition}`,
    queryParams,
  });
  const hasAggregateInSelect = /\b(sum|avg|count|min|max|any|groupArray)\s*\(/i.test(queryTrimmed);
  if (hasAggregateInSelect) return wrap();

  // Bound the lookahead's backtracking even for long runs of whitespace.
  const clauseTerminator = String.raw`\s*(?:GROUP\s{1,20}BY|ORDER\s{1,20}BY|LIMIT|FORMAT|SETTINGS|$)`;

  const hasGroupBy = /\bGROUP\s+BY\b/i.test(queryTrimmed);

  if (hasGroupBy) {
    const hasHaving = /\bHAVING\b/i.test(queryTrimmed);

    if (hasHaving) {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bHAVING\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        `$1 AND ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    } else {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bGROUP\s+BY\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        `$1 HAVING ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    }
  } else {
    const hasWhere = /\bWHERE\b/i.test(queryTrimmed);

    if (hasWhere) {
      const result = queryTrimmed.replace(
        new RegExp(String.raw`(\bWHERE\b[\s\S]+?)(?=${clauseTerminator})`, 'i'),
        `$1 AND ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    } else {
      const result = queryTrimmed.replace(
        /(\bFROM\b[\s\S]+?)(?=\s*(?:WHERE|GROUP\s{1,20}BY|ORDER\s{1,20}BY|LIMIT|FORMAT|SETTINGS|$))/i,
        `$1 WHERE ${thresholdCondition}`
      );
      if (result === queryTrimmed) {
        return wrap();
      }
      return { query: result, queryParams };
    }
  }
}
