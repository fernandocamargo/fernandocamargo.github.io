import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const adjacentLiveUrl = new URL("./live.mjs", import.meta.url);
const sourceLiveUrl = new URL("../src/live.mjs", import.meta.url);
const resolvedLiveUrl = existsSync(fileURLToPath(adjacentLiveUrl)) ? adjacentLiveUrl : sourceLiveUrl;
const { fillSlot, formatChecked, renderListening, renderPulls, renderReading } = await import(
  resolvedLiveUrl.href
);

const SECRET_ENVIRONMENT_KEYS = [
  "GITHUB_TOKEN",
  "SPOTIFY_CLIENT_ID",
  "SPOTIFY_CLIENT_SECRET",
  "SPOTIFY_REFRESH_TOKEN",
  "HOME_SECRETS_TOKEN",
  "ARENA_TOKEN",
];

function collectSecrets(environment, runtimeSecrets = []) {
  const fromEnvironment = SECRET_ENVIRONMENT_KEYS.map(function readSecretKey(key) {
    return environment?.[key];
  });
  return [...fromEnvironment, ...runtimeSecrets]
    .filter(function keepNonEmptySecret(value) {
      return typeof value === "string" && value.length > 0;
    })
    .flatMap(function expandSecretVariants(secret) {
      const encoded = encodeURIComponent(secret);
      return encoded !== secret ? [secret, encoded] : [secret];
    });
}

function redactSecrets(message, secrets) {
  const scrubbedHeaders = secrets.reduce(function replaceEachSecret(current, secret) {
    return current.replaceAll(secret, "[redacted]");
  }, String(message ?? "Unknown failure"));
  return scrubbedHeaders
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+\S+/gi, "Basic [redacted]");
}

function describeFailure(sourceName, error, secrets) {
  const rawMessage = error instanceof Error ? error.message : String(error);
  return `${sourceName}: ${redactSecrets(rawMessage, secrets)}`;
}

function parseCommaSeparatedList(rawValue) {
  return String(rawValue ?? "")
    .split(",")
    .map(function trimEntry(entry) {
      return entry.trim();
    })
    .filter(Boolean);
}

function formatExcludedAccount(account) {
  return `-user:${account}`;
}

// His public work on other people's projects: pull requests, and issues since the day that the config names.
function buildSearchQuery(pullsConfig, environment, qualifiers) {
  const author = pullsConfig?.author;
  if (!author) {
    throw new Error("Missing pull request author in configuration");
  }
  const excludedAccounts = [
    ...new Set([
      ...(pullsConfig.ownOwners ?? []),
      ...parseCommaSeparatedList(environment?.BLOCKED_OWNERS),
    ]),
  ];
  return [`author:${author}`, ...qualifiers, "is:public", ...excludedAccounts.map(formatExcludedAccount)].join(" ");
}

function buildGitHubHeaders(environment) {
  const baseHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "home-refresh",
  };
  if (environment?.GITHUB_TOKEN) {
    return {
      ...baseHeaders,
      Authorization: `Bearer ${environment.GITHUB_TOKEN}`,
    };
  }
  return baseHeaders;
}

async function readJsonResponse(response, description) {
  if (!response?.ok) {
    const status = response?.status ?? "unknown";
    throw new Error(`${description} failed with HTTP ${status}`);
  }
  return response.json();
}

function extractRepositoryName(item) {
  if (typeof item?.repository === "string" && item.repository.includes("/")) {
    return item.repository;
  }
  if (typeof item?.repository?.full_name === "string") {
    return item.repository.full_name;
  }
  const apiMatch = /\/repos\/([^/]+\/[^/]+)$/.exec(String(item?.repository_url ?? ""));
  if (apiMatch) {
    return apiMatch[1];
  }
  const webMatch = /github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\//.exec(String(item?.html_url ?? item?.url ?? ""));
  if (webMatch) {
    return webMatch[1];
  }
  throw new Error(`Cannot determine repository name for #${item?.number ?? "unknown"}`);
}

function resolvePullState(item) {
  if (item?.pull_request?.merged_at) {
    return "merged";
  }
  if (String(item?.state ?? "").toLowerCase() === "open") {
    return "open";
  }
  return "closed";
}

