import type { ComponentType, ReactNode } from "react";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

interface ClerkRuntime {
  readonly ClerkProvider: ComponentType<{
    readonly publishableKey: string;
    readonly tokenCache: unknown;
    readonly children: ReactNode;
  }>;
  readonly tokenCache: unknown;
}

let clerkRuntime: ClerkRuntime | null = null;

if (publishableKey) {
  // Load Clerk only when cloud config is present so zero-cloud builds skip its startup graph.
  const clerkExpo = require("@clerk/expo") as {
    readonly ClerkProvider: ClerkRuntime["ClerkProvider"];
    readonly getClerkInstance: (options: { readonly publishableKey: string }) => unknown;
  };
  const { tokenCache } = require("@clerk/expo/token-cache") as { readonly tokenCache: unknown };
  clerkRuntime = { ClerkProvider: clerkExpo.ClerkProvider, tokenCache };
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(
    clerkExpo.getClerkInstance({ publishableKey }) as Parameters<
      typeof cloudAccountService.attach
    >[0],
  );
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey || !clerkRuntime) {
    return props.children;
  }

  const { ClerkProvider, tokenCache } = clerkRuntime;
  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      {props.children}
    </ClerkProvider>
  );
}
