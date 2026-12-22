/**
 * Runs a txAdmin recipe without the txAdmin wizard.
 *
 * Same actions and rules as txAdmin's own engine (core/deployer/recipeEngine.js), with two
 * differences: downloads run in parallel, and SQL is collected in `Runner.sql` instead of being
 * executed, so the database is only touched after everything else succeeded.
 */

import fs from "node:fs/promises";
import path from "node:path";

import { unzipSync } from "fflate";
import YAML from "yaml";

import { createLimiter, errorMessage, log, SetupError } from "./common.ts";
import type { DownloadSource } from "./download.ts";

export interface SqlScript {
  name: string;
  text: string;
}

export interface Task {
  action: string;
  [option: string]: unknown;
}

export interface Recipe {
  name?: string;
  author?: string;
  description?: string;
  variables?: Record<string, unknown>;
  tasks: Task[];
}

type Action = (runner: Runner, task: Task) => Promise<void>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isTrue = (value: unknown): boolean => value === true || value === "true";

function option(task: Task, name: string): string {
  const value = task[name];
  if (typeof value !== "string" || !value) throw new SetupError(`the option '${name}' is missing`);
  return value;
}

export function parse(text: string): Recipe {
  let recipe: unknown;
  try {
    recipe = YAML.parse(text);
  } catch (error) {
    throw new SetupError(`The recipe is not valid YAML: ${errorMessage(error)}`);
  }
  if (!isRecord(recipe) || !Array.isArray(recipe.tasks)) throw new SetupError("The recipe has no task list.");
  recipe.tasks.forEach((task: unknown, index) => {
    if (!isRecord(task) || typeof task.action !== "string" || !Object.hasOwn(ACTIONS, task.action)) {
      throw new SetupError(`Recipe task ${index + 1} is not supported: ${JSON.stringify(task)}`);
    }
  });
  return recipe as unknown as Recipe;
}

function githubArchive(task: Task): { repo: string; url: string } {
  const source = option(task, "src");
  const match = /^(?:https?:\/\/github\.com\/|@)?([\w.-]+)\/([\w.-]+)/.exec(source);
  if (!match) throw new SetupError(`'${source}' is not a GitHub repository`);
  const repo = `${match[1]}/${match[2]!.replace(/\.git$/, "")}`;
  // codeload has no API rate limit, unlike api.github.com (60 requests per hour).
  return { repo, url: `https://codeload.github.com/${repo}/zip/${task.ref || "HEAD"}` };
}

/** GitHub stores the commit hash as the comment at the end of the zip file. */
function zipComment(archive: Buffer): string {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  return end < 0 ? "" : archive.toString("latin1", end + 22);
}

/** Joins a relative path from a recipe or archive and refuses to leave `root`. */
function inside(root: string, value: string): string {
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (value.startsWith("/") || parts.some((part) => part === ".." || part.includes("\\"))) {
    throw new SetupError(`the path '${value}' is not allowed`);
  }
  return path.join(root, ...parts);
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}

export class Runner {
  readonly root: string;
  readonly downloads: DownloadSource;
  readonly variables: Record<string, unknown> = {};
  readonly sql: SqlScript[] = [];
  /** Repository or file URL, with the installed commit or release. */
  readonly sources: Record<string, string> = {};

  constructor(root: string, downloads: DownloadSource) {
    this.root = root;
    this.downloads = downloads;
  }

  async run(recipe: Recipe): Promise<void> {
    Object.assign(this.variables, recipe.variables, {
      recipeName: recipe.name ?? "",
      recipeAuthor: recipe.author ?? "",
      recipeDescription: recipe.description ?? "",
    });
    for (const task of recipe.tasks) {
      if (task.action === "download_github") this.downloads.request(githubArchive(task).url);
      if (task.action === "download_file") this.downloads.request(option(task, "url"));
    }
    for (const [index, task] of recipe.tasks.entries()) {
      const target = task.dest ?? task.path ?? task.file ?? "";
      log(`  ${index + 1}/${recipe.tasks.length} ${task.action} ${target}`.trimEnd());
      try {
        await ACTIONS[task.action]!(this, task);
      } catch (error) {
        throw new SetupError(`Recipe task ${index + 1} (${task.action}) failed: ${errorMessage(error)}`);
      }
    }
  }

