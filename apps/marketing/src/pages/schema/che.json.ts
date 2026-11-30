import type { APIRoute } from "astro";

import { buildCheProjectFileJsonSchema } from "@cheche/shared/cheProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildCheProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
