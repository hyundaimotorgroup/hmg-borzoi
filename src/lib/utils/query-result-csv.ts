const INTEGER_TYPE = /^(?:U?Int(?:8|16|32|64|128|256))$/;
const REAL_TYPE = /^(?:Float(?:32|64)|BFloat16|Decimal(?:32|64|128|256)?\(\d+(?:,\s*\d+)?\))$/;
const INTEGER_TEXT = /^[+-]?\d+$/;
const REAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const FORMULA_PREFIX = /^[=+@－＋＝＠-]/u;
const LEADING_CONTROL = /^[\t\r\n]/;
// Excel needs this to detect UTF-8, but other CSV readers can take it as part of the first column name.
const UTF8_BOM = '\uFEFF';

function numericTextPattern(type: string): RegExp | undefined {
  let baseType = type;
  let wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(baseType);
  while (wrapped) {
    baseType = wrapped[1];
    wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(baseType);
  }
  if (INTEGER_TYPE.test(baseType)) return INTEGER_TEXT;
  if (REAL_TYPE.test(baseType)) return REAL_TEXT;
  return undefined;
}

function csvCell(value: unknown, numericPattern?: RegExp): string {
  const text = String(value);
  const isNumeric = typeof value === 'number' || typeof value === 'bigint' ||
    (typeof value === 'string' && numericPattern?.test(text));
  const safeText = !isNumeric && (LEADING_CONTROL.test(text) || FORMULA_PREFIX.test(text.trimStart()))
    ? "'" + text
    : text;
  return '"' + safeText.replace(/"/g, '""') + '"';
}

export function serializeQueryResultCsv(columns: string[], rows: unknown[][], columnTypes?: string[]): string {
  const numericPatterns = columnTypes?.map(numericTextPattern);
  return [
    columns.map((column) => csvCell(column)).join(','),
    ...rows.map((row) => row.map((value, index) => csvCell(value, numericPatterns?.[index])).join(',')),
  ].join('\n');
}

export function createQueryResultCsvBlob(
  columns: string[],
  rows: unknown[][],
  columnTypes?: string[],
  { forExcel = false }: { forExcel?: boolean } = {},
): Blob {
  const csv = serializeQueryResultCsv(columns, rows, columnTypes);
  return new Blob(forExcel ? [UTF8_BOM, csv] : [csv], { type: 'text/csv' });
}
