// @effect-diagnostics nodeBuiltinImport:off - the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  configureOutboundHttpProxy,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  normalizeWindowsNoProxy,
  parseWindowsProxyServer,
  resolveWindowsSystemProxyEnv,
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

const runNode = Effect.fnUntraced(function* (args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, args));
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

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

  // Bundled undici 7 calls this API from a socket callback. Keep the real fetch
  // in a child so an escaped EINVAL exits that process instead of breaking Vitest.
  it.effect.runIf(
    typeof (NodeNet.Socket.prototype as { setTypeOfService?: unknown }).setTypeOfService ===
      "function" && process.versions.undici?.startsWith("7.") === true,
  )("keeps built-in fetch working when setTypeOfService throws EINVAL", () =>
    Effect.gen(function* () {
      const child = yield* runNode([
        "--input-type=module",
        "--eval",
        `
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { ignoreMacosTypeOfServiceEinval } from ${JSON.stringify(new URL("./outboundHttp.ts", import.meta.url).href)};

NodeTls.setDefaultCACertificates([${JSON.stringify(TEST_CERT)}]);
let calls = 0;
NodeNet.Socket.prototype.setTypeOfService = () => {
  calls++;
  throw Object.assign(new Error("setTypeOfService EINVAL"), { code: "EINVAL" });
};
ignoreMacosTypeOfServiceEinval("darwin");
console.log(await (await fetch(${JSON.stringify(origin)})).text());
if (calls === 0) throw new Error("fetch did not call setTypeOfService");
`,
      ]);
      expect(child.exitCode, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe("1.1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Windows system proxy resolution", () => {
  it("parses single-endpoint and per-scheme WinInet ProxyServer values", () => {
    expect(parseWindowsProxyServer("127.0.0.1:7897")).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      allProxy: "http://127.0.0.1:7897",
    });

    expect(parseWindowsProxyServer("http://127.0.0.1:7890")).toEqual({
      httpProxy: "http://127.0.0.1:7890",
      httpsProxy: "http://127.0.0.1:7890",
      allProxy: "http://127.0.0.1:7890",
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

  it("merges lowercase no_proxy and removes the stale lowercase key when hydrating Windows proxy", () => {
    const env: NodeJS.ProcessEnv = { no_proxy: "corp.local" };
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env,
      readWindowsSettings: () => ({
        proxyEnable: true,
        proxyServer: "127.0.0.1:7897",
        proxyOverride: "*.cn;<local>",
      }),
    });

    expect(env.no_proxy).toBeUndefined();
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],corp.local,.cn");
  });

  it("normalizes WinInet ProxyOverride globs and preserves loopback bypass entries", () => {
    expect(
      normalizeWindowsNoProxy(
        "*zhihu.com;*.qq.com;<local>;127.*;10.*;172.2*;wegame.com;*.cn",
        "internal.corp",
      ),
    ).toBe("localhost,127.0.0.1,::1,[::1],internal.corp,.zhihu.com,.qq.com,wegame.com,.cn");
  });

  it("returns undefined when Windows system proxy is disabled", () => {
    expect(
      resolveWindowsSystemProxyEnv({
        proxyEnable: false,
        proxyServer: "127.0.0.1:7897",
      }),
    ).toBeUndefined();
  });

  it.effect(
    "hydrates env from Windows Internet Settings and routes fetch via the proxy while keeping loopback direct",
    () =>
      Effect.gen(function* () {
        const proxiedUrls: Array<string> = [];
        const proxyServer = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((request, response) => {
                  proxiedUrls.push(request.url ?? "");
                  response.writeHead(200, { "content-type": "text/plain" });
                  response.end("via-proxy");
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );
        const loopbackTarget = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const srv = NodeHttp.createServer((_request, response) => {
                  response.writeHead(200, { "content-type": "text/plain" });
                  response.end("direct-loopback");
                });
                srv.listen(0, "127.0.0.1", () => resolve(srv));
              }),
          ),
          (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
        );

        const hostEnv = yield* HostProcess.Environment;
        const savedEnv = {
          HTTP_PROXY: hostEnv.HTTP_PROXY,
          HTTPS_PROXY: hostEnv.HTTPS_PROXY,
          ALL_PROXY: hostEnv.ALL_PROXY,
          NO_PROXY: hostEnv.NO_PROXY,
          NODE_USE_ENV_PROXY: hostEnv.NODE_USE_ENV_PROXY,
          http_proxy: hostEnv.http_proxy,
          https_proxy: hostEnv.https_proxy,
          all_proxy: hostEnv.all_proxy,
          no_proxy: hostEnv.no_proxy,
        };

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            for (const key of Object.keys(savedEnv)) {
              delete hostEnv[key];
            }
          }),
          () =>
            Effect.sync(() => {
              for (const [key, value] of Object.entries(savedEnv)) {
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

        expect(hostEnv.HTTP_PROXY).toBe(`http://127.0.0.1:${proxyPort}`);
        expect(hostEnv.HTTPS_PROXY).toBe(`http://127.0.0.1:${proxyPort}`);
        expect(hostEnv.ALL_PROXY).toBe(`http://127.0.0.1:${proxyPort}`);
        expect(hostEnv.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1],.cn");
        expect(hostEnv.NODE_USE_ENV_PROXY).toBe("1");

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

  it("preserves explicit caller proxy variables without querying Windows settings", () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: "http://127.0.0.1:7890" };
    let queried = false;
    configureOutboundHttpProxy({
      platform: "win32",
      arch: "x64",
      env,
      readWindowsSettings: () => {
        queried = true;
        return { proxyEnable: true, proxyServer: "127.0.0.1:7897" };
      },
    });

    expect(queried).toBe(false);
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1]");
    expect(env.NODE_USE_ENV_PROXY).toBe("1");
  });
});
