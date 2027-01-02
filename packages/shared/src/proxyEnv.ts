const LOOPBACK_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1", "[::1]"] as const;
const DEFAULT_LOOPBACK_NO_PROXY = LOOPBACK_NO_PROXY_ENTRIES.join(",");

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

export const INSTANCE_PROXY_ENV_NAMES: ReadonlySet<string> = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

const HAS_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const HTTP_SCHEME_PATTERN = /^https?:\/\//iu;
const INSTANCE_PROXY_SCHEME_PATTERN = /^(?:https?|socks5?):\/\//iu;
const HOST_PORT_PATTERN = /^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):\d{1,5}$/iu;

export const isHttpOrHttpsProxyUrl = (value: string | undefined): value is string =>
  value !== undefined && HTTP_SCHEME_PATTERN.test(value);

export function normalizeProxyUrl(
  rawValue: string | undefined,
  defaultScheme: "http" | "socks4" | "socks5" = "http",
): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  const candidate = HAS_SCHEME_PATTERN.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  return URL.canParse(candidate) ? candidate : undefined;
}

/** Accepts http(s)/socks(5) URLs and scheme-less `host:port` values for provider overrides. */
export function normalizeInstanceProxyUrl(rawValue: string | undefined): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  if (HAS_SCHEME_PATTERN.test(trimmed)) {
    return INSTANCE_PROXY_SCHEME_PATTERN.test(trimmed) && URL.canParse(trimmed)
      ? trimmed
      : undefined;
  }
  if (!HOST_PORT_PATTERN.test(trimmed)) return undefined;
  const candidate = `http://${trimmed}`;
  return URL.canParse(candidate) ? candidate : undefined;
}

/** Ensures local loopback hosts stay direct while preserving any caller-supplied `NO_PROXY` entries. */
export function ensureLoopbackNoProxy(existingNoProxy?: string): string {
  const trimmed = existingNoProxy?.trim();
  if (!trimmed) return DEFAULT_LOOPBACK_NO_PROXY;
  const seen = new Set<string>(LOOPBACK_NO_PROXY_ENTRIES);
  const result: Array<string> = [...LOOPBACK_NO_PROXY_ENTRIES];
  for (const raw of trimmed.split(/[,\s]+/u)) {
    if (raw.length === 0) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(raw);
  }
  return result.join(",");
}

/** Zero-allocation IPv4 parser for `input.slice(start, end)` rejecting leading zeros and out-of-range octets. */
export function parseIpv4IntRange(input: string, start: number, end: number): number | undefined {
  if (end - start < 7 || end - start > 15) return undefined;
  let value = 0;
  let octet = 0;
  let digits = 0;
  let dots = 0;
  for (let i = start; i < end; i++) {
    const code = input.charCodeAt(i);
    if (code === 46 /* . */) {
      if (digits === 0 || dots === 3) return undefined;
      value = value * 256 + octet;
      octet = 0;
      digits = 0;
      dots += 1;
      continue;
    }
    if (code < 48 || code > 57) return undefined;
    if (digits === 1 && octet === 0) return undefined;
    octet = octet * 10 + (code - 48);
    if (octet > 255) return undefined;
    digits += 1;
  }
  return dots === 3 && digits > 0 ? value * 256 + octet : undefined;
}

function parseIpv4Int(ip: string): number | undefined {
  return parseIpv4IntRange(ip, 0, ip.length);
}

export interface Ipv4CidrRange {
  readonly base: number;
  readonly end: number;
}

function formatIpv4Int(value: number): string {
  return [
    Math.floor(value / 16_777_216) & 255,
    Math.floor(value / 65_536) & 255,
    Math.floor(value / 256) & 255,
    value & 255,
  ].join(".");
}

interface Ipv4CidrEntry {
  readonly base: number;
  readonly prefix: number;
  readonly order: number;
}

function parseIpv4Cidr(token: string, order: number): Ipv4CidrEntry | undefined {
  const match = /^([^/]+)\/(0|[1-9]\d?)$/u.exec(token);
  if (!match) return undefined;
  const prefix = Number(match[2]);
  if (prefix > 32) return undefined;
  const addr = parseIpv4Int(match[1]!);
  if (addr === undefined) return undefined;
  const size = 2 ** (32 - prefix);
  return { base: addr - (addr % size), prefix, order };
}

