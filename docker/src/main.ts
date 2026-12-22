/** Container entrypoint: `start` (default), `update`, or any other command. */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { errorMessage, hint, log, SetupError } from "./common.ts";
import { Database } from "./database.ts";
import { Instance, SHARED } from "./deploy.ts";
import { load, type Settings } from "./settings.ts";
import * as txadmin from "./txadmin.ts";

const SERVER_DATA = "/server-data";
const TX_DATA = "/txData";
const CACHE = "/cache";
const HOME = "/home/node";
const RUN_SCRIPT = "/opt/cfx-server/run.sh";
const IMAGE_INFO = "/opt/cfx-server/image-info";
const SECRETS = new Set(["CFX_LICENSE_KEY", "MYSQL_PASSWORD", "POSTGRES_PASSWORD"]);

/** Replaces this process, so nothing of the installer stays in memory. */
function execute(file: string, args: string[], env: NodeJS.ProcessEnv): never {
  const defined = Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return process.execve!(file, args, Object.fromEntries(defined));
}

/** The owner of server-data on the host, so files stay editable there. PUID and PGID override it. */
function userId(name: "PUID" | "PGID", owner: number): number {
  const value = process.env[name] || String(owner || 1000);
  if (!/^\d+$/.test(value)) throw new SetupError("PUID and PGID must be numbers.");
  return Number(value);
}

/** Creates the folders and gives up root rights. Does nothing if the container is not root. */
async function becomeUser(folders: string[], shared: string): Promise<void> {
  if (process.getuid!() !== 0) return;
  const owner = await fs.stat(SERVER_DATA);
  const uid = userId("PUID", owner.uid);
  const gid = userId("PGID", owner.gid);

  if (owner.uid !== uid) await fs.chown(SERVER_DATA, uid, gid);
  if (!existsSync(shared)) {
    // An existing folder holds the user's own files, so its owner is never changed.
    await fs.mkdir(shared, { recursive: true });
    for (const folder of [path.dirname(shared), shared]) await fs.chown(folder, uid, gid);
  }
  for (const folder of [...folders, HOME]) {
    await fs.mkdir(folder, { recursive: true });
    if ((await fs.stat(folder)).uid === uid) continue;
    await fs.chown(folder, uid, gid);
    for (const name of await fs.readdir(folder, { recursive: true })) await fs.lchown(path.join(folder, name), uid, gid);
  }
  process.setgroups!([]);
  process.setgid!(gid);
  process.setuid!(uid);
  process.env.HOME = HOME;
}

/** Own resources often belong to another user, for example root on a server. */
async function warnIfUnreadable(shared: string): Promise<void> {
  try {
    const folders = (await fs.readdir(shared)).map((name) => path.join(shared, name));
    for (const file of [shared, ...folders]) await fs.access(file, fs.constants.R_OK);
  } catch (error) {
    log(`WARNING: The server cannot read all of your own resources: ${errorMessage(error)}`);
    log(hint("Run this on the host: chmod -R a+rX server-data/resources", "Run this in the pod: chmod -R a+rX /server-data/resources"));
  }
}

async function link(file: string, target: string): Promise<void> {
  if (!lstatSync(file, { throwIfNoEntry: false })) await fs.symlink(target, file);
}

/** Returns the server build. Fails if the settings and the built image do not match. */
function checkImage(settings: Settings): string {
  const [edition, build = "unknown"] = readFileSync(IMAGE_INFO, "utf8").trim().split(" ");
  if (edition !== settings.edition) {
    throw new SetupError(
      `This image contains GTA V ${edition}, but GAME_EDITION is ${settings.edition}. ` +
        hint("Run: docker compose up -d --build", `Use an image that was built for ${settings.edition}.`),
    );
  }
  return build;
}

function serverEnvironment(settings: Settings, txData: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRETS.has(name)));
  if (!env.TXHOST_TXA_URL) delete env.TXHOST_TXA_URL;
  return {
    ...env,
    TXHOST_DATA_PATH: txData,
    TXHOST_TXA_PORT: "40120",
    MYSQL_CONNECTION_STRING: settings.mysqlUrl,
    DATABASE_URL: settings.postgresUrl,
  };
}

/** The plain server also starts without a database, so problems are only reported. */
async function createDatabase(settings: Settings): Promise<void> {
  const database = new Database(settings.mysql);
  try {
    await database.wait();
    await database.create();
    log(`Database for your own resources: ${settings.mysql.name}`);
  } catch (error) {
    log(`WARNING: The server starts without a database. ${errorMessage(error)}`);
  }
}

async function main(args: string[]): Promise<void> {
  const command = args[0] ?? "start";
  if (command !== "start" && command !== "update") {
    execute("/bin/sh", ["sh", "-c", 'exec "$@"', "sh", ...args], process.env);
  }

  process.umask(0o022);
  const settings = load(process.env);
  const build = checkImage(settings);
  log(`GTA V ${settings.edition}, server build ${build}, framework: ${settings.framework}`);
  if (settings.frameworkIgnored) log("FRAMEWORK is ignored: GTA V Enhanced always starts the plain server.");

  const folder = path.join(SERVER_DATA, settings.instance);
  const txData = path.join(TX_DATA, settings.instance);
  const cache = path.join(CACHE, settings.instance);
  const managed = [folder, path.join(SERVER_DATA, ".staging"), path.join(SERVER_DATA, "backups"), txData, cache];
  const shared = path.join(SERVER_DATA, "resources", SHARED);
  await becomeUser(managed, shared);

  const database = settings.needsDatabase ? new Database(settings.mysql) : undefined;
  await database?.wait();
  const instance = new Instance(settings, SERVER_DATA, database);
  if (command === "update") return instance.update();

  if (settings.createDatabase) await createDatabase(settings);
  await instance.deploy();
  await warnIfUnreadable(shared);
  await instance.linkShared();
  await link(path.join(folder, "cache"), cache);
  txadmin.writeDockerCfg(folder, settings);
  txadmin.configure(txData, folder, settings);
  if (!txadmin.hasLicense(folder)) {
    log(
      "No license key yet. Get one from https://portal.cfx.re, then " +
        hint("set CFX_LICENSE_KEY in .env and run docker compose up -d", "set license.key for this server and run helm upgrade"),
    );
  }
  process.chdir(folder);
  execute("/bin/bash", ["bash", RUN_SCRIPT], serverEnvironment(settings, txData));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  log(`ERROR: ${error instanceof SetupError || !(error instanceof Error) ? errorMessage(error) : error.stack}`);
  process.exit(1);
}
