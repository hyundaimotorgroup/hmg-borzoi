import { logger } from "@/lib/utils/logger";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { withRole, withAudit } from "@/lib/auth/middleware";
import bcrypt from "bcryptjs";
import { parseRequestJson, updateAppUserSchema } from "@/lib/validation";
import { credentialCache } from "@/lib/cache/credential-cache";
import { clickHouseClientPool } from "@/lib/cache/client-pool";
import {
  InvalidClusterAccessError, invalidateUserClusterAccess, lockUserForUpdate, replaceUserClusterAccess,
} from "@/lib/services/user-cluster-access.service";

export const PUT = withRole(
  withAudit(async (request: NextRequest, { params }) => {
    try {
      const { id } = await params;
      const parsed = await parseRequestJson(request, updateAppUserSchema);
      if (!parsed.success) {
        return parsed.response;
      }
      const { name, email, role, password, clusterAccess } = parsed.data;

      // Check if user exists
      const existingUser = await prisma.user.findUnique({
        where: { id }
      });

      if (!existingUser) {
        return NextResponse.json(
          { error: "User not found" },
          { status: 404 }
        );
      }

      // Check if email is being changed and if it is already in use
      if (email && email !== existingUser.email) {
        const emailInUse = await prisma.user.findUnique({
          where: { email }
        });

        if (emailInUse) {
          return NextResponse.json(
            { error: "Email already in use" },
            { status: 409 }
          );
        }
      }

      // Prepare update data
      const updateData: {
        name?: string;
        email?: string;
        role?: "admin" | "developer" | "viewer";
        password?: string;
      } = {};
      if (name) updateData.name = name;
      if (email) updateData.email = email;
      if (role) updateData.role = role;
      if (password) {
        updateData.password = await bcrypt.hash(password, 10);
      }

      const result = await prisma.$transaction(async (tx) => {
        const current = await lockUserForUpdate(tx, id);
        if (!current) return null;

        const updated = await tx.user.update({
          where: { id },
          data: updateData,
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        const affectedClusterIds = clusterAccess === undefined
          ? null
          : await replaceUserClusterAccess(tx, id, updated.role, clusterAccess);

        if (updateData.password || updated.role !== current.role) {
          await tx.session.updateMany({
            where: { userId: id, revokedAt: null },
            data: {
              revokedAt: new Date(),
              revokedReason: updateData.password ? 'password_changed' : 'role_changed',
            },
          });
        }
        return { user: updated, affectedClusterIds };
      });
      if (!result) return NextResponse.json({ error: "User not found" }, { status: 404 });

      if (result.affectedClusterIds) invalidateUserClusterAccess(id, result.affectedClusterIds);
      return NextResponse.json(result.user);
    } catch (error) {
      if (error instanceof InvalidClusterAccessError) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
      logger.error("Failed to update app user:", error);
      return NextResponse.json(
        { error: "Failed to update app user" },
        { status: 500 }
      );
    }
  }, 'UPDATE_APP_USER', 'user'),
  ['admin']
);

export const DELETE = withRole(
  withAudit(async (_request: NextRequest, { params }) => {
    try {
      const { id } = await params;

      // Check if user exists
      const existingUser = await prisma.user.findUnique({
        where: { id }
      });

      if (!existingUser) {
        return NextResponse.json(
          { error: "User not found" },
          { status: 404 }
        );
      }

      // Alert ownership is not a User FK. Retain the rules/logs but stop their
      // execution atomically with the cascading account/grant deletion.
      await prisma.$transaction(async (tx) => {
        await tx.alertRule.updateMany({
          where: { createdBy: id },
          data: { enabled: false, lastAlertStatus: null },
        });
        await tx.user.delete({ where: { id } });
      });
      credentialCache.invalidateUser(id);
      clickHouseClientPool.invalidateUser(id);

      return NextResponse.json({ message: "User deleted successfully" });
    } catch (error) {
      logger.error("Failed to delete app user:", error);
      return NextResponse.json(
        { error: "Failed to delete app user" },
        { status: 500 }
      );
    }
  }, 'DELETE_APP_USER', 'user'),
  ['admin']
);