// A pull request that closed without a merge does not go on the page.
function isOpenOrMerged(item) {
  return resolvePullState(item) !== "closed";
}

// An issue that closed as not planned or as a duplicate does not go on the page.
function isKeptIssue(item) {
  return !item?.pull_request && !["not_planned", "duplicate"].includes(item?.state_reason);
}

async function searchGitHub({ query, description, headers, fetchImplementation }) {
  const searchParameters = new URLSearchParams({
    q: query,
    sort: "created",
    order: "desc",
    per_page: "30",
  });
  const searchResponse = await fetchImplementation(
    `https://api.github.com/search/issues?${searchParameters.toString()}`,
    { headers },
  );
  const searchPayload = await readJsonResponse(searchResponse, description);
  return Array.isArray(searchPayload?.items) ? searchPayload.items : [];
}

function summarizeItem(item) {
  return {
    repository: extractRepositoryName(item),
    number: item.number,
    title: item.title ?? "",
    url: item.html_url ?? item.url,
    createdAt: item.created_at ?? "",
  };
}

async function fetchPullRequests({ pullsConfig, environment, headers, fetchImplementation }) {
  const found = await searchGitHub({
    query: buildSearchQuery(pullsConfig, environment, ["type:pr"]),
    description: "GitHub pull request search",
    headers,
    fetchImplementation,
  });
  const pulls = [];
  for (const item of found.filter(isOpenOrMerged).slice(0, 10)) {
    const summary = summarizeItem(item);
    const reviewsResponse = await fetchImplementation(
      `https://api.github.com/repos/${summary.repository}/pulls/${item.number}/reviews`,
      { headers },
    );
    const reviewsPayload = await readJsonResponse(
      reviewsResponse,
      `GitHub reviews request for ${summary.repository} #${item.number}`,
    );
    if (!Array.isArray(reviewsPayload)) {
      throw new Error(`Expected array of reviews for ${summary.repository} #${item.number}`);
    }
    pulls.push({ ...summary, type: "pull", state: resolvePullState(item), reviews: reviewsPayload.length });
  }
  return pulls;
}

async function fetchIssues({ pullsConfig, environment, headers, fetchImplementation }) {
  const since = pullsConfig?.issuesSince;
  const found = await searchGitHub({
    query: buildSearchQuery(pullsConfig, environment, ["type:issue", ...(since ? [`created:>=${since}`] : [])]),
    description: "GitHub issue search",
    headers,
    fetchImplementation,
  });
  return found
    .filter(isKeptIssue)
    .slice(0, 10)
    .map(function describeIssue(item) {
      return { ...summarizeItem(item), type: "issue", state: item.state === "open" ? "open" : "closed" };
    });
}

// Pull requests and issues in one list, the newest first.
async function fetchContributions({ pullsConfig, environment, fetchImplementation }) {
  const request = { pullsConfig, environment, headers: buildGitHubHeaders(environment), fetchImplementation };
  const pulls = await fetchPullRequests(request);
  const issues = await fetchIssues(request);
  return [...pulls, ...issues].toSorted(function newestFirst(first, second) {
    return second.createdAt.localeCompare(first.createdAt);
  });
}

