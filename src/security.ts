import { isIP } from "node:net";

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  const [first, second, third, fourth] = parts;

  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second !== undefined && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 192 && second === 0 && third === 0 && fourth !== 9 && fourth !== 10) ||
    (first === 192 && second === 2) ||
    (first === 192 && second === 88 && third === 99) ||
    (first === 198 && second !== undefined && second >= 18 && second <= 19) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    (first !== undefined && first >= 224)
  );
}

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !isPrivateIpv4(address);
  if (version !== 6) return false;

  const normalized = address.toLowerCase().split("%")[0];
  if (!normalized) return false;
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    return isIP(mapped) === 4 && isPublicAddress(mapped);
  }

  const groups = normalized.split("::");
  const left = groups[0] ? groups[0].split(":") : [];
  const right = groups[1] ? groups[1].split(":") : [];
  const allGroups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  if (allGroups.length !== 8) return false;

  const firstGroup = Number.parseInt(allGroups[0]!, 16);
  const secondGroup = Number.parseInt(allGroups[1]!, 16);
  const isGlobalUnicast = firstGroup >= 0x2000 && firstGroup <= 0x3fff;
  const isSpecialPurpose =
    (firstGroup === 0x2001 && (secondGroup <= 0x01ff || secondGroup === 0x0db8)) ||
    firstGroup === 0x2002 ||
    (firstGroup === 0x3fff && secondGroup <= 0x0fff);

  return isGlobalUnicast && !isSpecialPurpose;
}

export function parseMediaUrl(input: string): URL | null {
  try {
    const url = new URL(input);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const blockedHosts = new Set([
      "youtube.com",
      "www.youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
    ]);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443") ||
      !url.hostname ||
      blockedHosts.has(hostname.toLowerCase()) ||
      isIP(hostname)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}
