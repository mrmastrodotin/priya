import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** External provider requests must never be redirected to laptop/internal services. */
export function isPublicAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(value) === 4) {
    const [a, b, c] = value.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 192 && b === 0 && c === 2) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (isIP(value) === 6) {
    // Admit only global unicast 2000::/3, excluding documentation space.
    const first = parseInt(value.split(":")[0], 16);
    return first >= 0x2000 && first <= 0x3fff && !value.startsWith("2001:db8:") &&
      !value.startsWith("2001:0:") && !value.startsWith("2002:");
  }
  return false;
}

export async function validatePublicUrl(raw: string, allowedHosts: string[]): Promise<URL> {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
      (url.port && url.port !== "443" && url.port !== "80") ||
      host === "localhost" || host.endsWith(".localhost") ||
      !allowedHosts.some((allowed) => host === allowed.toLowerCase() ||
        (allowed.startsWith("*.") && host.endsWith(allowed.slice(1).toLowerCase())))) {
    throw new Error("External request target is not an allowed public provider URL");
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("External request resolved to a private, loopback or reserved address");
  }
  return url;
}
