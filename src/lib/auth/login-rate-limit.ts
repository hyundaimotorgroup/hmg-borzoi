import { createHash } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/utils/logger';

const WINDOW_SECONDS = 5 * 60;
const ACCOUNT_LIMIT = 10;
const IP_LIMIT = 120;
const UNATTRIBUTED_LIMIT = 600;
const CLEANUP_INTERVAL_MS = 60_000;
let nextCleanup = 0;

async function removeExpiredBuckets() {
  const now = Date.now();
  if (now < nextCleanup) return;
  nextCleanup = now + CLEANUP_INTERVAL_MS;

  try {
    await prisma.$executeRaw`
      DELETE FROM "LoginRateLimit"
      WHERE "key" IN (
        SELECT "key" FROM "LoginRateLimit"
        WHERE "expiresAt" <= CURRENT_TIMESTAMP
        ORDER BY "expiresAt"
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
      )
    `;
  } catch (error) {
    logger.warn('Failed to remove expired login counters:', error);
  }
}

async function reserveAttempt(bucket: string, limit: number): Promise<number | null> {
  const key = createHash('sha256').update(bucket).digest('hex');
  const [result] = await prisma.$queryRaw<Array<{ attempts: number; retryAfter: number }>>`
    INSERT INTO "LoginRateLimit" ("key", "attempts", "expiresAt")
    VALUES (${key}, 1, CURRENT_TIMESTAMP + make_interval(secs => ${WINDOW_SECONDS}::double precision))
    ON CONFLICT ("key") DO UPDATE
    SET "attempts" = CASE
          WHEN "LoginRateLimit"."expiresAt" <= CURRENT_TIMESTAMP THEN 1
          ELSE LEAST("LoginRateLimit"."attempts" + 1, ${limit + 1}::integer)
        END,
        "expiresAt" = CASE
          WHEN "LoginRateLimit"."expiresAt" <= CURRENT_TIMESTAMP THEN EXCLUDED."expiresAt"
          ELSE "LoginRateLimit"."expiresAt"
        END
    RETURNING "attempts",
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM ("expiresAt" - CURRENT_TIMESTAMP))))::integer AS "retryAfter"
  `;
  return result.attempts > limit ? result.retryAfter : null;
}

export async function reservePasswordLogin(email: string, ip: string | null): Promise<number | null> {
  await removeExpiredBuckets();
  const source = ip ? await reserveAttempt('ip:' + ip, IP_LIMIT) : await reserveAttempt('unattributed', UNATTRIBUTED_LIMIT);
  if (source !== null) return source;

  return reserveAttempt('account:' + email.trim().toLowerCase(), ACCOUNT_LIMIT);
}
