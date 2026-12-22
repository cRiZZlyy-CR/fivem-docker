/** First deployment and updates of a server instance. */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { createLimiter, errorMessage, hint, log, SetupError } from "./common.ts";
import type { FrameworkDatabase } from "./database.ts";
import { Downloads, type DownloadSource } from "./download.ts";
import { parse, Runner, type SqlScript } from "./recipe.ts";
import type { Settings } from "./settings.ts";

/** Resources of the user, shared by all instances. Never touched here. */
export const SHARED = "[local]";

const PLACEHOLDER = ".gitkeep";
const STATE_FILE = ".deploy.json";
const UPSTREAM_FOLDER = ".upstream";
const CONFIG_VALUES = {
  svLicense: "see docker.cfg",
  dbConnectionString: "see docker.cfg",
  maxClients: "48",
  // Placed here because every official server.cfg has this line before the first resource starts.
  serverEndpoints: "exec docker.cfg # ports, license key, and database, written on every start",
  addPrincipalsMaster: "# add_principal identifier.fivem:0000000 group.admin",
};

/** A finished recipe run that is not in use yet. */
interface Build {
  folder: string;
  sources: Record<string, string>;
  sql: SqlScript[];
}

interface State {
  recipe: string;
  installedAt: string;
  folders: string[];
  sources: Record<string, string>;
}

export class Instance {
  readonly folder: string;
  readonly staging: string;
  readonly importMarker: string;
  private readonly stateFile: string;
  private readonly settings: Settings;
  private readonly data: string;
  private readonly database: FrameworkDatabase | undefined;
  private readonly openDownloads: () => DownloadSource;

  constructor(settings: Settings, data: string, database?: FrameworkDatabase, openDownloads = (): DownloadSource => new Downloads()) {
    this.settings = settings;
    this.data = data;
    this.database = database;
    this.openDownloads = openDownloads;
    this.folder = path.join(data, settings.instance);
    this.staging = path.join(data, ".staging", settings.instance);
    this.importMarker = path.join(data, ".staging", `${settings.instance}.importing`);
    this.stateFile = path.join(this.folder, STATE_FILE);
  }

  /** Installs the instance on its first start. Later starts never change its files. */
  async deploy(): Promise<void> {
    const { folder, settings } = this;
    if (await exists(this.stateFile)) {
      if (this.database && (await this.needsImport(this.database))) {
        log("The database is empty, so the framework tables are created again");
        await this.import(this.database, await storedSql(folder));
      }
      return;
    }
    if (await exists(path.join(folder, "server.cfg"))) {
      log(`${folder} already has a server.cfg. It is used as it is.`);
      return;
    }
    if ((await exists(folder)) && (await names(folder)).length > 0) {
      throw new SetupError(`${folder} is not empty but has no server.cfg. Move its content away and start again.`);
    }

    log(`First start of '${settings.instance}': installing the newest version`);
    // Checked first, so missing database rights show up before the long download.
    const importNeeded = this.database ? await this.needsImport(this.database) : false;
    await withTemporaryFolder(async (temporary) => {
      const build = await this.build(temporary);
      await this.writeState(build.folder, build);
      await this.toStaging(build.folder);
      if (this.database) {
        if (importNeeded) await this.import(this.database, build.sql);
        else log(`Database ${settings.mysql.name} already has tables. Your data is kept and no SQL is imported.`);
      }
      if (await exists(folder)) await fs.rmdir(folder);
      await rename(this.staging, folder);
      log(`Installed ${Object.keys(build.sources).length} upstream packages into ${folder}`);
    });
  }

