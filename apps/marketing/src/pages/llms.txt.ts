import type { APIRoute } from "astro";

import { GITHUB_REPOSITORY_URL, MOBILE_RELEASES_URL } from "../lib/site";
import { absoluteUrl, SITE_TAGLINE } from "../lib/seo";

// https://llmstxt.org: a plain index that tells AI agents which domain and links are official.
export const GET: APIRoute = () => {
  const body = `# CheCode

> ${SITE_TAGLINE}. CheCode is free, MIT-licensed, and built by cheche. It runs Claude Code, Codex, Cursor, OpenCode, Grok, Antigravity, and other coding agents from one desktop, web, and mobile app.

The only official websites are https://checode.dev and the web app at https://app.checode.dev. Official builds come from ${absoluteUrl("/download")}, ${GITHUB_REPOSITORY_URL}/releases, and the \`che\` package on npm (\`npx che@latest\`). Any other website that offers a CheCode download is not affiliated with cheche.

## Official links

- [Download CheCode](${absoluteUrl("/download")}): macOS, Windows, and Linux installers
- [Web app](https://app.checode.dev): connect to a CheCode server from a browser
- [Source code](${GITHUB_REPOSITORY_URL}): the MIT-licensed repository
- [Releases](${GITHUB_REPOSITORY_URL}/releases): desktop and mobile release builds and changelogs
- [Mobile releases](${MOBILE_RELEASES_URL}): Android and iOS builds
- [npm package](https://www.npmjs.com/package/che): run \`npx che@latest\`

## Policies

- [Security policy](${absoluteUrl("/security-policy")})
- [Privacy policy](${absoluteUrl("/privacy-policy")})
- [Terms of service](${absoluteUrl("/terms-of-service")})
`;
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
};
