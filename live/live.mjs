const HTML_ENTITIES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const COLUMN_WIDTHS = {
  name: "minmax(0, min(29%, 34ch))",
  kind: "minmax(0, min(19%, 21ch))",
  published: "minmax(0, min(18%, 18ch))",
  changes: "minmax(0, min(12%, 10ch))",
  line: "minmax(0, 5fr)",
  links: "minmax(0, 1fr)",
  artists: "minmax(0, 3fr)",
  album: "minmax(0, 3fr)",
};

// The track rows: the track, its artists and its album, each a wide column. The artist rows keep the four columns of
// the other bands (two of them empty), so each row's rule runs across the whole sheet.
const TRACK_COLUMNS = ["name", "artists", "album"];
const ARTIST_COLUMNS = ["name", "kind", "line", "links"];
const READING_COLUMNS = ["name", "kind", "line", "links"];
const MAXIMUM_READING_LINE_LENGTH = 140;

// A row says what it is and how it stands.
const CONTRIBUTION_LABELS = {
  pull: { open: "Open pull request", merged: "Merged pull request", closed: "Closed pull request" },
  issue: { open: "Open issue", closed: "Closed issue" },
};

const CHECKED_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function replaceHtmlEntity(character) {
  return HTML_ENTITIES[character];
}