  /** Replaces the framework resources with the newest upstream version. */
  async update(): Promise<void> {
    const { folder, settings } = this;
    if (!(await exists(this.stateFile))) {
      throw new SetupError(`'${settings.instance}' was not installed by fivem-docker, so there is nothing to update.`);
    }
    const old = JSON.parse(await fs.readFile(this.stateFile, "utf8")) as Partial<State>;

    log(`Updating '${settings.instance}' to the newest version`);
    await withTemporaryFolder(async (temporary) => {
      const build = await this.build(temporary);
      const sqlBefore = new Map((await storedSql(folder)).map((script) => [script.name, script.text]));
      const changedSql = build.sql.filter((script) => sqlBefore.get(script.name) !== script.text).map((script) => script.name);
      const configsBefore = await storedConfigs(folder);
      const changedConfigs = [...(await storedConfigs(build.folder))]
        .filter(([name, text]) => configsBefore.get(name) !== text)
        .map(([name]) => name);
      await this.toStaging(build.folder);

      const time = new Date().toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
      const backup = path.join(this.data, "backups", settings.instance, time);
      await fs.mkdir(path.join(backup, "resources"), { recursive: true });
      for (const name of await names(folder)) {
        if (name.endsWith(".cfg")) await fs.copyFile(path.join(folder, name), path.join(backup, name));
      }
      await this.database?.dump(path.join(backup, "database.sql"));
      await this.swapResources(old.folders ?? [], path.join(backup, "resources"));

      await fs.rm(path.join(folder, UPSTREAM_FOLDER), { recursive: true, force: true });
      await rename(path.join(this.staging, UPSTREAM_FOLDER), path.join(folder, UPSTREAM_FOLDER));
      await fs.rm(this.staging, { recursive: true });
      await this.writeState(folder, build);
      this.report(old.sources ?? {}, build.sources, backup, changedConfigs, changedSql);
    });
  }

  /** Makes the instance load the user's own resources from server-data/resources/[local]. */
  async linkShared(): Promise<void> {
    const link = path.join(this.folder, "resources", SHARED);
    const entry = await fs.lstat(link).catch(() => undefined);
    if (entry && !entry.isDirectory()) return;
    if (entry) {
      // Older versions installed the placeholder folder of the official recipe here.
      if ((await names(link)).some((name) => name !== PLACEHOLDER)) {
        log(`WARNING: ${link} is a folder of its own, so the resources in ${path.join(this.data, "resources", SHARED)} do not start.`);
        log("Move its content there, delete the folder, and start again.");
        return;
      }
      await fs.rm(link, { recursive: true });
    }
    await fs.symlink(`../../resources/${SHARED}`, link);
  }

  private async build(folder: string): Promise<Build> {
    const downloads = this.openDownloads();
    const runner = new Runner(folder, downloads);
    try {
      log(`Recipe: ${this.settings.recipeUrl}`);
      const recipe = await downloads.get(this.settings.recipeUrl);
      await runner.run(parse(await fs.readFile(recipe.path, "utf8")));
    } finally {
      await downloads.close();
    }

    const config = path.join(folder, "server.cfg");
    if (!(await exists(config)) || !(await exists(path.join(folder, "resources")))) {
      throw new SetupError("The recipe did not create a server.cfg and a resources folder.");
    }
    // The official recipe for the plain Legacy server has an empty one, which would block the user's folder.
    await fs.rm(path.join(folder, "resources", SHARED), { recursive: true, force: true });
    const upstream = path.join(folder, UPSTREAM_FOLDER);
    await fs.mkdir(path.join(upstream, "sql"), { recursive: true });
    for (const name of await names(folder)) {
      if (name.endsWith(".cfg")) await fs.copyFile(path.join(folder, name), path.join(upstream, name));
    }
    for (const [index, script] of runner.sql.entries()) {
      const number = String(index + 1).padStart(2, "0");
      await fs.writeFile(path.join(upstream, "sql", `${number}-${script.name}`), script.text);
    }

    Object.assign(runner.variables, CONFIG_VALUES);
    const text = runner.replaceVariables(await fs.readFile(config, "utf8"));
    if (!text.includes("exec docker.cfg")) {
      throw new SetupError("The upstream server.cfg changed its format: {{serverEndpoints}} is missing.");
    }
    await fs.writeFile(config, `${text}\n# Your own resources from server-data/resources/${SHARED}\nensure ${SHARED}\n`);
    return { folder, sources: runner.sources, sql: runner.sql };
  }

  private async toStaging(folder: string): Promise<void> {
    await fs.rm(this.staging, { recursive: true, force: true });
    log("Copying files to server-data");
    await copyTree(folder, this.staging);
  }

  private async needsImport(database: FrameworkDatabase): Promise<boolean> {
    await database.create();
    return (await exists(this.importMarker)) || (await database.isEmpty());
  }

  private async import(database: FrameworkDatabase, scripts: SqlScript[]): Promise<void> {
    const { name } = this.settings.mysql;
    if (await exists(this.importMarker)) {
      log(`The last import into ${name} was interrupted. Starting over with an empty database.`);
      await database.recreate();
    }
    await fs.writeFile(this.importMarker, "");
    for (const script of scripts) {
      log(`Importing ${script.name} into ${name}`);
      await database.importSql(script);
    }
    await fs.rm(this.importMarker);
  }