/** Parses and coalesces IPv4 CIDR tokens from a `NO_PROXY` list into compact `[base, end)` ranges. */
export function parseCoalescedIpv4Cidrs(noProxy: string): ReadonlyArray<Ipv4CidrRange> {
  if (!noProxy.includes("/")) return [];
  const entries: Array<Ipv4CidrEntry> = [];
  let order = 0;
  for (const token of noProxy.split(/[,\s]+/u)) {
    const parsed = parseIpv4Cidr(token, order);
    if (parsed !== undefined) {
      entries.push(parsed);
      order += 1;
    }
  }
  if (entries.length === 0) return [];
  return coalesceIpv4Cidrs(entries).map(({ base, prefix }) => ({
    base,
    end: base + 2 ** (32 - prefix),
  }));
}

// Coalesces covered or buddy-aligned IPv4 subnets (e.g. 100.64..100.127/16 -> 100.64.0.0/10).
function coalesceIpv4Cidrs(entries: ReadonlyArray<Ipv4CidrEntry>): ReadonlyArray<Ipv4CidrEntry> {
  if (entries.length <= 1) return entries;
  const sorted = [...entries].sort((a, b) => a.base - b.base || a.prefix - b.prefix);
  const stack: Array<Ipv4CidrEntry> = [];
  for (const entry of sorted) {
    const prev = stack.at(-1);
    if (prev !== undefined) {
      const prevEnd = prev.base + 2 ** (32 - prev.prefix);
      const entryEnd = entry.base + 2 ** (32 - entry.prefix);
      if (entryEnd <= prevEnd) {
        if (entry.order < prev.order) {
          stack[stack.length - 1] = { ...prev, order: entry.order };
        }
        continue;
      }
    }
    let current = entry;
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      if (top.prefix !== current.prefix || top.prefix === 0) break;
      const size = 2 ** (32 - top.prefix);
      if (top.base % (size * 2) !== 0 || top.base + size !== current.base) break;
      stack.pop();
      current = {
        base: top.base,
        prefix: top.prefix - 1,
        order: Math.min(top.order, current.order),
      };
    }
    stack.push(current);
  }
  return stack;
}

// Only whole octets / hextets followed by a trailing wildcard describe an exact subnet.
function windowsIpSubnet(token: string): string | undefined {
  if (/^(?:\d{1,3}\.){1,3}\*$/u.test(token)) {
    const parts = token.slice(0, -2).split(".");
    const address = [...parts, ...Array<string>(4 - parts.length).fill("0")].join(".");
    if (parseIpv4Int(address) !== undefined) return `${address}/${parts.length * 8}`;
  }
  const prefix = /^\[((?:[\da-f]{1,4}:){1,7})\*\]$/iu.exec(token)?.[1];
  if (prefix) return `${prefix}:/${(prefix.split(":").length - 1) * 16}`;
  return undefined;
}

/** Preserve WinInet domain exclusions and coalesce IP wildcards into compact CIDRs. */
export function normalizeWindowsNoProxy(proxyOverride?: string, existingNoProxy?: string): string {
  const seen = new Set<string>();
  const nonCidrs: Array<{ readonly token: string; readonly order: number }> = [];
  const ipv4Cidrs: Array<Ipv4CidrEntry> = [];
  let nextOrder = 0;

  const pushEntry = (entry: string) => {
    const cidr = parseIpv4Cidr(entry, nextOrder);
    if (cidr !== undefined) {
      ipv4Cidrs.push(cidr);
      nextOrder += 1;
      return;
    }
    const key = entry.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    nonCidrs.push({ token: entry, order: nextOrder++ });
  };

  for (const entry of ensureLoopbackNoProxy(existingNoProxy).split(",")) {
    pushEntry(entry);
  }

  if (proxyOverride) {
    for (const raw of proxyOverride.split(/[;,\s]+/u)) {
      const token = raw.trim();
      if (token.length === 0 || token.toLowerCase() === "<local>") continue;
      if (token === "*") {
        pushEntry("*");
        continue;
      }
      // WinInet uses `*.cn`, `*.example.com`, and `*example.com`; leading-dot `.example.com` is universal.
      const domainWildcard =
        /^\*(?:\.([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*(?::\d+)?)|([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?))$/u.exec(
          token,
        );
      const matchedDomain = domainWildcard?.[1] ?? domainWildcard?.[2];
      if (matchedDomain) {
        pushEntry(`.${matchedDomain}`);
        continue;
      }
      if (token.includes("*") || token.includes("?")) {
        const subnet = windowsIpSubnet(token);
        if (subnet) pushEntry(subnet);
        continue;
      }
      pushEntry(token);
    }
  }

  const merged = [
    ...nonCidrs,
    ...coalesceIpv4Cidrs(ipv4Cidrs).map((entry) => ({
      token: `${formatIpv4Int(entry.base)}/${entry.prefix}`,
      order: entry.order,
    })),
  ].sort((a, b) => a.order - b.order);

  return merged.map((entry) => entry.token).join(",");
}
