export type FormAuthType = "password" | "bcrypt_password" | "no_password" | "ldap" | (string & {});

// Maps the authentication type reported by ClickHouse to the form's select value.
export function normalizeAuthType(rawAuthType: unknown): FormAuthType {
  const raw = Array.isArray(rawAuthType)
    ? rawAuthType[0] || "password"
    : (typeof rawAuthType === "string" ? rawAuthType : "password");

  if (raw === "no_password") return "no_password";
  if (raw === "ldap") return "ldap";
  if (raw === "bcrypt_password") return "bcrypt_password";
  return "password";
}

// Switching an existing user to bcrypt needs a new password; otherwise the
// ALTER USER would silently leave the previous authentication in place.
export function isSwitchingToBcrypt(currentAuthType: unknown, formAuthType: FormAuthType): boolean {
  return formAuthType === "bcrypt_password" && normalizeAuthType(currentAuthType) !== "bcrypt_password";
}

// When editing, authType is left out of the request if the authentication is
// unchanged and no new password is given, so editing roles/profiles never
// touches credentials.
export function keepsAuthentication(
  currentAuthType: unknown,
  formAuthType: FormAuthType,
  password: string
): boolean {
  return !password && formAuthType === normalizeAuthType(currentAuthType);
}