  private async swapResources(oldFolders: string[], backup: string): Promise<void> {
    const resources = path.join(this.folder, "resources");
    const newResources = path.join(this.staging, "resources");
    const newFolders = await names(newResources);
    const replaced = new Set([...oldFolders, ...newFolders]);
    replaced.delete(SHARED);
    const moves = [
      ...[...replaced].map((name) => [path.join(resources, name), path.join(backup, name)] as const),
      ...newFolders.map((name) => [path.join(newResources, name), path.join(resources, name)] as const),
    ];
    const done: (readonly [string, string])[] = [];
    try {
      for (const move of moves) {
        if (!(await exists(move[0]))) continue;
        await rename(...move);
        done.push(move);
      }
    } catch (error) {
      for (const [source, target] of done.reverse()) await rename(target, source);
      throw new SetupError(`The update failed and was undone: ${errorMessage(error)}`);
    }
  }

  private async writeState(folder: string, build: Build): Promise<void> {
    const state: State = {
      recipe: this.settings.recipeUrl,
      installedAt: new Date().toISOString(),
      folders: await names(path.join(build.folder, "resources")),
      sources: build.sources,
    };
    await fs.writeFile(path.join(folder, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
  }

  private report(
    before: Record<string, string>,
    after: Record<string, string>,
    backup: string,
    changedConfigs: string[],
    changedSql: string[],
  ): void {
    const packages = Object.entries(after);
    const changed = packages.filter(([name, version]) => before[name] !== version);
    for (const [name, version] of changed) {
      log(`  ${name}: ${(before[name] ?? "new").slice(0, 12)} -> ${version.slice(0, 12)}`);
    }
    log(`Update finished: ${changed.length} of ${packages.length} packages changed. Backup: ${backup}`);
    if (changedConfigs.length > 0) {
      log(`Upstream changed these config files: ${changedConfigs.join(", ")}`);
      log(`Yours were kept. Compare them with ${path.join(this.folder, UPSTREAM_FOLDER)}, new resources may need an ensure line.`);
    }
    if (changedSql.length > 0) {
      log(`Upstream changed these SQL files: ${changedSql.join(", ")}`);
      log(`SQL is never run again automatically. Compare them in ${path.join(this.folder, UPSTREAM_FOLDER, "sql")}.`);
    }
    log(`Restart the server to use the new version: ${hint("docker compose restart fxserver", `kubectl rollout restart statefulset/${this.settings.serverName}`)}`);
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}

async function names(folder: string): Promise<string[]> {
  return (await fs.readdir(folder)).sort();
}

/** The config files as upstream ships them, without the changes of the user. */
async function storedConfigs(folder: string): Promise<Map<string, string>> {
  const upstream = path.join(folder, UPSTREAM_FOLDER);
  const files = (await names(upstream)).filter((name) => name.endsWith(".cfg"));
  return new Map(await Promise.all(files.map(async (name) => [name, await fs.readFile(path.join(upstream, name), "utf8")] as const)));
}

/** The SQL files of the installed version, in their original order. */
async function storedSql(folder: string): Promise<SqlScript[]> {
  const sqlFolder = path.join(folder, UPSTREAM_FOLDER, "sql");
  const files = await names(sqlFolder);
  return Promise.all(files.map(async (file) => ({ name: file.slice(3), text: await fs.readFile(path.join(sqlFolder, file), "utf8") })));
}

async function withTemporaryFolder(job: (folder: string) => Promise<void>): Promise<void> {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "fxdocker-"));
  try {
    await job(folder);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

/** Copies in parallel: on Docker Desktop, thousands of small files are about 8 times faster. */
async function copyTree(source: string, target: string): Promise<void> {
  const limit = createLimiter(16);
  const entries = await fs.readdir(source, { recursive: true, withFileTypes: true });
  await fs.mkdir(target, { recursive: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await fs.mkdir(path.join(target, path.relative(source, entry.parentPath), entry.name), { recursive: true });
    }
  }
  await Promise.all(
    entries
      .filter((entry) => !entry.isDirectory())
      .map((entry) =>
        limit(() => {
          const file = path.join(entry.parentPath, entry.name);
          return fs.copyFile(file, path.join(target, path.relative(source, file)));
        }),
      ),
  );
}

/** Retries because virus scanners on Windows hosts briefly lock new files. */
async function rename(source: string, target: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!["EACCES", "EPERM", "EBUSY"].includes(code) || attempt === 5) throw error;
    }
    await sleep(1000);
  }
}
