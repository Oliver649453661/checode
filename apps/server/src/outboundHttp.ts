import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import {
  ensureLoopbackNoProxy,
  isHttpOrHttpsProxyUrl,
  normalizeProxyUrl,
  normalizeWindowsNoProxy,
  parseCoalescedIpv4Cidrs,
  parseIpv4IntRange,
  PROXY_ENV_KEYS,
  type Ipv4CidrRange,
} from "@cheche/shared/proxyEnv";
import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";
import type * as Undici from "undici";

export { ensureLoopbackNoProxy, normalizeWindowsNoProxy };

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireFromServer = NodeModule.createRequire(import.meta.url);

export interface WindowsInternetProxySettings {
  readonly proxyEnable: boolean;
  readonly proxyServer?: string | undefined;
  readonly proxyOverride?: string | undefined;
}

export interface ResolvedProxyEnvironment {
  readonly httpProxy?: string | undefined;
  readonly httpsProxy?: string | undefined;
  readonly allProxy?: string | undefined;
  readonly noProxy?: string | undefined;
}

// (HKEY)(LONG)0x80000001, sign-extended to 64 bits.
const HKEY_CURRENT_USER = -0x7fffffffn;
const INTERNET_SETTINGS_SUBKEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const KEY_READ = 0x20_019;
const REG_SZ = 1;
const REG_BINARY = 3;
const REG_DWORD = 4;
const ERROR_MORE_DATA = 234;
const PROXY_ADVAPI32_LIBRARY = "che-proxy-advapi32";

let proxyAdvapi32Opened = false;

const loadUndici = (): typeof Undici => requireFromServer("undici") as typeof Undici;

const http1AgentOptions = (undici: typeof Undici): Undici.EnvHttpProxyAgent.Options => ({
  allowH2: false,
  // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
  clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
});

/**
 * Parses WinInet's `ProxyServer` registry value (`host:port`, `scheme://host:port`, or
 * `http=host:port;https=host:port;socks=host:port`) into standard proxy URLs.
 */
export function parseWindowsProxyServer(
  proxyServer: string,
): Omit<ResolvedProxyEnvironment, "noProxy"> {
  const trimmed = proxyServer.trim();
  if (trimmed.length === 0) return {};

  const segments = trimmed
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return {};

  const hasSchemeAssignments = segments.some((segment) => {
    const eqIndex = segment.indexOf("=");
    const schemeSepIndex = segment.indexOf("://");
    return eqIndex > 0 && (schemeSepIndex === -1 || eqIndex < schemeSepIndex);
  });

  if (!hasSchemeAssignments) {
    const single = segments[0]!;
    if (/^socks[45a-z]*:\/\//iu.test(single)) {
      const allProxy = normalizeProxyUrl(single, "socks5");
      return allProxy ? { allProxy } : {};
    }
    const proxyUrl = normalizeProxyUrl(single, "http");
    if (!isHttpOrHttpsProxyUrl(proxyUrl)) return {};
    return {
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
      allProxy: proxyUrl,
    };
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  for (const segment of segments) {
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim().toLowerCase();
    const rawTarget = segment.slice(eqIndex + 1).trim();
    if (rawTarget.length === 0) continue;

    if (key === "http") {
      const url = normalizeProxyUrl(rawTarget, "http");
      if (isHttpOrHttpsProxyUrl(url)) httpProxy = url;
    } else if (key === "https") {
      // WinInet `https=127.0.0.1:7897` speaks HTTP CONNECT over plaintext TCP unless `https://` is explicit.
      const url = normalizeProxyUrl(rawTarget, "http");
      if (isHttpOrHttpsProxyUrl(url)) httpsProxy = url;
    } else if (key === "socks" || key === "socks5" || key === "socks4") {
      socksProxy = normalizeProxyUrl(rawTarget, key === "socks4" ? "socks4" : "socks5");
    }
  }

  const allProxy = socksProxy ?? httpsProxy ?? httpProxy;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
  };
}

function resolveWindowsSystemProxyEnv(
  settings: WindowsInternetProxySettings | undefined,
  existingNoProxy?: string,
): ResolvedProxyEnvironment | undefined {
  if (!settings?.proxyEnable || !settings.proxyServer) return undefined;
  const parsed = parseWindowsProxyServer(settings.proxyServer);
  if (!parsed.httpProxy && !parsed.httpsProxy && !parsed.allProxy) return undefined;
  return {
    ...parsed,
    noProxy: normalizeWindowsNoProxy(settings.proxyOverride, existingNoProxy),
  };
}

