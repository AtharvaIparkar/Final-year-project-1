import argon2 from "argon2";

// Valid precomputed Argon2id hash (sentinel only, never matches user credentials).
export const DUMMY_ARGON2ID_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$s8HAl1kBsOUXrH0jQOEBXg$hLk0ppVtEVMpVtK9c2jF7sr36g0tBnYNyI5rqwS1NyQ";

export async function hashPassword(plainPassword: string): Promise<string> {
  return argon2.hash(plainPassword, {
    type: argon2.argon2id,
  });
}

export async function verifyPassword(
  storedHash: string,
  candidatePassword: string,
): Promise<boolean> {
  try {
    return await argon2.verify(storedHash, candidatePassword);
  } catch {
    return false;
  }
}

export async function verifyPasswordWithDummy(
  storedHash: string | null | undefined,
  candidatePassword: string,
): Promise<boolean> {
  if (!storedHash) {
    await verifyPassword(DUMMY_ARGON2ID_HASH, candidatePassword);
    return false;
  }
  return verifyPassword(storedHash, candidatePassword);
}
