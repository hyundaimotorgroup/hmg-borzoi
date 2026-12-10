export function quoteIdentifier(name: string): string {
  return `\`${name.replace(/\\/g, "\\\\").replace(/`/g, '``')}\``;
}

export function escapeSqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "''");
}

export function quoteString(value: string): string {
  return `'${escapeSqlString(value)}'`;
}

// bcrypt modular-crypt hash: $2a$/$2b$/$2x$/$2y$ + 2-digit cost + 53 chars (22 salt + 31 digest)
export const BCRYPT_HASH_PATTERN = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/;
