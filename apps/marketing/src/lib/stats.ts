// Runs at build time when online; falls back cleanly to "MIT" in offline/hermetic builds.
async function fetchGithubStars(): Promise<string> {
  const token = process.env.GITHUB_TOKEN;
  try {
    const response = await fetch("https://api.github.com/repos/Oliver649453661/checode", {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return "MIT";
    const { stargazers_count: stars } = (await response.json()) as { stargazers_count: number };
    return stars < 1000 ? String(stars) : `${Math.floor(stars / 1000)}k+`;
  } catch {
    return "MIT";
  }
}

export const MARKETING_STATS = {
  githubStars: await fetchGithubStars(),
} as const;
