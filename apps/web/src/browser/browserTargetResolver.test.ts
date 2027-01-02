import { EnvironmentId } from "@cheche/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as session from "~/state/session";
import {
  resolveDiscoveredServerUrl,
  resolveReachableExternalServerUrl,
} from "./browserTargetResolver";

const ENV = EnvironmentId.make("environment-1");

describe("browser target resolver", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("refuses public relay hosts until the authenticated gateway exists", () => {
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "https://relay.example.com",
    } as never);
    expect(resolveDiscoveredServerUrl(ENV, "http://localhost:5173")).toBe("http://localhost:5173");
  });

  it("refuses a system-browser localhost URL the client has no route to", () => {
    const readConnection = vi
      .spyOn(session, "readPreparedConnection")
      .mockReturnValue({ httpBaseUrl: "https://relay.example.com" } as never);
    expect(() => resolveReachableExternalServerUrl(ENV, "http://localhost:3000/docs")).toThrow();

    readConnection.mockReturnValue(null);
    expect(() => resolveReachableExternalServerUrl(ENV, "http://localhost:3000/docs")).toThrow();

    readConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" } as never);
    expect(resolveReachableExternalServerUrl(ENV, "http://localhost:3000/docs?x=1#top")).toBe(
      "http://192.168.1.25:3000/docs?x=1#top",
    );
  });

  it("maps discovered loopback servers onto a remote environment host", () => {
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "http://192.168.1.25:3773",
    } as never);
    expect(resolveDiscoveredServerUrl(ENV, "localhost:3000/app")).toBe(
      "http://192.168.1.25:3000/app",
    );
  });

  it("keeps an explicit loopback host when the web client reaches the environment on loopback", () => {
    vi.spyOn(session, "readPreparedConnection").mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:3773",
    } as never);
    expect(resolveReachableExternalServerUrl(ENV, "http://127.0.0.1:8081/config?q=1#top")).toBe(
      "http://127.0.0.1:8081/config?q=1#top",
    );
    expect(resolveReachableExternalServerUrl(ENV, "http://[::1]:8081/config")).toBe(
      "http://[::1]:8081/config",
    );
    expect(resolveReachableExternalServerUrl(ENV, "http://0.0.0.0:8081/config")).toBe(
      "http://localhost:8081/config",
    );
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    vi.resetModules();
    vi.stubGlobal("window", {
      desktopBridge: { getAppBranding: () => null, getRelayTelemetryEnabled: () => false },
    });
    const electronSession = await import("~/state/session");
    const {
      resolveDiscoveredServerUrl: resolveDiscoveredElectron,
      resolveExternalServerUrl: resolveExternalElectron,
    } = await import("./browserTargetResolver");
    const readConnection = vi.spyOn(electronSession, "readPreparedConnection");

    for (const target of [
      { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
      { _tag: "PrimaryConnectionTarget" },
    ]) {
      readConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target } as never);
      expect(resolveDiscoveredElectron(ENV, "localhost:3001/")).toBe("http://localhost:3001/");
    }

    readConnection.mockReturnValue({
      httpBaseUrl: "http://192.168.1.25:3773",
      target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
    } as never);
    // The webview's partition tunnels to the environment; the system browser has no tunnel.
    expect(resolveDiscoveredElectron(ENV, "localhost:3001/")).toBe("http://localhost:3001/");
    expect(resolveExternalElectron(ENV, "localhost:3001/")).toBe("http://192.168.1.25:3001/");

    readConnection.mockReturnValue({
      httpBaseUrl: "http://127.0.0.1:43123",
      target: { _tag: "SshConnectionTarget" },
    } as never);
    expect(resolveExternalElectron(ENV, "http://[::1]:8081/config")).toBe(
      "http://localhost:8081/config",
    );
  });
});
