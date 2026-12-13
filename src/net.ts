import net from "node:net";

const IPV4_OCTET = /^(0|[1-9][0-9]{0,2})$/;
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;
const FORBIDDEN = /[[\]%\s]/;

function parseIpv4Octets(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!IPV4_OCTET.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Parses an IPv6 address into eight 16-bit groups, or null. */
function parseIpv6Groups(text: string): number[] | null {
  const doubleAt = text.indexOf("::");
  if (doubleAt !== text.lastIndexOf("::")) return null;

  const parseSide = (side: string, allowDotted: boolean): number[] | null => {
    if (side === "") return [];
    const pieces = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i] as string;
      if (piece.includes(".")) {
        if (!allowDotted || i !== pieces.length - 1) return null;
        const octets = parseIpv4Octets(piece);
        if (!octets) return null;
        groups.push((octets[0] as number) * 256 + (octets[1] as number));
        groups.push((octets[2] as number) * 256 + (octets[3] as number));
      } else {
        if (!HEX_GROUP.test(piece)) return null;
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };

  if (doubleAt === -1) {
    const groups = parseSide(text, true);
    return groups && groups.length === 8 ? groups : null;
  }
  const head = parseSide(text.slice(0, doubleAt), false);
  const tail = parseSide(text.slice(doubleAt + 2), true);
  if (!head || !tail) return null;
  const zeros = 8 - head.length - tail.length;
  if (zeros < 1) return null;
  return [...head, ...new Array<number>(zeros).fill(0), ...tail];
}

/** RFC 5952 canonical form of eight groups. */
function formatIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = (g: number[]) => g.map((n) => n.toString(16)).join(":");
  if (bestLen < 2) return hex(groups);
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLen))}`;
}

/** Strictly parses an IP address. Returns the normalized form, or null. */
export function parseIp(text: string): string | null {
  if (typeof text !== "string") return null;
  if (text.length === 0 || text.length > 45) return null;
  if (FORBIDDEN.test(text)) return null;
  const family = net.isIP(text);
  if (family === 4) {
    const octets = parseIpv4Octets(text);
    return octets ? octets.join(".") : null;
  }
  if (family !== 6) return null;
  const groups = parseIpv6Groups(text);
  if (!groups) return null;
  const mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const hi = groups[6] as number;
    const lo = groups[7] as number;
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return formatIpv6(groups);
}

/** The rate-limit and log key: the IPv4 address, or the canonical /64 prefix. */
export function clientKey(ip: string): string {
  const normalized = parseIp(ip);
  if (normalized === null) throw new Error("invalid address");
  if (!normalized.includes(":")) return normalized;
  const groups = parseIpv6Groups(normalized) as number[];
  const prefix = [...groups.slice(0, 4), 0, 0, 0, 0];
  return `${formatIpv6(prefix)}/64`;
}

/** Normalizes a socket peer address; null when missing or unparseable. */
export function normalizePeer(
  remoteAddress: string | undefined,
): string | null {
  if (remoteAddress === undefined) return null;
  return parseIp(remoteAddress);
}
