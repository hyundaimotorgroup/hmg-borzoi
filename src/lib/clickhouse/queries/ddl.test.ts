import { describe, expect, it } from 'vitest';
import { UserDDL } from './ddl';

// 7-char prefix + 53 chars = 60-char bcrypt-shaped fixture (not a real hash)
const BCRYPT_HASH = '$2b$12$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0';

describe('UserDDL bcrypt authentication', () => {
  it('creates a user with bcrypt_password', () => {
    const query = UserDDL.createUser({
      username: 'u1',
      password: 'secret',
      authType: 'bcrypt_password',
    });

    expect(query).toContain("IDENTIFIED WITH bcrypt_password BY 'secret'");
  });

  it('creates a user with bcrypt_hash', () => {
    const query = UserDDL.createUser({
      username: 'u1',
      password: BCRYPT_HASH,
      authType: 'bcrypt_hash',
    });

    expect(query).toContain(`IDENTIFIED WITH bcrypt_hash BY '${BCRYPT_HASH}'`);
  });

  it('alters a user password with bcrypt_hash', () => {
    const query = UserDDL.alterUser({
      username: 'u1',
      password: BCRYPT_HASH,
      authType: 'bcrypt_hash',
    });

    expect(query).toBe(`ALTER USER \`u1\` IDENTIFIED WITH bcrypt_hash BY '${BCRYPT_HASH}'`);
  });

  it('rejects a malformed bcrypt_hash on create and alter', () => {
    expect(() =>
      UserDDL.createUser({ username: 'u1', password: 'not-a-hash', authType: 'bcrypt_hash' })
    ).toThrow('bcrypt_hash requires a valid bcrypt hash');
    expect(() =>
      UserDDL.alterUser({ username: 'u1', password: "x\\' OR 1", authType: 'bcrypt_hash' })
    ).toThrow('bcrypt_hash requires a valid bcrypt hash');
  });
});