function extractSpotifyArtistIdentifier(artist) {
  if (artist?.id) {
    return String(artist.id);
  }
  const uriMatch = /^spotify:artist:([A-Za-z0-9]+)$/.exec(String(artist?.uri ?? ""));
  if (uriMatch) {
    return uriMatch[1];
  }
  const artistUrl = artist?.external_urls?.spotify ?? artist?.url ?? artist?.href ?? "";
  const urlMatch = /\/artist\/([A-Za-z0-9]+)(?:[/?#]|$)/.exec(String(artistUrl));
  return urlMatch ? urlMatch[1] : "";
}

function matchesHiddenArtist(artist, hiddenSet) {
  const identifier = extractSpotifyArtistIdentifier(artist);
  if (identifier && hiddenSet.has(identifier)) {
    return true;
  }
  return Boolean(artist?.name && hiddenSet.has(String(artist.name)));
}

function normalizeArtistSummary(artist) {
  return {
    id: extractSpotifyArtistIdentifier(artist),
    name: artist?.name ?? "",
    url: artist?.external_urls?.spotify ?? artist?.url ?? artist?.href ?? "",
  };
}

function normalizeTrackSummary(rawItem) {
  const track = rawItem?.track ?? rawItem;
  const albumObject = typeof track?.album === "object" && track?.album !== null ? track.album : null;
  return {
    name: track?.name ?? track?.title ?? "",
    url: track?.external_urls?.spotify ?? track?.url ?? track?.href ?? "",
    artists: (track?.artists ?? []).map(normalizeArtistSummary),
    album: {
      name: albumObject ? (albumObject.name ?? "") : String(track?.album ?? ""),
      url: albumObject
        ? (albumObject.external_urls?.spotify ?? albumObject.url ?? albumObject.href ?? "")
        : String(track?.albumUrl ?? ""),
    },
  };
}

export function createActionsRotationHandler(environment, commandRunner = execFileSync) {
  return async function handleRotatedRefreshToken(newToken) {
    if (String(environment?.GITHUB_ACTIONS ?? "") !== "true") {
      return;
    }
    if (!environment?.HOME_SECRETS_TOKEN) {
      throw new Error("HOME_SECRETS_TOKEN is not set");
    }
    if (!environment?.GITHUB_REPOSITORY) {
      throw new Error("GITHUB_REPOSITORY is not set");
    }
    commandRunner("gh", ["secret", "set", "SPOTIFY_REFRESH_TOKEN", "--repo", environment.GITHUB_REPOSITORY], {
      input: newToken,
      env: {
        ...environment,
        GH_TOKEN: environment.HOME_SECRETS_TOKEN,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  };
}

async function fetchListening({
  listeningConfig,
  environment,
  fetchImplementation,
  rotationHandler,
  runtimeSecrets,
  failures,
}) {
  const clientIdentifier = environment?.SPOTIFY_CLIENT_ID;
  const clientSecret = environment?.SPOTIFY_CLIENT_SECRET;
  const refreshToken = environment?.SPOTIFY_REFRESH_TOKEN;
  if (!clientIdentifier || !clientSecret || !refreshToken) {
    throw new Error("Missing Spotify credentials");
  }
  const basicCredentials = Buffer.from(`${clientIdentifier}:${clientSecret}`, "utf8").toString("base64");
  runtimeSecrets.push(basicCredentials);
  const tokenResponse = await fetchImplementation("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicCredentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });
  const tokenPayload = await readJsonResponse(tokenResponse, "Spotify token refresh");
  const accessToken = tokenPayload?.access_token;
  if (!accessToken) {
    throw new Error("Spotify token response did not include an access token");
  }
  runtimeSecrets.push(accessToken);
  if (typeof tokenPayload.refresh_token === "string" && tokenPayload.refresh_token.length > 0) {
    runtimeSecrets.push(tokenPayload.refresh_token);
    if (tokenPayload.refresh_token !== refreshToken && typeof rotationHandler === "function") {
      try {
        await rotationHandler(tokenPayload.refresh_token);
      } catch (rotationError) {
        failures.push(describeFailure("listening", rotationError, collectSecrets(environment, runtimeSecrets)));
      }
    }
  }
  const spotifyHeaders = {
    Authorization: `Bearer ${accessToken}`,
  };
  const recentResponse = await fetchImplementation(
    "https://api.spotify.com/v1/me/player/recently-played?limit=50",
    { headers: spotifyHeaders },
  );
  const recentPayload = await readJsonResponse(recentResponse, "Spotify recently played request");
  const topArtistsResponse = await fetchImplementation(
    "https://api.spotify.com/v1/me/top/artists?limit=50&time_range=short_term",
    { headers: spotifyHeaders },
  );
  const topArtistsPayload = await readJsonResponse(topArtistsResponse, "Spotify top artists request");
  const hiddenSet = new Set((listeningConfig?.hiddenArtists ?? []).map(String));
  const trackLimit = Number(listeningConfig?.tracks ?? 8);
  const artistLimit = Number(listeningConfig?.artists ?? 8);
  const visibleTracks = (recentPayload?.items ?? [])
    .filter(function keepVisibleRecentTrack(rawItem) {
      const track = rawItem?.track ?? rawItem;
      const trackArtists = [...(track?.artists ?? []), ...(track?.album?.artists ?? [])];
      return !trackArtists.some(function checkHiddenTrackArtist(artist) {
        return matchesHiddenArtist(artist, hiddenSet);
      });
    })
    .filter(function keepFirstPlay(rawItem, index, items) {
      const track = rawItem?.track ?? rawItem;
      const key = track?.id ?? track?.external_urls?.spotify ?? track?.name;
      return items.findIndex(function findFirstPlay(other) {
        const otherTrack = other?.track ?? other;
        return (otherTrack?.id ?? otherTrack?.external_urls?.spotify ?? otherTrack?.name) === key;
      }) === index;
    })
    .slice(0, trackLimit)
    .map(normalizeTrackSummary);
  const visibleArtists = (topArtistsPayload?.items ?? [])
    .filter(function keepVisibleTopArtist(artist) {
      return !matchesHiddenArtist(artist, hiddenSet);
    })
    .slice(0, artistLimit)
    .map(normalizeArtistSummary);
  return {
    tracks: visibleTracks,
    artists: visibleArtists,
  };
}

async function fillPullsSection({ html, config, environment, fetchImplementation, checkedAt, failures }) {
  if (!config?.pulls && !String(html ?? "").includes("<!-- live:pulls -->")) {
    return html;
  }
  try {
    const pulls = await fetchContributions({
      pullsConfig: config?.pulls ?? {},
      environment,
      fetchImplementation,
    });
    return fillSlot(html, "pulls", renderPulls(pulls, checkedAt));
  } catch (pullError) {
    failures.push(describeFailure("pulls", pullError, collectSecrets(environment)));
    return html;
  }
}

async function fillListeningSection({
  html,
  config,
  environment,
  fetchImplementation,
  rotationHandler,
  checkedAt,
  failures,
}) {
  if (!config?.listening && !String(html ?? "").includes("<!-- live:listening -->")) {
    return html;
  }
  const runtimeSecrets = [];
  try {
    const listeningData = await fetchListening({
      listeningConfig: config?.listening ?? {},
      environment,
      fetchImplementation,
      rotationHandler,
      runtimeSecrets,
      failures,
    });
    return fillSlot(html, "listening", renderListening(listeningData, checkedAt));
  } catch (listeningError) {
    failures.push(describeFailure("listening", listeningError, collectSecrets(environment, runtimeSecrets)));
    return html;
  }
}

function buildArenaHeaders(environment) {
  const baseHeaders = {
    Accept: "application/json",
    "User-Agent": "home-refresh",
  };
  const token = String(environment?.ARENA_TOKEN ?? "").trim();
  if (token) {
    return {
      ...baseHeaders,
      Authorization: `Bearer ${token}`,
    };
  }
  return baseHeaders;
}

function extractArenaBlocks(contentsPayload) {
  if (Array.isArray(contentsPayload)) {
    return contentsPayload;
  }
  if (Array.isArray(contentsPayload?.data)) {
    return contentsPayload.data;
  }
  if (Array.isArray(contentsPayload?.contents)) {
    return contentsPayload.contents;
  }
  if (Array.isArray(contentsPayload?.blocks)) {
    return contentsPayload.blocks;
  }
  throw new Error("Are.na channel contents response did not include a block list");
}

async function fetchReading({ readingConfig, environment, fetchImplementation }) {
  const channelSlug = String(readingConfig?.channel ?? "").trim();
  if (!channelSlug) {
    throw new Error("Missing Are.na channel in configuration");
  }
  const itemLimit = Number(readingConfig?.items ?? 8);
  const headers = buildArenaHeaders(environment);
  const encodedChannel = encodeURIComponent(channelSlug);
  const channelResponse = await fetchImplementation(
    `https://api.are.na/v3/channels/${encodedChannel}`,
    { headers },
  );
  const channelPayload = await readJsonResponse(
    channelResponse,
    `Are.na channel request for ${channelSlug}`,
  );
  const contentsParameters = new URLSearchParams({
    per: String(itemLimit),
    sort: "position_desc",
  });
  const contentsResponse = await fetchImplementation(
    `https://api.are.na/v3/channels/${encodedChannel}/contents?${contentsParameters.toString()}`,
    { headers },
  );
  const contentsPayload = await readJsonResponse(
    contentsResponse,
    `Are.na contents request for ${channelSlug}`,
  );
  const blocks = extractArenaBlocks(contentsPayload).slice(0, itemLimit);
  return {
    channel: channelPayload,
    blocks,
  };
}

async function fillReadingSection({ html, config, environment, fetchImplementation, checkedAt, failures }) {
  if (!config?.reading && !String(html ?? "").includes("<!-- live:reading -->")) {
    return html;
  }
  try {
    const readingData = await fetchReading({
      readingConfig: config?.reading ?? {},
      environment,
      fetchImplementation,
    });
    return fillSlot(html, "reading", renderReading(readingData, checkedAt));
  } catch (readingError) {
    failures.push(describeFailure("reading", readingError, collectSecrets(environment)));
    return html;
  }
}

export async function fill({
  html,
  config,
  environment = {},
  now = new Date(),
  onRotated,
  fetch: fetchParameter,
}) {
  const fetchImplementation = fetchParameter ?? environment?.fetch ?? globalThis.fetch;
  if (typeof fetchImplementation !== "function") {
    throw new Error("No fetch implementation available");
  }
  const checkedAt = formatChecked(now);
  const failures = [];
  const rotationHandler = onRotated ?? createActionsRotationHandler(environment);
  const htmlAfterPulls = await fillPullsSection({
    html,
    config,
    environment,
    fetchImplementation,
    checkedAt,
    failures,
  });
  const htmlAfterListening = await fillListeningSection({
    html: htmlAfterPulls,
    config,
    environment,
    fetchImplementation,
    rotationHandler,
    checkedAt,
    failures,
  });
  const htmlAfterReading = await fillReadingSection({
    html: htmlAfterListening,
    config,
    environment,
    fetchImplementation,
    checkedAt,
    failures,
  });
  return {
    html: htmlAfterReading,
    failures,
  };
}

function readLiveConfiguration() {
  const adjacentConfigPath = fileURLToPath(new URL("./config.json", import.meta.url));
  if (existsSync(adjacentConfigPath)) {
    return JSON.parse(readFileSync(adjacentConfigPath, "utf8"));
  }
  const registerConfigPath = fileURLToPath(new URL("../register.json", import.meta.url));
  if (existsSync(registerConfigPath)) {
    return JSON.parse(readFileSync(registerConfigPath, "utf8")).live;
  }
  throw new Error("Unable to locate live/config.json");
}

function summarizeSourceOutcome(sourceName, failures) {
  const matchingFailures = failures.filter(function matchSourcePrefix(entry) {
    return entry.startsWith(`${sourceName}:`);
  });
  if (!matchingFailures.length) {
    return `${sourceName}: ok`;
  }
  return matchingFailures.join("; ");
}

async function runCommandLine() {
  const targetFolder = process.argv[2];
  if (!targetFolder) {
    console.error("Usage: node live/fill.mjs <folder>");
    process.exitCode = 1;
    return;
  }
  const indexPath = join(resolve(targetFolder), "index.html");
  const initialHtml = readFileSync(indexPath, "utf8");
  const config = readLiveConfiguration();
  const result = await fill({
    html: initialHtml,
    config,
    environment: process.env,
    now: new Date(),
    onRotated: createActionsRotationHandler(process.env),
  });
  writeFileSync(indexPath, result.html, "utf8");
  console.log(summarizeSourceOutcome("pulls", result.failures));
  console.log(summarizeSourceOutcome("listening", result.failures));
  console.log(summarizeSourceOutcome("reading", result.failures));
  if (result.failures.length > 0) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  await runCommandLine();
}