function readWindowsInternetProxySettingsFromRegistry(
  arch: string,
): WindowsInternetProxySettings | undefined {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  try {
    const ffi = resolveNativeModule<typeof import("ffi-rs")>("ffi-rs", {
      moduleUrl: import.meta.url,
    });
    if (ffi === null) return undefined;
    const { DataType, load, open } = ffi;
    if (!proxyAdvapi32Opened) {
      open({ library: PROXY_ADVAPI32_LIBRARY, path: "advapi32.dll" });
      proxyAdvapi32Opened = true;
    }
    const call = (
      funcName: string,
      paramsType: Array<(typeof DataType)[keyof typeof DataType]>,
      paramsValue: Array<unknown>,
    ): number =>
      load({
        library: PROXY_ADVAPI32_LIBRARY,
        funcName,
        retType: DataType.I32,
        paramsType,
        paramsValue,
      } as Parameters<typeof load>[0]) as number;

    const handle = Buffer.alloc(8);
    const opened = call(
      "RegOpenKeyExW",
      [DataType.BigInt, DataType.WString, DataType.U32, DataType.U32, DataType.U8Array],
      [HKEY_CURRENT_USER, INTERNET_SETTINGS_SUBKEY, 0, KEY_READ, handle],
    );
    if (opened !== 0) return undefined;

    const key = handle.readBigInt64LE();
    try {
      const type = Buffer.alloc(4);
      const bytes = Buffer.alloc(4);
      const queryValue = (valueName: string, initialBytes: number) => {
        let data = Buffer.alloc(initialBytes);
        const attempt = () => {
          bytes.writeUInt32LE(data.length);
          return call(
            "RegQueryValueExW",
            [
              DataType.BigInt,
              DataType.WString,
              DataType.BigInt,
              DataType.U8Array,
              DataType.U8Array,
              DataType.U8Array,
            ],
            [key, valueName, 0n, type, data, bytes],
          );
        };
        let code = attempt();
        if (code === ERROR_MORE_DATA) {
          data = Buffer.alloc(bytes.readUInt32LE());
          code = attempt();
        }
        if (code !== 0) return undefined;
        return {
          valueType: type.readUInt32LE(),
          stored: data.subarray(0, bytes.readUInt32LE()),
        };
      };

      const enableEntry = queryValue("ProxyEnable", 16);
      const proxyEnable =
        enableEntry !== undefined &&
        (enableEntry.valueType === REG_DWORD || enableEntry.valueType === REG_BINARY) &&
        enableEntry.stored.length >= 4 &&
        enableEntry.stored.readUInt32LE() !== 0;
      if (!proxyEnable) {
        return { proxyEnable: false };
      }

      const serverEntry = queryValue("ProxyServer", 512);
      const proxyServer =
        serverEntry?.valueType === REG_SZ
          ? serverEntry.stored.toString("utf16le").replace(/\0+$/u, "")
          : undefined;

      const overrideEntry = queryValue("ProxyOverride", 2_048);
      const proxyOverride =
        overrideEntry?.valueType === REG_SZ
          ? overrideEntry.stored.toString("utf16le").replace(/\0+$/u, "")
          : undefined;

      return { proxyEnable, proxyServer, proxyOverride };
    } finally {
      call("RegCloseKey", [DataType.BigInt], [key]);
    }
  } catch {
    return undefined;
  }
}

// Explicit proxy keys (including empty `""`) or `NODE_USE_ENV_PROXY=0` disable registry hydration.
const hasExplicitProxyEnv = (env: NodeJS.ProcessEnv): boolean =>
  env.NODE_USE_ENV_PROXY === "0" || PROXY_ENV_KEYS.some((key) => env[key] !== undefined);

const hasConfiguredHttpProxyEnv = (env: NodeJS.ProcessEnv): boolean =>
  isHttpOrHttpsProxyUrl(env.http_proxy?.trim() || env.HTTP_PROXY?.trim()) ||
  isHttpOrHttpsProxyUrl(env.https_proxy?.trim() || env.HTTPS_PROXY?.trim());

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

export function createHttp1DirectDispatcher(): Undici.Dispatcher {
  const undici = loadUndici();
  return new undici.Agent({ allowH2: false });
}

interface ProxyExclusionRanges {
  readonly ipv4: ReadonlyArray<Ipv4CidrRange>;
  readonly ipv6: NodeNet.BlockList | undefined;
}

