import type { Prisma } from '@prisma/client';
import { credentialCache } from '@/lib/cache/credential-cache';
import { clickHouseClientPool } from '@/lib/cache/client-pool';
import { encryptPassword } from '@/lib/clickhouse/index';
import type { UpdateAppUserInput } from '@/lib/validation';

type ClusterAccess = NonNullable<UpdateAppUserInput['clusterAccess']>;

export class InvalidClusterAccessError extends Error {}

export async function lockUserForUpdate(tx: Prisma.TransactionClient, userId: string) {
  const [user] = await tx.$queryRaw<Array<{ role: string }>>`
    SELECT "role" FROM "User" WHERE "id" = ${userId} FOR UPDATE
  `;
  return user;
}

export async function replaceUserClusterAccess(
  tx: Prisma.TransactionClient,
  userId: string,
  role: string,
  clusterAccess: ClusterAccess,
) {
  const clusterIds = [...new Set(clusterAccess.map(({ clusterId }) => clusterId))];
  const isAdmin = role === 'admin';
  const [existingAccess, sharedClusters] = await Promise.all([
    tx.userClusterAccess.findMany({
      where: { userId },
      select: { clusterId: true, chPassword: true },
    }),
    isAdmin && clusterIds.length > 0
      ? tx.cluster.findMany({
          where: { id: { in: clusterIds } },
          select: { id: true, username: true, password: true },
        })
      : [],
  ]);
  const existingPasswords = new Map(existingAccess.map(({ clusterId, chPassword }) => [clusterId, chPassword]));
  const sharedCredentials = new Map(sharedClusters.map((cluster) => [cluster.id, cluster]));

  const grants = await Promise.all(clusterAccess.map(async ({ clusterId, chUsername, chPassword }) => {
    if (isAdmin) {
      const shared = sharedCredentials.get(clusterId);
      if (!shared) throw new InvalidClusterAccessError(`Cluster ${clusterId} not found`);
      if (!shared.username || !shared.password) {
        throw new InvalidClusterAccessError(`Cluster ${clusterId} is missing shared credentials in Cluster.`);
      }
      return { userId, clusterId, chUsername: shared.username, chPassword: shared.password };
    }

    if (!chUsername) {
      throw new InvalidClusterAccessError(`ClickHouse username is required for cluster ${clusterId}`);
    }
    const password = chPassword?.trim() ? await encryptPassword(chPassword) : existingPasswords.get(clusterId);
    if (!password) {
      throw new InvalidClusterAccessError(`ClickHouse password is required for cluster ${clusterId} when no stored password exists.`);
    }
    return { userId, clusterId, chUsername, chPassword: password };
  }));

  await tx.userClusterAccess.deleteMany({ where: { userId } });
  if (grants.length > 0) await tx.userClusterAccess.createMany({ data: grants });
  await tx.alertRule.updateMany({
    where: { createdBy: userId, ...(clusterIds.length > 0 && { clusterId: { notIn: clusterIds } }) },
    data: { enabled: false, lastAlertStatus: null },
  });

  return new Set([...existingPasswords.keys(), ...clusterIds]);
}

export function invalidateUserClusterAccess(userId: string, clusterIds: Set<string>) {
  for (const clusterId of clusterIds) {
    credentialCache.invalidate(userId, clusterId);
    clickHouseClientPool.invalidate(userId, clusterId);
  }
}
