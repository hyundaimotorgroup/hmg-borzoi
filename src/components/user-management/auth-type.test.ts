import { describe, expect, it } from "vitest";

import { isSwitchingToBcrypt, keepsAuthentication, normalizeAuthType } from "./auth-type";

describe("normalizeAuthType", () => {
  it("maps ClickHouse auth types to form values", () => {
    expect(normalizeAuthType("no_password")).toBe("no_password");
    expect(normalizeAuthType("ldap")).toBe("ldap");
    expect(normalizeAuthType("bcrypt_password")).toBe("bcrypt_password");
    expect(normalizeAuthType("sha256_password")).toBe("password");
    expect(normalizeAuthType("double_sha1_password")).toBe("password");
  });

  it("uses the first entry of an array and falls back to password", () => {
    expect(normalizeAuthType(["bcrypt_password", "ldap"])).toBe("bcrypt_password");
    expect(normalizeAuthType([])).toBe("password");
    expect(normalizeAuthType(undefined)).toBe("password");
  });
});

describe("isSwitchingToBcrypt", () => {
  it("is true when an SHA256 or passwordless user is switched to bcrypt", () => {
    expect(isSwitchingToBcrypt("sha256_password", "bcrypt_password")).toBe(true);
    expect(isSwitchingToBcrypt("no_password", "bcrypt_password")).toBe(true);
    expect(isSwitchingToBcrypt("ldap", "bcrypt_password")).toBe(true);
  });

  it("is false for an existing bcrypt user or a non-bcrypt selection", () => {
    expect(isSwitchingToBcrypt("bcrypt_password", "bcrypt_password")).toBe(false);
    expect(isSwitchingToBcrypt("sha256_password", "password")).toBe(false);
    expect(isSwitchingToBcrypt("sha256_password", "no_password")).toBe(false);
  });
});

describe("keepsAuthentication", () => {
  it("keeps authentication for an unchanged type without a new password", () => {
    expect(keepsAuthentication("bcrypt_password", "bcrypt_password", "")).toBe(true);
    expect(keepsAuthentication("sha256_password", "password", "")).toBe(true);
    expect(keepsAuthentication("no_password", "no_password", "")).toBe(true);
  });

  it("does not keep authentication when the type changed", () => {
    expect(keepsAuthentication("sha256_password", "bcrypt_password", "")).toBe(false);
    expect(keepsAuthentication("no_password", "bcrypt_password", "")).toBe(false);
  });

  it("does not keep authentication when a new password is given", () => {
    expect(keepsAuthentication("bcrypt_password", "bcrypt_password", "new-secret")).toBe(false);
  });
});