// Undici matches host names and ports but ignores CIDRs. Test only literal IPs to avoid
// resolving a hostname locally, which would leak DNS or change how the proxy routes it.
function proxyExclusions(noProxy: string): ProxyExclusionRanges | undefined {
  if (!noProxy.includes("/")) return undefined;
  const ipv4 = parseCoalescedIpv4Cidrs(noProxy);
  let ipv6: NodeNet.BlockList | undefined;
  if (noProxy.includes(":")) {
    for (const token of noProxy.split(/[,\s]+/u)) {
      const slash = token.indexOf("/");
      if (slash === -1 || !token.includes(":")) continue;
      const ip = token.slice(0, slash);
      const prefixStr = token.slice(slash + 1);
      if (!/^(?:0|[1-9]\d{0,2})$/u.test(prefixStr)) continue;
      const prefix = Number(prefixStr);
      if (ip.includes("%") || prefix > 128 || !NodeNet.isIPv6(ip)) continue;
      ipv6 ??= new NodeNet.BlockList();
      ipv6.addSubnet(ip, prefix, "ipv6");
    }
  }
  return ipv4.length > 0 || ipv6 !== undefined ? { ipv4, ipv6 } : undefined;
}

function matchesIpv4Range(addr: number | undefined, ranges: ReadonlyArray<Ipv4CidrRange>): boolean {
  if (addr === undefined) return false;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!;
    if (addr >= range.base && addr < range.end) return true;
  }
  return false;
}

function matchesProxyExclusion(origin: string | URL, ranges: ProxyExclusionRanges): boolean {
  if (origin instanceof URL) {
    const raw = origin.hostname;
    if (raw.charCodeAt(0) === 91 /* [ */ && raw.charCodeAt(raw.length - 1) === 93 /* ] */) {
      if (ranges.ipv6 === undefined) return false;
      const host = raw.slice(1, -1);
      return NodeNet.isIPv6(host) && ranges.ipv6.check(host, "ipv6");
    }
    if (ranges.ipv4.length === 0) return false;
    const first = raw.charCodeAt(0);
    if (first < 48 || first > 57) return false;
    return matchesIpv4Range(parseIpv4IntRange(raw, 0, raw.length), ranges.ipv4);
  }
  const schemeEnd = origin.indexOf("://");
  if (schemeEnd === -1) return false;
  let start = schemeEnd + 3;
  let end = origin.indexOf("/", start);
  if (end === -1) end = origin.length;
  const at = origin.lastIndexOf("@", end - 1);
  if (at >= start) start = at + 1;
  if (start >= end) return false;
  const first = origin.charCodeAt(start);
  if (first === 91 /* [ */) {
    if (ranges.ipv6 === undefined) return false;
    const close = origin.indexOf("]", start + 1);
    if (close === -1 || close >= end) return false;
    const host = origin.slice(start + 1, close);
    return NodeNet.isIPv6(host) && ranges.ipv6.check(host, "ipv6");
  }
  // Non-IPv4 hostnames can never match an IPv4 CIDR; exit before scanning further.
  if (ranges.ipv4.length === 0 || first < 48 || first > 57) return false;
  const colon = origin.indexOf(":", start);
  const hostEnd = colon !== -1 && colon < end ? colon : end;
  return matchesIpv4Range(parseIpv4IntRange(origin, start, hostEnd), ranges.ipv4);
}

const subnetDispatchers = new WeakSet<Undici.Dispatcher>();

