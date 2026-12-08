declare const __CHECODE_RELAY_URL__: string;
declare const __CHECODE_CLERK_PUBLISHABLE_KEY__: string;
declare const __CHECODE_RELAY_JWT_TEMPLATE__: string;

export const RELAY_URL = typeof __CHECODE_RELAY_URL__ === "string" ? __CHECODE_RELAY_URL__ : "";
export const CLERK_PUBLISHABLE_KEY =
  typeof __CHECODE_CLERK_PUBLISHABLE_KEY__ === "string" ? __CHECODE_CLERK_PUBLISHABLE_KEY__ : "";
export const CLERK_RELAY_JWT_TEMPLATE =
  typeof __CHECODE_RELAY_JWT_TEMPLATE__ === "string" ? __CHECODE_RELAY_JWT_TEMPLATE__ : "che-relay";
export const cloudAccountConfigured = Boolean(RELAY_URL && CLERK_PUBLISHABLE_KEY);
