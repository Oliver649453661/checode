import { expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { upsertServiceEnv } from "./service.ts";
import { connectEnabled, planRoutes } from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from Cheche Connect and asks",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: true, lan: false }, ask: ["connect", "lan"] },
  },
  {
    label: "a build without Cheche Connect never offers it",
    setup: { installed: false, connect: null, lan: false },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: false }, ask: ["lan"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, lan: true },
    flags: { connect: none, lan: none },
    expected: { routes: { connect: false, lan: true }, ask: ["connect", "lan"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, lan: false },
    flags: { connect: none, lan: Option.some(true) },
    expected: { routes: { connect: false, lan: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, lan: true },
    flags: { connect: none, lan: Option.some(false) },
    expected: { routes: { connect: true, lan: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
] as const)("Cheche Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = [
    "# my settings",
    "CHECODE_PORT=4000",
    "export CHECODE_LAN=0",
    "CHECODE_LAN=1",
    "",
  ];
  expect(
    upsertServiceEnv(before.join("\n"), { CHECODE_LAN: "true", CHECODE_HOST: undefined }),
  ).toBe(["# my settings", "CHECODE_PORT=4000", "CHECODE_LAN=true", ""].join("\n"));
  expect(
    upsertServiceEnv('CHECODE_LAN="a\nb"\nCUSTOM="x\nCHECODE_LAN=y"\nCHECODE_LAN=true\n', {
      CHECODE_LAN: "false",
    }),
  ).toBe('CHECODE_LAN=false\nCUSTOM="x\nCHECODE_LAN=y"\n');
});