export function createHttp1EnvProxyDispatcher(options?: {
  readonly httpProxy?: string | undefined;
  readonly httpsProxy?: string | undefined;
  readonly noProxy?: string | undefined;
}): Undici.Dispatcher {
  const undici = loadUndici();
  const agentOptions = {
    ...(options?.httpProxy !== undefined ? { httpProxy: options.httpProxy } : {}),
    ...(options?.httpsProxy !== undefined ? { httpsProxy: options.httpsProxy } : {}),
    ...(options?.noProxy !== undefined ? { noProxy: options.noProxy } : {}),
    ...http1AgentOptions(undici),
  };
  const explicitNoProxy = options?.noProxy;
  const readNoProxy = () => explicitNoProxy ?? process.env.no_proxy ?? process.env.NO_PROXY ?? "";
  let noProxy = readNoProxy();
  let ranges = proxyExclusions(noProxy);
  if (!ranges && explicitNoProxy !== undefined) return new undici.EnvHttpProxyAgent(agentOptions);

  class SubnetProxyAgent extends undici.EnvHttpProxyAgent {
    private readonly direct = createHttp1DirectDispatcher();

    override dispatch(
      opts: Undici.Dispatcher.DispatchOptions,
      handler: Undici.Dispatcher.DispatchHandler,
    ) {
      // As with EnvHttpProxyAgent, a provider's explicit value wins over ambient changes.
      if (explicitNoProxy === undefined) {
        const current = readNoProxy();
        if (current !== noProxy) {
          noProxy = current;
          ranges = proxyExclusions(current);
        }
      }
      if (opts.origin && ranges && matchesProxyExclusion(opts.origin, ranges)) {
        return this.direct.dispatch(opts, handler);
      }
      return super.dispatch(opts, handler);
    }

    override async close(callback?: () => void) {
      // Undici's promise forms call this.close/destroy again with a callback.
      await this.direct.close();
      await new Promise<void>((resolve) => super.close(resolve));
      callback?.();
    }

    override async destroy(error?: Error | null | (() => void), callback?: () => void) {
      const reason = typeof error === "function" ? null : (error ?? null);
      await Promise.all([
        this.direct.destroy(reason),
        new Promise<void>((resolve) => super.destroy(reason, resolve)),
      ]);
      (typeof error === "function" ? error : callback)?.();
    }
  }
  const dispatcher = new SubnetProxyAgent(agentOptions);
  subnetDispatchers.add(dispatcher);
  return dispatcher;
}

/**
 * Executes a Fetch API request on npm undici's own `fetch` so an undici 8 dispatcher works even
 * when the host runtime (such as Electron / Node 24) bundles undici 7 on `globalThis.fetch`.
 */
export function makeDispatcherFetch(dispatcher: Undici.Dispatcher): typeof globalThis.fetch {
  const undici = loadUndici();
  return ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    undici.fetch(input as Parameters<typeof undici.fetch>[0], {
      ...(init as Parameters<typeof undici.fetch>[1]),
      dispatcher,
    }) as unknown as Promise<Response>) as typeof globalThis.fetch;
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  const current = undici.getGlobalDispatcher();
  if (subnetDispatchers.has(current)) return;
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  const usesEnvProxy = current.constructor.name === "EnvHttpProxyAgent";
  undici.setGlobalDispatcher(
    usesEnvProxy ? createHttp1EnvProxyDispatcher() : createHttp1DirectDispatcher(),
  );
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
}

interface ManagedWindowsProxyState {
  readonly originalNoProxy: string | undefined;
  readonly originalNodeUseEnvProxy: string | undefined;
  last: ResolvedProxyEnvironment | undefined;
}

const managedWindowsProxyState = new WeakMap<NodeJS.ProcessEnv, ManagedWindowsProxyState>();

function sameResolvedProxy(
  left: ResolvedProxyEnvironment | undefined,
  right: ResolvedProxyEnvironment | undefined,
): boolean {
  return (
    left?.httpProxy === right?.httpProxy &&
    left?.httpsProxy === right?.httpsProxy &&
    left?.allProxy === right?.allProxy &&
    left?.noProxy === right?.noProxy
  );
}

function assignNoProxy(env: NodeJS.ProcessEnv, value: string | undefined): void {
  // Remove lowercase `no_proxy` BEFORE assigning `NO_PROXY` because Windows `process.env` is case-insensitive.
  if (env.no_proxy !== undefined) delete env.no_proxy;
  if (value === undefined) delete env.NO_PROXY;
  else env.NO_PROXY = value;
}

function applyResolvedWindowsProxy(
  env: NodeJS.ProcessEnv,
  resolved: ResolvedProxyEnvironment | undefined,
  originalNoProxy: string | undefined,
  originalNodeUseEnvProxy: string | undefined,
): void {
  for (const key of PROXY_ENV_KEYS) {
    if (env[key] !== undefined) delete env[key];
  }
  if (resolved) {
    if (resolved.httpProxy) env.HTTP_PROXY = resolved.httpProxy;
    if (resolved.httpsProxy) env.HTTPS_PROXY = resolved.httpsProxy;
    if (resolved.allProxy) env.ALL_PROXY = resolved.allProxy;
    assignNoProxy(env, resolved.noProxy);
  } else {
    assignNoProxy(env, originalNoProxy);
    if (originalNodeUseEnvProxy === undefined) delete env.NODE_USE_ENV_PROXY;
    else env.NODE_USE_ENV_PROXY = originalNodeUseEnvProxy;
  }
}

