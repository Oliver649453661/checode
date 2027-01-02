export function isConnectedWithConfig(environment: {
  readonly connection: { readonly phase: string };
  readonly serverConfig: unknown | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}
