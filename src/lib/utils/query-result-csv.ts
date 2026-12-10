function csvCell(value: unknown): string {
  const text = String(value);
  const formulaPrefix = /^[=+@－＋＝＠-]/u;
  const leadingControl = /^[\t\r\n]/;
  const isNumeric = typeof value === 'number' || typeof value === 'bigint';
  const safeText = !isNumeric && (leadingControl.test(text) || formulaPrefix.test(text.trimStart()))
    ? "'" + text
    : text;
  return '"' + safeText.replace(/"/g, '""') + '"';
}

export function serializeQueryResultCsv(columns: string[], rows: unknown[][]): string {
  return [
    columns.map(csvCell).join(','),
    ...rows.map((row) => row.map(csvCell).join(',')),
  ].join('\n');
}