function applyActiveFetchProxyDispatcher(env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_USE_ENV_PROXY !== "0" && hasConfiguredHttpProxyEnv(env)) {
    const combinedNoProxy = [env.no_proxy, env.NO_PROXY]
      .filter((value): value is string => Boolean(value?.trim()))
      .join(",");
    const noProxy = ensureLoopbackNoProxy(combinedNoProxy || undefined);
    assignNoProxy(env, noProxy);
    if (!env.NODE_USE_ENV_PROXY?.trim()) {
      env.NODE_USE_ENV_PROXY = "1";
    }
    const httpProxy = env.http_proxy?.trim() || env.HTTP_PROXY?.trim() || "";
    const httpsProxy = env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || "";
    loadUndici().setGlobalDispatcher(
      createHttp1EnvProxyDispatcher({ httpProxy, httpsProxy, noProxy }),
    );
    return true;
  }
  return false;
}

/**
 * Hydrates proxy environment variables from Windows Internet Settings when unset, ensures child
 * Node/CLI processes inherit `NODE_USE_ENV_PROXY=1` and loopback `NO_PROXY`, and installs an
 * HTTP/1.1 `EnvHttpProxyAgent` on `globalThis.fetch` whenever HTTP(S) proxy variables are active.
 */
export function configureOutboundHttpProxy(options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly readWindowsSettings?: (() => WindowsInternetProxySettings | undefined) | undefined;
}): void {
  // oxlint-disable-next-line checode/no-global-process-runtime -- Runs during early CLI/worker bootstrap before the Effect graph loads.
  const platform = options?.platform ?? process.platform;
  // oxlint-disable-next-line checode/no-global-process-runtime -- Runs during early CLI/worker bootstrap before the Effect graph loads.
  const arch = options?.arch ?? process.arch;
  const env = options?.env ?? process.env;

  if (!hasExplicitProxyEnv(env) && platform === "win32") {
    const readSettings =
      options?.readWindowsSettings ?? (() => readWindowsInternetProxySettingsFromRegistry(arch));
    const existingNoProxy =
      [env.no_proxy, env.NO_PROXY]
        .filter((value): value is string => Boolean(value?.trim()))
        .join(",") || undefined;
    const originalNodeUseEnvProxy = env.NODE_USE_ENV_PROXY;
    const resolved = resolveWindowsSystemProxyEnv(readSettings(), existingNoProxy);
    managedWindowsProxyState.set(env, {
      originalNoProxy: existingNoProxy,
      originalNodeUseEnvProxy,
      last: resolved,
    });
    if (resolved) {
      applyResolvedWindowsProxy(env, resolved, existingNoProxy, originalNodeUseEnvProxy);
    }
  } else {
    managedWindowsProxyState.delete(env);
  }

  if (applyActiveFetchProxyDispatcher(env)) return;
  keepOutboundFetchOnHttp1();
}

/**
 * Re-reads Windows Internet Settings for an env managed by `configureOutboundHttpProxy`, updating
 * proxy variables and the global undici dispatcher if the system proxy toggled or changed port.
 */
export function refreshWindowsSystemProxy(options?: {
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly readWindowsSettings?: (() => WindowsInternetProxySettings | undefined) | undefined;
}): boolean {
  // oxlint-disable-next-line checode/no-global-process-runtime -- Called on host environment refresh alongside PATH sync.
  const platform = options?.platform ?? process.platform;
  // oxlint-disable-next-line checode/no-global-process-runtime -- Called on host environment refresh alongside PATH sync.
  const arch = options?.arch ?? process.arch;
  const env = options?.env ?? process.env;
  if (platform !== "win32") return false;
  const state = managedWindowsProxyState.get(env);
  if (state === undefined) return false;
  const readSettings =
    options?.readWindowsSettings ?? (() => readWindowsInternetProxySettingsFromRegistry(arch));
  const next = resolveWindowsSystemProxyEnv(readSettings(), state.originalNoProxy);
  if (sameResolvedProxy(state.last, next)) return false;
  state.last = next;
  applyResolvedWindowsProxy(env, next, state.originalNoProxy, state.originalNodeUseEnvProxy);
  if (!applyActiveFetchProxyDispatcher(env)) {
    loadUndici().setGlobalDispatcher(createHttp1DirectDispatcher());
  }
  return true;
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line checode/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
