import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
export function tokenFile(db: string) {
  return join(dirname(db), "admin-token");
}
export function resolveToken(db: string, configured?: string) {
  if (configured) return configured;
  const file = tokenFile(db);
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, randomBytes(32).toString("base64url"), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const token = readFileSync(file, "utf8").trim();
  if (!/^[!-~]{24,1024}$/.test(token))
    throw Error("Invalid local admin token file");
  return token;
}
export function authorized(candidate: unknown, token: string) {
  if (typeof candidate !== "string" || candidate.length > 1024) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(candidate), digest(token));
}