  /** Path inside the server folder. The folder itself is only allowed with `allowRoot`. */
  path(value: string, allowRoot = false): string {
    const resolved = inside(this.root, value);
    if (resolved === path.normalize(this.root) && !allowRoot) throw new SetupError(`the path '${value}' is not allowed`);
    return resolved;
  }

  replaceVariables(text: string): string {
    for (const [name, value] of Object.entries(this.variables)) text = text.replaceAll(`{{${name}}}`, () => String(value));
    return text;
  }
}

type Files = Record<string, Uint8Array>;

/** Writes all files below `prefix` and returns how many there are. */
async function extract(files: Files, target: string, prefix = ""): Promise<number> {
  const limit = createLimiter(16);
  const entries = Object.entries(files).filter(([name]) => name.startsWith(prefix));
  await fs.mkdir(target, { recursive: true });
  await Promise.all(
    entries.map(([name, content]) =>
      limit(async () => {
        const file = inside(target, name.slice(prefix.length));
        if (name.endsWith("/")) {
          await fs.mkdir(file, { recursive: true });
        } else {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, content);
        }
      }),
    ),
  );
  return entries.length;
}

const ACTIONS: Record<string, Action> = {
  async download_github(runner, task) {
    const { repo, url } = githubArchive(task);
    const target = runner.path(option(task, "dest"));
    const archive = await fs.readFile((await runner.downloads.get(url)).path);
    runner.sources[repo] = zipComment(archive);
    const files = unzipSync(archive);
    const top = Object.keys(files)[0]?.split("/")[0]; // GitHub puts everything into one folder
    const folder = String(task.subpath ?? "").split("/").filter((part) => part && part !== ".");
    const count = await extract(files, target, [top, ...folder, ""].join("/"));
    if (count === 0) throw new SetupError(`${repo} has no folder '${folder.join("/")}'`);
  },

  async download_file(runner, task) {
    const url = option(task, "url");
    const target = runner.path(option(task, "path"));
    const download = await runner.downloads.get(url);
    runner.sources[url] = download.release;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(download.path, target);
  },

  async unzip(runner, task) {
    const files = unzipSync(await fs.readFile(runner.path(option(task, "src"))));
    await extract(files, runner.path(option(task, "dest"), true));
  },

  async remove_path(runner, task) {
    await fs.rm(runner.path(option(task, "path")), { recursive: true, force: true });
  },

  async ensure_dir(runner, task) {
    await fs.mkdir(runner.path(option(task, "path")), { recursive: true });
  },

  async move_path(runner, task) {
    const target = runner.path(option(task, "dest"));
    if (await exists(target)) {
      if (!isTrue(task.overwrite)) throw new SetupError(`'${task.dest}' already exists`);
      await fs.rm(target, { recursive: true });
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(runner.path(option(task, "src")), target);
  },

  async copy_path(runner, task) {
    const target = runner.path(option(task, "dest"), true);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(runner.path(option(task, "src"), true), target, { recursive: true, force: isTrue(task.overwrite) });
  },

  async write_file(runner, task) {
    const target = runner.path(option(task, "file"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, option(task, "data"), { flag: isTrue(task.append) ? "a" : "w" });
  },

  async replace_string(runner, task) {
    const mode = task.mode ?? "template";
    if (mode !== "template" && mode !== "literal" && mode !== "all_vars") throw new SetupError(`unknown mode '${mode}'`);
    for (const name of Array.isArray(task.file) ? task.file : [task.file]) {
      const target = runner.path(String(name));
      let text = await fs.readFile(target, "utf8");
      if (mode === "all_vars") {
        text = runner.replaceVariables(text);
      } else {
        const replacement = String(task.replace ?? "");
        const search = new RegExp(option(task, "search"), "g");
        text = text.replace(search, mode === "template" ? runner.replaceVariables(replacement) : replacement);
      }
      await fs.writeFile(target, text);
    }
  },

  async load_vars(runner, task) {
    Object.assign(runner.variables, JSON.parse(await fs.readFile(runner.path(option(task, "src")), "utf8")));
  },

  async query_database(runner, task) {
    if (task.file === undefined) {
      runner.sql.push({ name: `query-${runner.sql.length + 1}.sql`, text: option(task, "query") });
      return;
    }
    const file = runner.path(option(task, "file"));
    const text = (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "");
    runner.sql.push({ name: path.basename(file), text });
  },

  // deploy.ts connects to the database, and waste_time only protects the GitHub API limit.
  async connect_database() {},
  async waste_time() {},
};
