interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Dev mode outputs ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot
 * parse it. Release builds strip it on their own.
 */
export default function stripImportMetaEnv(context: { readonly mode: string }) {
  return {
    name: "che-strip-import-meta-env",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            __CHECODE_RELAY_URL__: JSON.stringify(process.env.CHECODE_RELAY_URL ?? ""),
            __CHECODE_CLERK_PUBLISHABLE_KEY__: JSON.stringify(
              process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "",
            ),
            __CHECODE_RELAY_JWT_TEMPLATE__: JSON.stringify(
              process.env.CHECODE_RELAY_JWT_TEMPLATE ?? "che-relay",
            ),
            ...(context.mode === "development" ? { "import.meta.env": "undefined" } : {}),
          },
        },
      };
    },
  };
}
