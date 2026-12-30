// Only numbers with more than 15 digits can lose digits in a JavaScript number.
const LONG_NUMBER = /[\d.]{16}/;

/** Parses a JSON row from ClickHouse, keeping numbers that JavaScript would round as text. */
export function parseJsonRow(text: string): unknown {
  if (!LONG_NUMBER.test(text)) return JSON.parse(text);

  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    const source = context?.source;
    if (typeof value !== 'number' || !source || !LONG_NUMBER.test(source)) return value;
    // Exponents are only used for Float values, which JavaScript reads exactly.
    return /e/i.test(source) || String(value) === source ? value : source;
  });
}
