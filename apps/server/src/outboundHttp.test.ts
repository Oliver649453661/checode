// @effect-diagnostics nodeBuiltinImport:off - the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as HostProcess from "@cheche/shared/HostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  configureOutboundHttpProxy,
  createHttp1EnvProxyDispatcher,
  ensureLoopbackNoProxy,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  normalizeWindowsNoProxy,
  parseWindowsProxyServer,
  refreshWindowsSystemProxy,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });
});

describe("Windows system proxy resolution", () => {
  it("parses single-endpoint and per-scheme WinInet ProxyServer values", () => {
    expect(parseWindowsProxyServer("127.0.0.1:7897")).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      allProxy: "http://127.0.0.1:7897",
    });
    expect(parseWindowsProxyServer("socks5://127.0.0.1:1080")).toEqual({
      allProxy: "socks5://127.0.0.1:1080",
    });
    expect(
      parseWindowsProxyServer("http=127.0.0.1:7897;https=127.0.0.1:7898;socks=127.0.0.1:1080"),
    ).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7898",
      allProxy: "socks5://127.0.0.1:1080",
    });
    expect(parseWindowsProxyServer("socks4=127.0.0.1:1080")).toEqual({
      allProxy: "socks4://127.0.0.1:1080",
    });
  });

  it("normalizes WinInet ProxyOverride globs and deduplicates loopback NO_PROXY entries", () => {
    expect(
      normalizeWindowsNoProxy(
        "*zhihu.com;*.qq.com;<local>;127.*;10.*;172.2*;wegame.com;*.cn",
        "internal.corp",
      ),
    ).toBe(
      "localhost,127.0.0.1,::1,[::1],internal.corp,.zhihu.com,.qq.com,127.0.0.0/8,10.0.0.0/8,wegame.com,.cn",
    );
    expect(ensureLoopbackNoProxy("corp.local,LOCALHOST,.internal")).toBe(
      "localhost,127.0.0.1,::1,[::1],corp.local,.internal",
    );
  });

  it("preserves only unambiguous IP wildcards and deduplicates existing subnets", () => {
    const overrides = [
      "10.*",
      "100.64.*",
      "100.127.*",
      "192.168.7.*",
      "[fd7a:115c:a1e0:*]",
      "172.2*",
      "10.0.*.8",
      "999.*",
      "01.2.*",
      "192.168.*:80",
      "[abcd::*]",
      "*bad?",
    ];
    expect(normalizeWindowsNoProxy(overrides.join(";"), "10.0.0.0/8").split(",").slice(4)).toEqual([
      "10.0.0.0/8",
      "100.64.0.0/16",
      "100.127.0.0/16",
      "192.168.7.0/24",
      "fd7a:115c:a1e0::/48",
    ]);

    const contiguous = [
      ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`),
      ...Array.from({ length: 64 }, (_, i) => `100.${64 + i}.*`),
    ];
    expect(normalizeWindowsNoProxy(contiguous.join(";")).split(",").slice(4)).toEqual([
      "172.16.0.0/12",
      "100.64.0.0/10",
    ]);
  });

  it("routes literal subnet members directly without bypassing nearby IPs or resolving names", async () => {
    const direct = vi.spyOn(Undici.Agent.prototype, "dispatch").mockReturnValue(true);
    const proxy = vi.spyOn(Undici.ProxyAgent.prototype, "dispatch").mockReturnValue(true);
    const dispatcher = createHttp1EnvProxyDispatcher({
      httpProxy: "http://127.0.0.1:1",
      httpsProxy: "http://127.0.0.1:1",
      noProxy: "100.64.0.0/10,fd7a:115c:a1e0::/48,.example.test,0.0.0.0/33,::/129,10.0.0.0/x",
    });
    try {
      const send = (origin: string | URL) =>
        dispatcher.dispatch({ origin, path: "/", method: "GET" }, {});
      send("http://100.64.0.0");
      send(new URL("https://100.127.255.255:3773"));
      send("http://[fd7a:115c:a1e0::1]:3773");
      send("https://api.example.test");
      expect(direct).toHaveBeenCalledTimes(4);
      expect(proxy).not.toHaveBeenCalled();
      send("http://100.63.255.255");
      send("https://100.128.0.0");
      send("http://[fd7a:115c:a1e1::1]");
      send("http://100.64.0.1.example.invalid");
      send("http://10.0.0.1");
      expect(proxy).toHaveBeenCalledTimes(5);
      expect(direct).toHaveBeenCalledTimes(4);
    } finally {
      direct.mockRestore();
      proxy.mockRestore();
      await dispatcher.destroy();
    }
  });

  it("stops bypassing a CIDR when the ambient NO_PROXY exclusion is removed", async () => {
    vi.stubEnv("no_proxy", "127.0.0.0/8");
    const dispatcher = createHttp1EnvProxyDispatcher({ httpsProxy: "http://127.0.0.1:1" });
    const proxy = vi.spyOn(Undici.ProxyAgent.prototype, "dispatch").mockReturnValue(false);
    try {
      const response = await Undici.request(origin, { dispatcher });
      expect(await response.body.text()).toBe("1.1");
      expect(proxy).not.toHaveBeenCalled();
      vi.stubEnv("no_proxy", "example.invalid");
      dispatcher.dispatch({ origin, path: "/", method: "GET" }, {});
      expect(proxy).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      proxy.mockRestore();
      await new Promise<void>((resolve) => dispatcher.destroy(resolve));
    }
  });

  it("does not open direct connections after the dispatcher has been destroyed", async () => {
    const dispatcher = createHttp1EnvProxyDispatcher({ noProxy: "127.0.0.0/8" });
    await dispatcher.destroy();
    await expect(Undici.request(origin, { dispatcher })).rejects.toMatchObject({
      code: "UND_ERR_DESTROYED",
    });
  });

  it("keeps HTTPS over HTTP/1.1 when only a CIDR excludes the loopback target", async () => {
    const dispatcher = createHttp1EnvProxyDispatcher({
      httpsProxy: "http://127.0.0.1:1",
      noProxy: "127.0.0.0/8",
    });
    try {
      Undici.setGlobalDispatcher(dispatcher);
      installHttp1FetchDispatcher();
      expect(Undici.getGlobalDispatcher()).toBe(dispatcher);
      expect(await versionViaGlobalDispatcher()).toBe("1.1");
    } finally {
      await dispatcher.close();
    }
  });

  it("preserves explicit proxy env, drops stale lowercase no_proxy, and skips Windows lookup", () => {
    const winEnv: NodeJS.ProcessEnv = { no_proxy: "corp.local" };
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env: winEnv,
      readWindowsSettings: () => ({
        proxyEnable: true,
        proxyServer: "127.0.0.1:7897",
        proxyOverride: "*.cn;<local>",
      }),
    });
    expect(winEnv.no_proxy).toBeUndefined();
    expect(winEnv.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],corp.local,.cn");

    let queried = false;
    const explicitEnv: NodeJS.ProcessEnv = {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "corp.local",
      no_proxy: "intranet.local",
    };
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env: explicitEnv,
      readWindowsSettings: () => {
        queried = true;
        return { proxyEnable: true, proxyServer: "127.0.0.1:7897" };
      },
    });
    expect(queried).toBe(false);
    expect(explicitEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(explicitEnv.no_proxy).toBeUndefined();
    expect(explicitEnv.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],intranet.local,corp.local");
    expect(explicitEnv.NODE_USE_ENV_PROXY).toBe("1");

    let clearedQueried = false;
    const clearedEnv: NodeJS.ProcessEnv = { HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "" };
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env: clearedEnv,
      readWindowsSettings: () => {
        clearedQueried = true;
        return { proxyEnable: true, proxyServer: "127.0.0.1:7897" };
      },
    });
    expect(clearedQueried).toBe(false);
    expect(clearedEnv.HTTP_PROXY).toBe("");
    expect(clearedEnv.NODE_USE_ENV_PROXY).toBeUndefined();
  });

  it("refreshes managed Windows proxy settings when toggled or moved to a new port", () => {
    const env: NodeJS.ProcessEnv = { NO_PROXY: "corp.local" };
    let settings: { proxyEnable: boolean; proxyServer?: string; proxyOverride?: string } = {
      proxyEnable: false,
    };
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env,
      readWindowsSettings: () => settings,
    });
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(
      refreshWindowsSystemProxy({
        platform: "win32",
        arch: "x64",
        env,
        readWindowsSettings: () => settings,
      }),
    ).toBe(false);

    settings = { proxyEnable: true, proxyServer: "127.0.0.1:7897", proxyOverride: "*.cn" };
    expect(
      refreshWindowsSystemProxy({
        platform: "win32",
        arch: "x64",
        env,
        readWindowsSettings: () => settings,
      }),
    ).toBe(true);
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],corp.local,.cn");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");

    settings = { proxyEnable: false };
    expect(
      refreshWindowsSystemProxy({
        platform: "win32",
        arch: "x64",
        env,
        readWindowsSettings: () => settings,
      }),
    ).toBe(true);
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.NO_PROXY).toBe("corp.local");
    expect(env.NODE_USE_ENV_PROXY).toBeUndefined();
  });

  it.effect(
    "hydrates env from Windows Internet Settings and routes fetch via the proxy while keeping loopback direct",
    () =>
      Effect.gen(function* () {
        const proxiedUrls: Array<string> = [];
        const makeServer = (handler: NodeHttp.RequestListener) =>
          Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<NodeHttp.Server>((resolve) => {
                  const srv = NodeHttp.createServer(handler);
                  srv.listen(0, "127.0.0.1", () => resolve(srv));
                }),
            ),
            (srv) =>
              Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
          );
        const proxyServer = yield* makeServer((request, response) => {
          proxiedUrls.push(request.url ?? "");
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("via-proxy");
        });
        const loopbackTarget = yield* makeServer((_request, response) => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("direct-loopback");
        });

        const hostEnv = yield* HostProcess.Environment;
        const keys = [
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "ALL_PROXY",
          "NO_PROXY",
          "NODE_USE_ENV_PROXY",
          "http_proxy",
          "https_proxy",
          "all_proxy",
          "no_proxy",
        ] as const;
        const saved = Object.fromEntries(keys.map((key) => [key, hostEnv[key]]));
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const key of keys) delete hostEnv[key];
          }),
          () =>
            Effect.sync(() => {
              for (const key of keys) {
                const value = saved[key];
                if (value === undefined) delete hostEnv[key];
                else hostEnv[key] = value;
              }
            }),
        );

        const proxyPort = (proxyServer.address() as NodeNet.AddressInfo).port;
        const loopbackPort = (loopbackTarget.address() as NodeNet.AddressInfo).port;

        configureOutboundHttpProxy({
          platform: "win32",
          arch: "x64",
          env: hostEnv,
          readWindowsSettings: () => ({
            proxyEnable: true,
            proxyServer: `127.0.0.1:${proxyPort}`,
            proxyOverride: "*.cn;<local>;127.*",
          }),
        });

        const externalText = yield* HttpClient.get("http://example.invalid/probe").pipe(
          Effect.flatMap((response) => response.text),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(externalText).toBe("via-proxy");
        expect(proxiedUrls).toEqual(["http://example.invalid/probe"]);

        const loopbackText = yield* HttpClient.get(`http://127.0.0.1:${loopbackPort}/local`).pipe(
          Effect.flatMap((response) => response.text),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(loopbackText).toBe("direct-loopback");
        expect(proxiedUrls).toHaveLength(1);
      }),
  );
});