function encodeEntities(value) {
  return String(value ?? "").replace(/[&<>"']/g, replaceHtmlEntity);
}

// The page writes the straight apostrophe. In this typeface the curly one reads as a backtick (the owner, L-2550).
export function escapeHtml(text) {
  return encodeEntities(String(text ?? "").replaceAll("\u2019", "'"));
}

// A pull request title writes code between backticks (L-2560). The marks go on after the escape, so a title adds no other markup.
function renderCodeMarks(html) {
  return html.replace(/`([^`]+)`/g, "<code>$1</code>");
}

function validateExternalUrl(url) {
  const value = String(url ?? "");
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`Expected an HTTP(S) URL: ${value}`);
  }
  return encodeEntities(value);
}

function renderExternalLink(url, innerHtml, ariaLabel) {
  const safeUrl = validateExternalUrl(url);
  const labelAttribute = ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : "";
  return `<a target="_blank" rel="noopener noreferrer" aria-describedby="new-tab-note" href="${safeUrl}"${labelAttribute}>${innerHtml}</a>`;
}

function columnTemplate(columns, widths = {}) {
  return columns
    .map(function lookupColumnWidth(column) {
      if (!Object.hasOwn(COLUMN_WIDTHS, column)) {
        throw new Error(`Unknown register column "${column}"`);
      }
      return widths[column] ?? COLUMN_WIDTHS[column];
    })
    .join(" ");
}

function renderList(columns, rowsHtml, widths) {
  if (!rowsHtml.length) {
    return "";
  }
  return `<ul class="register-list" role="list" style="--register-columns: ${columnTemplate(columns, widths)}">${rowsHtml.join("\n")}</ul>`;
}

function renderRowCells(columns, cells) {
  const renderedCells = columns
    .map(function renderCell(column) {
      return `<span class="register-cell register-cell-${column}">${cells[column] ?? ""}</span>`;
    })
    .join("");
  return `<li class="register-row">${renderedCells}</li>`;
}

function formatPullKind({ type = "pull", state, reviews }) {
  const stateLabel = CONTRIBUTION_LABELS[type]?.[String(state ?? "").toLowerCase()];
  if (!stateLabel) {
    throw new Error(`Unknown ${type} state "${state}"`);
  }
  const reviewCount = Number(reviews ?? 0);
  if (reviewCount <= 0) {
    return stateLabel;
  }
  // The count and its word stay on one line, so a narrow column breaks after the comma.
  const suffix = reviewCount === 1 ? "1\u00a0review" : `${reviewCount}\u00a0reviews`;
  return `${stateLabel}, ${suffix}`;
}

function renderPullRow(pull) {
  const repository = String(pull.repository ?? "");
  const pullHeading = `${repository} #${pull.number}`;
  const projectUrl = pull.repositoryUrl ?? `https://github.com/${repository}`;
  const cells = {
    name: `<strong>${renderExternalLink(pull.url, escapeHtml(pullHeading))}</strong>`,
    kind: escapeHtml(formatPullKind(pull)),
    line: renderCodeMarks(escapeHtml(pull.title ?? "")),
    links: renderExternalLink(projectUrl, "Project", `Project: ${repository}`),
  };
  return renderRowCells(["name", "kind", "line", "links"], cells);
}

export function renderPulls(pulls, checkedAt) {
  const rowsHtml = pulls.map(renderPullRow);
  // A repository's full name and its number stay on one line.
  const widths = { name: "minmax(0, min(29%, 40ch))", kind: "minmax(0, min(25%, 31ch))" };
  const listHtml = renderList(["name", "kind", "line", "links"], rowsHtml, widths);
  const footerHtml = `<div class="band register-empty"><p>Issues and pull requests on other people's projects. Checked ${escapeHtml(checkedAt)}.</p></div>`;
  return listHtml ? `${listHtml}\n${footerHtml}` : footerHtml;
}

function resolveEntityUrl(item) {
  return item?.url ?? item?.href ?? item?.external_urls?.spotify ?? "";
}

function extractSpotifyIdentifier(item) {
  if (item?.id) {
    return String(item.id);
  }
  const uriMatch = /^spotify:artist:([A-Za-z0-9]+)$/.exec(String(item?.uri ?? ""));
  if (uriMatch) {
    return uriMatch[1];
  }
  const urlMatch = /\/artist\/([A-Za-z0-9]+)(?:[/?#]|$)/.exec(String(resolveEntityUrl(item)));
  return urlMatch ? urlMatch[1] : "";
}

function isHiddenArtist(artist, hiddenSet) {
  if (!hiddenSet.size) {
    return false;
  }
  const identifier = extractSpotifyIdentifier(artist);
  if (identifier && hiddenSet.has(identifier)) {
    return true;
  }
  return Boolean(artist?.name && hiddenSet.has(String(artist.name)));
}

function renderTrackArtistLink(artist) {
  return renderExternalLink(resolveEntityUrl(artist), escapeHtml(artist.name ?? ""));
}

function renderTrackRow(rawTrack) {
  const track = rawTrack?.track ?? rawTrack;
  const trackName = track?.name ?? track?.title ?? "";
  const trackUrl = resolveEntityUrl(track);
  const artistLinks = (track?.artists ?? []).map(renderTrackArtistLink).join(", ");
  const albumObject = typeof track?.album === "object" && track?.album !== null ? track.album : null;
  const albumName = albumObject ? (albumObject.name ?? albumObject.title ?? "") : String(track?.album ?? "");
  const albumUrl = albumObject ? resolveEntityUrl(albumObject) : String(track?.albumUrl ?? "");
  const cells = {
    name: `<strong>${renderExternalLink(trackUrl, escapeHtml(trackName))}</strong>`,
    artists: artistLinks,
    album: renderExternalLink(albumUrl, escapeHtml(albumName)),
  };
  return renderRowCells(TRACK_COLUMNS, cells);
}

function renderArtistRow(artist, index) {
  const artistName = artist?.name ?? artist?.title ?? "";
  const artistUrl = resolveEntityUrl(artist);
  const cells = {
    name: `<strong>${renderExternalLink(artistUrl, escapeHtml(artistName))}</strong>`,
    kind: `No. ${index + 1}`,
  };
  return renderRowCells(ARTIST_COLUMNS, cells);
}

export function renderListening({ tracks, artists, hiddenArtists = [] }, checkedAt) {
  const hiddenSet = new Set(hiddenArtists.map(String));
  const visibleTracks = (tracks ?? []).filter(function keepVisibleTrack(rawTrack) {
    const track = rawTrack?.track ?? rawTrack;
    const trackArtists = [...(track?.artists ?? []), ...(track?.album?.artists ?? [])];
    return !trackArtists.some(function checkTrackArtist(artist) {
      return isHiddenArtist(artist, hiddenSet);
    });
  });
  const visibleArtists = (artists ?? []).filter(function keepVisibleArtist(artist) {
    return !isHiddenArtist(artist, hiddenSet);
  });
  const tracksHeader = `<div class="band register-empty"><p>Lately</p></div>`;
  const tracksList = renderList(TRACK_COLUMNS, visibleTracks.map(renderTrackRow));
  const artistsHeader = `<div class="band register-empty"><p>Most played, last four weeks</p></div>`;
  const artistsList = renderList(ARTIST_COLUMNS, visibleArtists.map(renderArtistRow));
  // Spotify's design guidelines: attribute its content with the full logo, at least 70 px wide. The logo is served
  // from the home itself (spotify-logo.svg), so the page loads nothing from another site.
  const spotifyLogo = `<img class="listening-logo" src="spotify-logo.svg" alt="Spotify" width="80" height="22">`;
  const spotifyLink = renderExternalLink("https://open.spotify.com", spotifyLogo);
  const creditHtml = `<div class="band register-empty listening-credit"><p>Data from ${spotifyLink}. Checked ${escapeHtml(checkedAt)}.</p></div>`;
  return [tracksHeader, tracksList, artistsHeader, artistsList, creditHtml].filter(Boolean).join("\n");
}

function shouldIncludeReadingBlock(block) {
  if (!block || typeof block !== "object") {
    return false;
  }
  const blockType = String(block.type ?? "").trim();
  const baseType = String(block.base_type ?? "").trim();
  if (blockType.toLowerCase() === "channel" || baseType.toLowerCase() === "channel") {
    return false;
  }
  if (blockType.toLowerCase() === "image" || blockType.toLowerCase() === "attachment") {
    const sourceUrl = String(block.source?.url ?? "").trim();
    const title = String(block.title ?? "").trim();
    if (!sourceUrl && !title) {
      return false;
    }
  }
  return true;
}

function resolveReadingBlockUrl(block) {
  const sourceUrl = String(block?.source?.url ?? "").trim();
  if (sourceUrl) {
    return sourceUrl;
  }
  const identifier = String(block?.id ?? "").trim();
  if (!identifier) {
    throw new Error("Are.na block is missing both source.url and id");
  }
  return `https://www.are.na/block/${encodeURIComponent(identifier)}`;
}

function resolveReadingBlockTitle(block, blockUrl) {
  const title = String(block?.title ?? "").trim();
  if (title) {
    return title;
  }
  const sourceTitle = String(block?.source?.title ?? "").trim();
  if (sourceTitle) {
    return sourceTitle;
  }
  return new URL(blockUrl).hostname;
}

function resolveReadingBlockKind(block) {
  if (!block?.source) {
    return "Are.na";
  }
  const providerName = String(block.source.provider?.name ?? "").trim();
  if (providerName) {
    return providerName.replace(/^www\./i, "");
  }
  const sourceUrl = String(block.source.url ?? "").trim();
  if (sourceUrl) {
    return new URL(sourceUrl).hostname.replace(/^www\./i, "");
  }
  return "Are.na";
}

function stripMarkdownMarks(markdown) {
  return String(markdown ?? "")
    .replace(/^\s*(?:#{1,6}\s+|(?:>\s?)+|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()]*\))+\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^()\s]|\([^()]*\))+\)/g, "$1")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
    .replace(/___([^_]+)___/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1");
}

function trimTextLine(line) {
  return line.trim();
}

function extractFirstDescriptionParagraph(description) {
  if (!description) {
    return "";
  }
  if (typeof description === "object" && typeof description.plain === "string" && description.plain.trim()) {
    const firstPlainLine = description.plain.split(/\r?\n/).map(trimTextLine).find(Boolean) ?? "";
    return firstPlainLine.replace(/\s+/g, " ").trim();
  }
  const markdownSource = typeof description === "string"
    ? description
    : typeof description.markdown === "string"
      ? description.markdown
      : "";
  if (!markdownSource.trim()) {
    return "";
  }
  const stripped = stripMarkdownMarks(markdownSource).trim();
  if (!stripped) {
    return "";
  }
  return stripped.split(/\r?\n\s*\r?\n|  \r?\n/)[0].replace(/\s+/g, " ").trim();
}

function truncateReadingSentence(sentence) {
  if (sentence.length <= MAXIMUM_READING_LINE_LENGTH) {
    return sentence;
  }
  const limit = MAXIMUM_READING_LINE_LENGTH - 1;
  const candidate = sentence.slice(0, limit);
  const nextCharacter = sentence[limit] ?? "";
  const lastSpaceIndex = candidate.lastIndexOf(" ");
  const cutText = !/\s/.test(nextCharacter) && lastSpaceIndex >= 80
    ? candidate.slice(0, lastSpaceIndex)
    : candidate;
  return `${cutText.replace(/[\s,;:.!?]+$/, "")}…`;
}

function formatReadingLine(description) {
  const firstParagraph = extractFirstDescriptionParagraph(description);
  if (!firstParagraph) {
    return "";
  }
  const sentenceMatch = /^(.*?(?:(?<!\.)\.(?!\.)|[!?]+)[”"'’)\]]*)(?:\s|$)/.exec(firstParagraph);
  const firstSentence = sentenceMatch ? sentenceMatch[1].trim() : firstParagraph;
  return truncateReadingSentence(firstSentence);
}

function renderReadingRow(block) {
  const blockUrl = resolveReadingBlockUrl(block);
  const linkText = resolveReadingBlockTitle(block, blockUrl);
  const kindText = resolveReadingBlockKind(block);
  const lineText = formatReadingLine(block?.description);
  const cells = {
    name: `<strong>${renderExternalLink(blockUrl, escapeHtml(linkText))}</strong>`,
    kind: escapeHtml(kindText),
    line: escapeHtml(lineText),
    links: "",
  };
  return renderRowCells(READING_COLUMNS, cells);
}

function resolveReadingChannelUrl(channel) {
  const accountSlug = String(
    channel?.owner?.slug ?? channel?.user?.slug ?? channel?.userSlug ?? "",
  ).trim();
  const channelSlug = String(channel?.slug ?? "").trim();
  if (accountSlug && channelSlug) {
    return `https://www.are.na/${encodeURIComponent(accountSlug)}/${encodeURIComponent(channelSlug)}`;
  }
  return String(channel?.url ?? "").trim();
}

export function renderReading({ blocks, channel }, checkedAt) {
  const visibleBlocks = (blocks ?? []).filter(shouldIncludeReadingBlock);
  const rowsHtml = visibleBlocks.map(renderReadingRow);
  const listHtml = renderList(READING_COLUMNS, rowsHtml);
  const channelUrl = resolveReadingChannelUrl(channel);
  const channelTitle = String(channel?.title ?? channel?.slug ?? "").trim();
  const channelLink = renderExternalLink(channelUrl, escapeHtml(channelTitle));
  const footerHtml = `<div class="band register-empty"><p>From the channel ${channelLink} on Are.na. Checked ${escapeHtml(checkedAt)}.</p></div>`;
  return listHtml ? `${listHtml}\n${footerHtml}` : footerHtml;
}

export function formatChecked(date) {
  const instance = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(instance.getTime())) {
    throw new Error("Invalid date passed to formatChecked");
  }
  return CHECKED_FORMATTER.format(instance);
}

export function fillSlot(html, name, inner) {
  const source = String(html ?? "");
  const startMarker = `<!-- live:${name} -->`;
  const endMarker = `<!-- /live:${name} -->`;
  const firstStart = source.indexOf(startMarker);
  const firstEnd = source.indexOf(endMarker);
  if (firstStart === -1 || firstEnd === -1) {
    throw new Error(`Missing marker for live slot "${name}"`);
  }
  if (source.indexOf(startMarker, firstStart + startMarker.length) !== -1) {
    throw new Error(`Duplicate start marker for live slot "${name}"`);
  }
  if (source.indexOf(endMarker, firstEnd + endMarker.length) !== -1) {
    throw new Error(`Duplicate end marker for live slot "${name}"`);
  }
  const contentStart = firstStart + startMarker.length;
  if (firstEnd < contentStart) {
    throw new Error(`End marker precedes start marker for live slot "${name}"`);
  }
  return `${source.slice(0, contentStart)}${String(inner ?? "")}${source.slice(firstEnd)}`;
}
