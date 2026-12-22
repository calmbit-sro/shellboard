import { getVersion } from "@tauri-apps/api/app";

const REPO = "calmbit-sro/shellboard";
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const CACHE_KEY = "shellboard.updateCheck";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export type UpdateInfo = {
  current: string;
  /** Release tag with the leading `v` stripped, e.g. "1.2.0". */
  latest: string;
  /** GitHub release page — `openUrl()` it to send the user there. */
  url: string;
  /** Markdown body of the release. May be empty. */
  notes: string;
};

type CacheEntry = {
  checkedAt: number;
  /** Cached so the badge survives a relaunch without an extra fetch. */
  info: UpdateInfo | null;
};

function readCache(): CacheEntry | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as CacheEntry;
  } catch {
    return null;
  }
}

function writeCache(entry: CacheEntry): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(entry));
  } catch {
    /* quota exceeded or storage disabled — non-fatal */
  }
}

/** Strip a leading `v`/`V`, split the core into numeric parts and note
 * whether a pre-release suffix (`-rc.1`, `-beta`) follows. */
function parseVersion(v: string): { parts: number[]; pre: boolean } {
  const [core, ...suffix] = v.replace(/^[vV]/, "").split("-");
  const parts = core.split(".").map((s) => {
    const n = parseInt(s, 10);
    return Number.isFinite(n) ? n : 0;
  });
  return { parts, pre: suffix.length > 0 };
}

/** > 0 if a > b, < 0 if a < b, 0 equal. A pre-release sorts before its
 * release (semver), so someone on `1.3.0-rc.1` is offered `1.3.0`. Two
 * pre-releases of the same core compare equal — good enough here. */
function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.parts.length, pb.parts.length);
  for (let i = 0; i < len; i++) {
    const da = pa.parts[i] ?? 0;
    const db = pb.parts[i] ?? 0;
    if (da !== db) return da - db;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1;
  return 0;
}

type GithubReleaseResponse = {
  tag_name: string;
  html_url: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
};

/**
 * Returns update info if a newer release is available, null otherwise.
 * Hits the GitHub API at most once per CACHE_TTL_MS regardless of how
 * many times the app starts. Pass `force: true` to bypass the cache
 * (e.g. from a "Check now" button).
 */
export async function checkForUpdate(
  options: { force?: boolean } = {},
): Promise<UpdateInfo | null> {
  let current: string;
  try {
    current = await getVersion();
  } catch {
    return null;
  }

  // The cached info was computed against whatever version was running at the
  // time — after an upgrade it can announce the very version we now run.
  const cache = readCache();
  const cachedInfo =
    cache?.info && compareVersions(cache.info.latest, current) > 0
      ? cache.info
      : null;
  // A checkedAt in the future (clock moved back) would otherwise keep the
  // cache "fresh" until the clock catches up — possibly never re-checking.
  const cacheAge = cache ? Date.now() - cache.checkedAt : Infinity;
  if (!options.force && cache && cacheAge >= 0 && cacheAge < CACHE_TTL_MS) {
    return cachedInfo;
  }

  let release: GithubReleaseResponse;
  try {
    const res = await fetch(API, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      // Don't poison the cache on transient failures — let next startup retry.
      return cachedInfo;
    }
    release = (await res.json()) as GithubReleaseResponse;
  } catch {
    return cachedInfo;
  }

  if (release.draft || release.prerelease) {
    writeCache({ checkedAt: Date.now(), info: null });
    return null;
  }

  const latest = release.tag_name.replace(/^[vV]/, "");
  const info: UpdateInfo | null =
    compareVersions(latest, current) > 0
      ? {
          current,
          latest,
          url: release.html_url,
          notes: release.body ?? "",
        }
      : null;

  writeCache({ checkedAt: Date.now(), info });
  return info;
}
