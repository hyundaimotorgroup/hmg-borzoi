/**
 * Permission check utility
 */

import { prisma } from '@/lib/prisma';
import type { AppRole, SessionUser } from '@/types/auth';

export async function hasRole(user: SessionUser, allowedRoles: AppRole[]): Promise<boolean> {
  // A request may lose a role after authentication, but cannot gain one.
  if (!allowedRoles.some((role) => user.role === role)) return false;
  const current = await prisma.user.findUnique({
    where: { id: user.id },
    select: { role: true },
  });
  return allowedRoles.some((role) => current?.role === role);
}

/**
 * Check whether a user has access permission to a specific Cluster
 * @param userId User ID
 * @param clusterId Cluster ID
 * @returns boolean
 */
export async function hasClusterPermission(
  userId: string,
  clusterId: string
): Promise<boolean> {
  const access = await prisma.userClusterAccess.findUnique({
    where: {
      userId_clusterId: { userId, clusterId },
    },
    select: { id: true },
  });

  return !!access;
}
