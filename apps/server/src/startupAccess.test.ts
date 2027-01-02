// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import type * as NodeOS from "node:os";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as NetAddress from "effect/net/NetAddress";

import {
  acceptsPrivateNetworkConnection,
  closeNonPrivateNetworkConnections,
  loopbackUrlHostForAddress,
  resolveHeadlessConnectionString,
} from "./startupAccess.ts";

const ipv4 = (address: string, internal = false): NodeOS.NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});

it("skips public and container addresses for a private-network listener", () => {
  const interfaces = {
    eth0: [ipv4("203.0.113.7")],
    docker0: [ipv4("172.17.0.1")],
    bridge200: [ipv4("192.168.64.1")],
    eth1: [ipv4("10.0.0.5")],
  };

  expect(resolveHeadlessConnectionString("0.0.0.0", 3773, { interfaces, platform: "linux" })).toBe(
    "http://203.0.113.7:3773",
  );
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces,
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://10.0.0.5:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { eth0: [ipv4("203.0.113.7")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://127.0.0.1:3773");
  expect(resolveHeadlessConnectionString("::", 3773, { interfaces: {}, platform: "linux" })).toBe(
    "http://[::1]:3773",
  );
});

it("excludes proxy TUN adapters and 198.18.0.0/15 while preferring LAN over overlay VPNs and CGNAT", () => {
  const withLan = {
    FlClash: [ipv4("198.18.0.1")],
    "sing-tun": [ipv4("172.19.0.1")],
    wg0: [ipv4("10.8.0.2")],
    tailscale0: [ipv4("100.101.102.103")],
    eth0: [ipv4("192.168.1.10")],
  };
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: withLan,
      privateNetworkOnly: true,
      platform: "win32",
    }),
  ).toBe("http://192.168.1.10:3773");

  // Even without privateNetworkOnly, proxy TUN adapters and fake-IPs are skipped.
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { FlClash: [ipv4("198.18.0.1")], eth0: [ipv4("203.0.113.7")] },
      platform: "win32",
    }),
  ).toBe("http://203.0.113.7:3773");

  // When no LAN NIC exists, falls back cleanly to WireGuard / ZeroTier / Tailscale.
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: {
        Mihomo: [ipv4("198.18.0.2")],
        "ZeroTier One [8056c2e21c000001]": [ipv4("10.147.17.5")],
      },
      privateNetworkOnly: true,
      platform: "win32",
    }),
  ).toBe("http://10.147.17.5:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { Clash: [ipv4("198.19.0.1")], tailscale0: [ipv4("100.101.102.103")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://100.101.102.103:3773");
  expect(
    resolveHeadlessConnectionString("0.0.0.0", 3773, {
      interfaces: { eth0: [ipv4("198.18.0.99")] },
      privateNetworkOnly: true,
      platform: "linux",
    }),
  ).toBe("http://127.0.0.1:3773");
});

it("formats wildcard and specific listener addresses for local URLs", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("100.101.102.103")).toBe("100.101.102.103");
});

describe("private-network connection guard", () => {
  const accepts = (localAddress: string | undefined, remoteAddress: string | undefined) =>
    acceptsPrivateNetworkConnection({ localAddress, remoteAddress });

  it("allows loopback, LAN, and tailnet while rejecting public, link-local, and unknown peers", () => {
    expect(accepts("127.0.0.1", "127.0.0.1")).toBe(true);
    expect(accepts("::ffff:192.168.1.20", "::ffff:192.168.1.31")).toBe(true);
    expect(accepts("100.101.102.103", "100.90.1.2")).toBe(true);
    // Cloud VMs NAT public traffic to a private interface address.
    expect(accepts("172.31.4.10", "203.0.113.7")).toBe(false);
    expect(accepts("203.0.113.7", "192.168.1.31")).toBe(false);
    expect(accepts("169.254.10.1", "169.254.10.2")).toBe(false);
    expect(accepts(undefined, "192.168.1.31")).toBe(false);
  });

  it.effect("destroys sockets with missing addresses and logs a warning", () =>
    Effect.gen(function* () {
      const warnings: Array<Logger.Options<unknown>> = [];
      const server = NodeHttp.createServer();
      yield* closeNonPrivateNetworkConnections(server).pipe(
        Effect.provide(
          Logger.layer([Logger.make((entry) => warnings.push(entry))], {
            mergeWithExisting: false,
          }),
        ),
      );

      const socket = new NodeNet.Socket();
      server.emit("connection", socket);

      expect(socket.destroyed).toBe(true);
      expect(warnings.map((entry) => entry.logLevel)).toEqual(["Warn"]);
      const line = Logger.formatLogFmt.log(warnings[0]!);
      expect(line).toMatch(/localAddress\W+undefined/);
      expect(line).toMatch(/remoteAddress\W+undefined/);
    }),
  );
});
