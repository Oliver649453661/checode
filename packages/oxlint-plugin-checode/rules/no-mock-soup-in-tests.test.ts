import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("checode/no-mock-soup-in-tests", {
  filename: "fixture.test.ts",
});

describe("checode/no-mock-soup-in-tests", () => {
  rule.valid(
    "allows zero-mock pure unit tests and stateful in-memory fakes",
    `
      import { assert, it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const items = new Map<string, string>();
      const layer = Layer.succeed(
        Store,
        Store.of({
          get: (id) => Effect.sync(() => items.get(id)),
          set: (id, value) => Effect.sync(() => void items.set(id, value)),
          remove: (id) => Effect.sync(() => void items.delete(id)),
        }),
      );
      it.effect("checks behavior without mocks", () => Effect.sync(() => assert.equal(1 + 1, 2)));
    `,
  );

  rule.invalid(
    "reports vi.mock and vi.doMock in tests",
    `
      import { vi } from "vite-plus/test";

      vi.mock("./entities", { spy: true });
      vi.doMock("./entities", () => ({}));
    `,
    (output) => {
      assert.match(output, /Do not use vi\.mock in tests/);
      assert.match(output, /Do not use vi\.doMock in tests/);
    },
  );

  rule.invalid(
    "reports Layer.mock in tests",
    `
      import * as Layer from "effect/Layer";

      const stub = Layer.mock(SomeService)({});
    `,
    (output) => {
      assert.match(output, /Do not use Layer\.mock in tests/);
    },
  );

  rule.invalid(
    "reports Proxy service doubles and hand-rolled stub bags",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const proxy = Layer.succeed(SomeService, new Proxy({}, {}));
      const bag = SomeService.of({
        read: () => Effect.succeed("ok"),
        write: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      });
    `,
    (output) => {
      assert.match(output, /Do not use a Proxy service double in tests/);
      assert.match(output, /Do not hand-roll a service stub bag/);
    },
  );

  rule.valid(
    "allows spreading a real service instance to override specific methods",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";

      const layer = Layer.succeed(
        ThreadManagement,
        ThreadManagement.of({
          ...realThreads,
          getThreadSnapshot: () => Effect.die("must not load full snapshot"),
          listActiveShellIndex: () => Effect.die("must not list all shells"),
        }),
      );
    `,
  );
});

const productionRule = createOxlintRuleHarness("checode/no-mock-soup-in-tests", {
  filename: "apps/server/src/example.ts",
});

productionRule.valid(
  "ignores non-test production source files",
  `
    import * as Layer from "effect/Layer";

    export const stub = Layer.mock(SomeService)({});
  `,
);
