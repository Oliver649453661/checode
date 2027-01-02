import { expect, it } from "@effect/vitest";
import { resolveBoundEndpoints } from "./DirectEndpoints.ts";

const ipv4 = (address: string) => [
  {
    address,
    family: "IPv4" as const,
    internal: false,
    mac: "aa:bb:cc:dd:ee:ff",
    netmask: "255.255.255.0",
    cidr: `${address}/24`,
  },
];

it("never advertises a public HTTP endpoint for credentials, even on an explicit bind", () => {
  const binding = {
    platform: "linux" as const,
    host: "0.0.0.0",
    port: 3773,
    interfaces: {
      en0: ipv4("192.168.1.10"),
      en1: ipv4("203.0.113.20"),
      docker0: ipv4("172.17.0.1"),
      tailscale0: ipv4("100.101.102.103"),
    },
  };
  const tailnet = { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" };
  expect(resolveBoundEndpoints(binding)).toEqual([
    { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
    tailnet,
  ]);
  expect(resolveBoundEndpoints({ ...binding, host: "203.0.113.20" })).toEqual([]);
  expect(resolveBoundEndpoints({ ...binding, onCloudVm: true })).toEqual([tailnet]);
});

it("excludes proxy fake-IP range and proxy TUN adapters while advertising overlay VPNs", () => {
  const interfaces = {
    FlClash: ipv4("198.18.0.1"),
    Clash: ipv4("10.200.0.1"),
    Mihomo: ipv4("172.29.0.1"),
    "Meta Tunnel": ipv4("198.19.0.2"),
    "sing-tun": ipv4("172.19.0.1"),
    eth0: ipv4("198.18.0.5"),
    en0: ipv4("192.168.1.10"),
    tailscale0: ipv4("100.101.102.103"),
    "ZeroTier One [8056c2e21c000001]": ipv4("10.147.17.5"),
    zt0: ipv4("10.147.18.6"),
    wg0: ipv4("10.8.0.2"),
    WireGuard: ipv4("10.9.0.2"),
    easytier0: ipv4("10.144.144.1"),
    et_mesh: ipv4("10.144.144.2"),
    nebula1: ipv4("192.168.100.5"),
  };

  expect(
    resolveBoundEndpoints({ platform: "win32", host: "0.0.0.0", port: 3773, interfaces }),
  ).toEqual([
    { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
    { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.147.17.5:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.147.18.6:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.8.0.2:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.9.0.2:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.144.144.1:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.144.144.2:3773/" },
    { kind: "lan", httpBaseUrl: "http://192.168.100.5:3773/" },
  ]);

  expect(
    resolveBoundEndpoints({ platform: "win32", host: "198.18.0.1", port: 3773, interfaces }),
  ).toEqual([]);
  expect(
    resolveBoundEndpoints({ platform: "win32", host: "198.19.255.254", port: 3773, interfaces }),
  ).toEqual([]);
});

it("advertises overlay VPNs alongside Tailscale on cloud VMs while hiding cloud VPC LAN", () => {
  const interfaces = {
    eth0: ipv4("172.31.4.10"),
    FlClash: ipv4("198.18.0.1"),
    wg0: ipv4("10.8.0.2"),
    zt0: ipv4("10.147.17.5"),
    easytier0: ipv4("10.144.144.1"),
    nebula1: ipv4("192.168.100.5"),
    tailscale0: ipv4("100.101.102.103"),
  };

  expect(
    resolveBoundEndpoints({
      platform: "linux",
      host: "0.0.0.0",
      port: 3773,
      interfaces,
      onCloudVm: true,
    }),
  ).toEqual([
    { kind: "lan", httpBaseUrl: "http://10.8.0.2:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.147.17.5:3773/" },
    { kind: "lan", httpBaseUrl: "http://10.144.144.1:3773/" },
    { kind: "lan", httpBaseUrl: "http://192.168.100.5:3773/" },
    { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
  ]);

  expect(
    resolveBoundEndpoints({
      platform: "linux",
      host: "10.8.0.2",
      port: 3773,
      interfaces,
      onCloudVm: true,
    }),
  ).toEqual([{ kind: "lan", httpBaseUrl: "http://10.8.0.2:3773/" }]);

  expect(
    resolveBoundEndpoints({
      platform: "linux",
      host: "172.31.4.10",
      port: 3773,
      interfaces,
      onCloudVm: true,
    }),
  ).toEqual([]);
});
