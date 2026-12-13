import crypto from "node:crypto";

const MAX_HEADER_BYTES = 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function sha256(value: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(value, "utf8"))
    .digest();
}

/**
 * Parses the Authorization header from `rawHeaders` (design §4.1). Every
 * failure returns null; nothing is thrown and nothing from the header is kept.
 */
export function parseBasic(
  rawHeaders: string[],
): { user: string; pass: string } | null {
  let header: string | undefined;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === "authorization") {
      if (header !== undefined) return null;
      header = rawHeaders[i + 1] as string;
    }
  }
  if (header === undefined || header.length > MAX_HEADER_BYTES) return null;
  if (header.length < 6 || header.slice(0, 6).toLowerCase() !== "basic ") {
    return null;
  }
  const credential = header.slice(6);
  if (!BASE64.test(credential) || credential.length % 4 !== 0) return null;
  const bytes = Buffer.from(credential, "base64");
  if (bytes.toString("base64") !== credential) return null;
  for (const b of bytes) if (b >= 0x80) return null;
  const text = bytes.toString("latin1");
  const colon = text.indexOf(":");
  if (colon < 0) return null;
  return { user: text.slice(0, colon), pass: text.slice(colon + 1) };
}

/** Constant-time check on SHA-256 digests; both parts are always compared. */
export function verifyBasic(
  cred: { user: string; pass: string },
  expected: { userDigest: Buffer; passDigest: Buffer },
  compare: (a: Buffer, b: Buffer) => boolean = crypto.timingSafeEqual,
): boolean {
  const userOk = compare(sha256(cred.user), expected.userDigest);
  const passOk = compare(sha256(cred.pass), expected.passDigest);
  return (Number(userOk) & Number(passOk)) === 1;
}
