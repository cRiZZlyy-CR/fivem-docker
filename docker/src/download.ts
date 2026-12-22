/** Parallel downloads with retries. */

import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { createLimiter, errorMessage, SetupError } from "./common.ts";

const ATTEMPTS = 5;
const STALL_MS = 60_000;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export interface Download {
  path: string;
  /** Release tag, if the URL redirected to a GitHub release. */
  release: string;
}

export interface DownloadSource {
  /** Starts a download in the background. */
  request(url: string): void;
  get(url: string): Promise<Download>;
  close(): Promise<void>;
}

class PermanentError extends Error {}

/** Follows redirects itself, because the release tag is only visible on the way. */
async function open(url: string, signal: AbortSignal): Promise<{ response: Response; release: string }> {
  let release = "";
  for (let hop = 0; hop < 10; hop++) {
    const response = await fetch(url, { redirect: "manual", signal });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url).href;
      release = /\/releases\/download\/([^/]+)\//.exec(url)?.[1] ?? release;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      const message = `status ${response.status}`;
      throw RETRY_STATUS.has(response.status) ? new Error(message) : new PermanentError(message);
    }
    return { response, release };
  }
  throw new PermanentError("too many redirects");
}

async function fetchOnce(url: string, target: string, closed: AbortSignal): Promise<Download> {
  const stalled = new AbortController();
  const timer = setTimeout(() => stalled.abort(new Error("no data for 60 seconds")), STALL_MS);
  try {
    const { response, release } = await open(url, AbortSignal.any([closed, stalled.signal]));
    if (!response.body) throw new Error("empty response");
    await pipeline(
      Readable.fromWeb(response.body),
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          timer.refresh();
          yield chunk;
        }
      },
      createWriteStream(target),
    );
    return { path: target, release };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFile(url: string, target: string, closed: AbortSignal): Promise<Download> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchOnce(url, target, closed);
    } catch (error) {
      if (error instanceof PermanentError || closed.aborted || attempt === ATTEMPTS) {
        throw new SetupError(`Download failed: ${url} (${errorMessage(error)})`);
      }
      await sleep(2 ** attempt * 1000, undefined, { signal: closed });
    }
  }
}

/** Fetches each URL once into a temporary folder that `close` removes. */
export class Downloads implements DownloadSource {
  private readonly jobs = new Map<string, Promise<Download>>();
  private readonly limit = createLimiter(6);
  private readonly closed = new AbortController();
  private readonly folder = fs.mkdtemp(path.join(os.tmpdir(), "fxdocker-dl-"));

  request(url: string): void {
    if (this.jobs.has(url)) return;
    const name = String(this.jobs.size);
    const job = this.limit(async () => {
      this.closed.signal.throwIfAborted();
      return fetchFile(url, path.join(await this.folder, name), this.closed.signal);
    });
    job.catch(() => {}); // Reported by get(), which may be called much later.
    this.jobs.set(url, job);
  }

  get(url: string): Promise<Download> {
    this.request(url);
    return this.jobs.get(url)!;
  }

  async close(): Promise<void> {
    this.closed.abort();
    await Promise.allSettled(this.jobs.values());
    await fs.rm(await this.folder, { recursive: true, force: true });
  }
}
