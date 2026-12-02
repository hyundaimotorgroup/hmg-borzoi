import { describe, expect, it } from "vitest";

import { createCHUserSchema, updateCHUserSchema } from "./ch-user";
import { splitSqlStatements } from "./sql";

describe("ch user validation", () => {
  it("accepts form-based user creation", () => {
    const result = createCHUserSchema.safeParse({
      username: "analytics",
      password: "secret",
      authType: "sha256_password",
      roles: ["reader"],
      profiles: ["readonly"],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      username: "analytics",
      password: "secret",
      authType: "sha256_password",
      roles: ["reader"],
      profiles: ["readonly"],
    });
  });

  it("requires password for password-based user creation", () => {
    const result = createCHUserSchema.safeParse({
      username: "analytics",
      authType: "sha256_password",
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("Password is required for the selected authentication type");
  });

  it("accepts bcrypt_password and a well-formed bcrypt_hash", () => {
    const hash = "$2b$12$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0";

    expect(
      createCHUserSchema.safeParse({ username: "a", password: "secret", authType: "bcrypt_password" }).success
    ).toBe(true);
    expect(
      createCHUserSchema.safeParse({ username: "a", password: hash, authType: "bcrypt_hash" }).success
    ).toBe(true);
    expect(
      updateCHUserSchema.safeParse({ username: "a", password: hash, authType: "bcrypt_hash" }).success
    ).toBe(true);
  });

  it("rejects a malformed bcrypt_hash and requires a value for bcrypt types", () => {
    const malformed = createCHUserSchema.safeParse({
      username: "a",
      password: "plain",
      authType: "bcrypt_hash",
    });
    expect(malformed.success).toBe(false);
    expect(malformed.error?.issues[0]?.message).toBe("A valid bcrypt hash is required for bcrypt_hash");

    expect(
      updateCHUserSchema.safeParse({ username: "a", password: "plain", authType: "bcrypt_hash" }).success
    ).toBe(false);

    const missing = createCHUserSchema.safeParse({ username: "a", authType: "bcrypt_password" });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues[0]?.message).toBe("Password is required for the selected authentication type");
  });

  it("requires a password when an update sets a bcrypt authentication type", () => {
    const hash = "$2b$12$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0";

    for (const authType of ["bcrypt_password", "bcrypt_hash"] as const) {
      const result = updateCHUserSchema.safeParse({ username: "a", authType });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe("Password is required for the selected authentication type");
    }

    expect(
      updateCHUserSchema.safeParse({ username: "a", password: "secret", authType: "bcrypt_password" }).success
    ).toBe(true);
    expect(
      updateCHUserSchema.safeParse({ username: "a", password: hash, authType: "bcrypt_hash" }).success
    ).toBe(true);
  });

  it("allows role/profile-only updates without authType or password", () => {
    expect(
      updateCHUserSchema.safeParse({ username: "a", roles: ["reader"], profiles: ["readonly"] }).success
    ).toBe(true);
  });

  it("does not require a password for sha256 updates that keep the current password", () => {
    expect(
      updateCHUserSchema.safeParse({ username: "a", authType: "sha256_password", roles: ["reader"] }).success
    ).toBe(true);
  });

  it("accepts sql-based user updates without username", () => {
    const result = updateCHUserSchema.safeParse({
      sqlQuery: "ALTER USER analytics SETTINGS PROFILE readonly",
    });

    expect(result.success).toBe(true);
  });

  it("requires username for form-based user updates", () => {
    const result = updateCHUserSchema.safeParse({
      roles: ["reader"],
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe("Username is required");
  });

  it("splits SQL statements for user mutations", () => {
    expect(splitSqlStatements("CREATE USER a; GRANT reader TO a;")).toEqual([
      "CREATE USER a",
      "GRANT reader TO a",
    ]);
  });
});
