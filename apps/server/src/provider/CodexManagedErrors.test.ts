import { assert, it } from "@effect/vitest";

import { classifyCodexManagedError } from "./CodexManagedErrors.ts";

it("redacts sensitive messages, flags only sharing allowance limits, and ignores unknown errors", () => {
  const invalidUser = classifyCodexManagedError({
    error: {
      code: "subscription_sharing_v2_invalid_user",
      message: "opaque token dummy-sensitive",
    },
  });
  assert.strictEqual(invalidUser?.code, "subscription_sharing_v2_invalid_user");
  assert.isFalse(invalidUser?.usageLimit);
  assert.notInclude(invalidUser?.message, "dummy-sensitive");

  assert.deepInclude(
    classifyCodexManagedError(
      "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit.",
    ),
    { code: "subscription_sharing_usage_limit_exceeded", usageLimit: true },
  );
  assert.isTrue(
    classifyCodexManagedError("subscription_sharing_workplace_individual_usage_limit_exceeded")
      ?.usageLimit,
  );
  assert.isFalse(classifyCodexManagedError("subscription_sharing_usage_unavailable")?.usageLimit);
  assert.isUndefined(classifyCodexManagedError(undefined));
  assert.isUndefined(classifyCodexManagedError({ error: "unknown" }));
  assert.isUndefined(classifyCodexManagedError("You've hit your usage limit."));
});

it("reads sharing codes from structured errors and exact turn details", () => {
  const code = "subscription_sharing_usage_limit_exceeded";
  const response = { error: { code } };
  for (const value of [
    response,
    JSON.stringify(response),
    { message: "Provider stopped", additionalDetails: code },
    { message: "Provider stopped", additionalDetails: JSON.stringify(response) },
  ]) {
    assert.deepInclude(classifyCodexManagedError(value), { code, usageLimit: true });
  }
});
