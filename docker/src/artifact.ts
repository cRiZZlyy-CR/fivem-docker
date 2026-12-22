/** Finds the download URL of a server build. Runs while the image is built, without other modules. */

const DOWNLOAD_PAGE = "https://docs.fivem.net/docs/server-download/";
const LEGACY_ARCHIVE = "https://runtime.fivem.net/artifacts/fivem/build_proot_linux/master/";

export interface Artifact {
  build: string;
  url: string;
}

interface Channel {
  linux?: { subtitle?: string; downloadURL?: string }[];
}

type Listing = Channel & { recommended?: Channel; latest?: Channel };

export class ArtifactError extends Error {}

async function httpGet(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new ArtifactError(`${url} answered with status ${response.status}`);
  return response.text();
}

/** Cuts out the JSON object that starts at `start`. */
function objectAt(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/** Reads one list from the JSON that the download page embeds. */
function readListing(page: string, edition: string): Listing {
  for (const match of page.matchAll(new RegExp(`"${edition}":(?=\\{)`, "g"))) {
    try {
      const value = JSON.parse(objectAt(page, match.index + match[0].length) ?? "") as Listing;
      if (value.linux || value.recommended) return value;
    } catch {
      // Not the list, for example a menu entry with the same name.
    }
  }
  throw new ArtifactError(
    `${DOWNLOAD_PAGE} no longer lists ${edition} builds in the expected format. ` +
      "Copy the Linux download link from that page into FXSERVER_BUILD.",
  );
}

/** Newest build first. */
function builds(channel: Channel = {}): Artifact[] {
  return (channel.linux ?? [])
    .map((entry) => ({ build: /\d+/.exec(entry.subtitle ?? "")?.[0] ?? "", url: entry.downloadURL ?? "" }))
    .filter((artifact) => artifact.build && artifact.url.startsWith("https://"))
    .sort((a, b) => Number(b.build) - Number(a.build));
}

export async function resolve(edition: string, build: string, get = httpGet): Promise<Artifact> {
  edition = edition.trim().toLowerCase();
  build = build.trim() || "recommended";
  if (edition !== "legacy" && edition !== "enhanced") {
    throw new ArtifactError(`GAME_EDITION must be legacy or enhanced, not '${edition}'.`);
  }
  if (build.startsWith("https://")) return { build: "custom", url: build };
  if (/^\d+-[0-9a-f]{40}$/.test(build)) {
    if (edition === "enhanced") {
      throw new ArtifactError("Builds in the form number-hash exist only for GAME_EDITION=legacy.");
    }
    return { build: build.split("-")[0]!, url: `${LEGACY_ARCHIVE}${build}/fx.tar.xz` };
  }
  if (!/^(recommended|latest|\d+)$/.test(build)) {
    throw new ArtifactError(`FXSERVER_BUILD must be recommended, latest, a build number, or a URL, not '${build}'.`);
  }

  const listing = readListing(await get(DOWNLOAD_PAGE), edition);
  // Enhanced has a single list without a recommended branch.
  const recommended = builds(edition === "enhanced" ? listing : listing.recommended);
  const latest = builds(edition === "enhanced" ? listing : listing.latest);

  let found: Artifact | undefined;
  if (build === "recommended") found = recommended[0];
  else if (build === "latest") found = latest[0];
  else found = [...recommended, ...latest].find((artifact) => artifact.build === build);
  if (!found) throw new ArtifactError(`No ${edition} build '${build}' for Linux on ${DOWNLOAD_PAGE}`);
  return found;
}

if (import.meta.main) {
  try {
    const { build, url } = await resolve(process.env.GAME_EDITION ?? "", process.env.FXSERVER_BUILD ?? "");
    console.log(`${build} ${url}`);
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
