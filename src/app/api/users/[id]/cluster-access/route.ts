import { logger } from "@/lib/utils/logger";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withRole, withAudit } from "@/lib/auth/middleware";
import { parseRequestJson, userClusterAccessSchema } from "@/lib/validation";
import { USER_CLUSTER_ACCESS_SAFE_SELECT } from "@/lib/prisma-selects";
import {
  InvalidClusterAccessError, invalidateUserClusterAccess, lockUserForUpdate, replaceUserClusterAccess,
} from "@/lib/services/user-cluster-access.service";

/**
 * GET /api/users/[id]/cluster-access
 * Cluster
 */
export const GET = withRole(async (_request: NextRequest, { params }) => {
  try {
    const { id } = await params;

    const userAccess = await prisma.userClusterAccess.findMany({
      where: { userId: id },
      select: USER_CLUSTER_ACCESS_SAFE_SELECT,
    });

    return NextResponse.json(userAccess);
  } catch (error) {
    logger.error("Failed to fetch user cluster access:", error);
    return NextResponse.json(
      { error: "Failed to fetch user cluster access" },
      { status: 500 }
    );
  }
}, ['admin']);

/**
 * PUT /api/users/[id]/cluster-access
 * Cluster
 *
 * Body:
 * {
 *   "clusterAccess": [
 *     {
 *       "clusterId": "...",
 *       "chUsername": "...",
 *       "chPassword": "..."   // Required when creating new access, omit to keep the existing password
 *     }
 *   ]
 * }
 */
export const PUT = withRole(
  withAudit(async (request: NextRequest, { params }) => {
    try {
      const { id } = await params;
      const parsed = await parseRequestJson(request, userClusterAccessSchema);
      if (!parsed.success) return parsed.response;

      const affectedClusterIds = await prisma.$transaction(async (tx) => {
        const user = await lockUserForUpdate(tx, id);
        if (!user) return null;
        return replaceUserClusterAccess(tx, id, user.role, parsed.data.clusterAccess);
      });
      if (!affectedClusterIds) return NextResponse.json({ error: "User not found" }, { status: 404 });

      invalidateUserClusterAccess(id, affectedClusterIds);
      const updatedAccess = await prisma.userClusterAccess.findMany({
        where: { userId: id },
        select: USER_CLUSTER_ACCESS_SAFE_SELECT,
      });
      return NextResponse.json(updatedAccess);
    } catch (error) {
      if (error instanceof InvalidClusterAccessError) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      logger.error("[PUT cluster-access] ERROR:", error);
      logger.error("[PUT cluster-access] Error stack:", error instanceof Error ? error.stack : 'No stack');
      return NextResponse.json(
        { error: "Failed to update user cluster access", details: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  }, 'UPDATE_USER_CLUSTER_ACCESS', 'user'),
  ['admin']
);
