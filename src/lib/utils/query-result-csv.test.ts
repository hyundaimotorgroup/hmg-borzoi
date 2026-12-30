import { describe, expect, it } from 'vitest';
import { createQueryResultCsvBlob, serializeQueryResultCsv } from './query-result-csv';

describe('serializeQueryResultCsv', () => {
  it('serializes ordinary headers and multiple result rows in column order', () => {
    expect(serializeQueryResultCsv(['name', 'amount'], [['Kim', 100], ['Lee', 0]]))
      .toBe('"name","amount"\n"Kim","100"\n"Lee","0"');
  });

  it.each([
    ['a comma', 'customer,name', '"customer,name"'],
    ['a double quote', 'customer"name', '"customer""name"'],
    ['a line feed', 'customer\nname', '"customer\nname"'],
    ['a carriage return', 'customer\rname', '"customer\rname"'],
    ['a CRLF sequence', 'customer\r\nname', '"customer\r\nname"'],
    ['Korean text and a unit symbol', '온도, 평균(°C)', '"온도, 평균(°C)"'],
    ['combined special characters', 'customer,"name"\n(°C)', '"customer,""name""\n(°C)"'],
    ['an empty name', '', '""'],
  ])('escapes a header containing %s', (_description, header, expectedHeader) => {
    expect(serializeQueryResultCsv([header, 'amount'], [['Kim', 100]]))
      .toBe(`${expectedHeader},"amount"\n"Kim","100"`);
  });

  it('preserves Korean column names and their corresponding numeric values', () => {
    expect(serializeQueryResultCsv(['온도, 평균(°C)', '수집 건수'], [[23.5, 120]]))
      .toBe('"온도, 평균(°C)","수집 건수"\n"23.5","120"');
  });

  it('preserves escaping of commas, double quotes, and newlines in data cells', () => {
    expect(serializeQueryResultCsv(
      ['comma', 'quote', 'newline'],
      [['Kim, Lee', 'say "hello"', 'line 1\r\nline 2']],
    )).toBe('"comma","quote","newline"\n"Kim, Lee","say ""hello""","line 1\r\nline 2"');
  });

  it('preserves the existing String conversion of non-string cells', () => {
    expect(serializeQueryResultCsv(
      ['null', 'undefined', 'number', 'boolean', 'empty', 'object', 'array'],
      [[null, undefined, 0, false, '', { value: 1 }, [1, 2]]],
    )).toBe('"null","undefined","number","boolean","empty","object","array"\n"null","undefined","0","false","","[object Object]","1,2"');
  });

  it('exports formula-like text as text in headers and rows while preserving numbers', () => {
    const csv = serializeQueryResultCsv(['=total', 'amount'], [['  +label', -5], [['@label', 'text'], 0]]);
    expect(csv).toBe("\"'=total\",\"amount\"\n\"'  +label\",\"-5\"\n\"'@label,text\",\"0\"");
  });

  it('exports quoted numeric values according to column types without losing integer precision', () => {
    const csv = serializeQueryResultCsv(
      ['large', 'decimal', 'text', 'invalid numeric'],
      [['-9223372036854775808', '-12.75', '-12', '-1+2']],
      ['Int64', 'LowCardinality(Nullable(Decimal(18, 4)))', 'String', 'Int64'],
    );
    expect(csv).toBe(`"large","decimal","text","invalid numeric"\n"-9223372036854775808","-12.75","'-12","'-1+2"`);
  });

  it('exports only the header when the result has no rows', () => {
    expect(serializeQueryResultCsv(['customer,name', 'amount'], []))
      .toBe('"customer,name","amount"');
  });

  it('preserves an empty result with no columns or rows', () => {
    expect(serializeQueryResultCsv([], [])).toBe('');
  });
});

describe('createQueryResultCsvBlob', () => {
  function readBytes(blob: Blob): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
  }

  const columns = ['customer,name', '평균 온도'];
  const rows = [['베란다', '-5.2']];
  const columnTypes = ['String', 'Float64'];

  it('has no BOM by default, so other CSV readers see the first header quote', async () => {
    const blob = createQueryResultCsvBlob(columns, rows, columnTypes);
    const bytes = await readBytes(blob);

    expect(blob.type).toBe('text/csv');
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes))
      .toBe('"customer,name","평균 온도"\n"베란다","-5.2"');
  });

  it('starts with a single UTF-8 BOM for Excel and keeps the rest unchanged', async () => {
    const blob = createQueryResultCsvBlob(columns, rows, columnTypes, { forExcel: true });
    const bytes = await readBytes(blob);

    expect(blob.type).toBe('text/csv');
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.slice(3)).toEqual(await readBytes(createQueryResultCsvBlob(columns, rows, columnTypes)));
  });
});
