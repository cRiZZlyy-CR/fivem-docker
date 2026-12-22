/** Turns the container environment into validated settings. */

import { SetupError } from "./common.ts";

const GITHUB = "https://raw.githubusercontent.com";
const RECIPES = {
  legacy: `${GITHUB}/citizenfx/txAdmin-recipes/main/default-fivem/recipe.yaml`,
  "legacy-qbox": `${GITHUB}/Qbox-project/txAdminRecipe/main/qbox.yaml`,
  "legacy-esx": `${GITHUB}/esx-framework/esx-recipes/legacy/recipe.yaml`,
  enhanced: `${GITHUB}/citizenfx/txAdmin-recipes/main/default-fivem-enhanced/recipe.yaml`,
} as const;

const EDITIONS = ["legacy", "enhanced"] as const;
const FRAMEWORKS = ["none", "qbox", "esx"] as const;

export type Environment = Record<string, string | undefined>;
export type Edition = (typeof EDITIONS)[number];
export type Framework = (typeof FRAMEWORKS)[number];
export type InstanceName = keyof typeof RECIPES;

export interface DatabaseSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  name: string;
}

export interface Settings {
  edition: Edition;
  framework: Framework;
  frameworkIgnored: boolean;
  /** Folder and txAdmin profile, for example `legacy-qbox`. */
  instance: InstanceName;
  recipeUrl: string;
  needsDatabase: boolean;
  /** Create a database for the user's own resources, although the plain server does not need one. */
  createDatabase: boolean;
  licenseKey: string;
  gamePort: number;
  /** Name of the server in a new txAdmin. */
  serverName: string;
  /** File with more lines for docker.cfg, for example from a Kubernetes ConfigMap. Empty if there is none. */
  extraConfig: string;
  mysql: DatabaseSettings;
  mysqlUrl: string;
  postgresUrl: string;
}

function choice<const T extends string>(env: Environment, name: string, fallback: T, allowed: readonly T[]): T {
  const value = env[name]?.trim().toLowerCase() || fallback;
  const match = allowed.find((option) => option === value);
  if (!match) throw new SetupError(`${name} must be one of: ${allowed.join(", ")}. Found '${value}'.`);
  return match;
}

function database(env: Environment, prefix: "MYSQL" | "POSTGRES", host: string, port: number, name: string): DatabaseSettings {
  const address = (env[`${prefix}_HOST`]?.trim() || host).split(":");
  if (address.length === 2) {
    if (!/^\d+$/.test(address[1]!)) throw new SetupError(`${prefix}_HOST has an invalid port: '${address[1]}'.`);
    port = Number(address.pop());
  }
  return {
    host: address.join(":"),
    port,
    user: env[`${prefix}_USER`]?.trim() || "fivem",
    password: env[`${prefix}_PASSWORD`] ?? "",
    name,
  };
}

function connectionUrl(scheme: string, db: DatabaseSettings): string {
  const login = `${encodeURIComponent(db.user)}:${encodeURIComponent(db.password)}`;
  return `${scheme}://${login}@${db.host}:${db.port}/${encodeURIComponent(db.name)}`;
}

export function load(env: Environment): Settings {
  const edition = choice(env, "GAME_EDITION", "legacy", EDITIONS);
  const requested = choice(env, "FRAMEWORK", "none", FRAMEWORKS);

  const licenseKey = env.CFX_LICENSE_KEY?.trim() ?? "";
  if (!/^\w*$/.test(licenseKey)) {
    throw new SetupError("CFX_LICENSE_KEY is not a valid key. Copy it again from https://portal.cfx.re");
  }
  const gamePort = Number(env.GAME_PORT?.trim() || 30120);
  if (!Number.isInteger(gamePort) || gamePort < 1 || gamePort > 65535 || (gamePort >= 40120 && gamePort <= 40150)) {
    throw new SetupError("GAME_PORT must be a port number outside 40120-40150, which txAdmin reserves for itself.");
  }
  let mysqlName = env.MYSQL_DB?.trim() || "fivem";
  if (!/^\w+$/.test(mysqlName)) {
    throw new SetupError("MYSQL_DB may only contain letters, digits, and underscores.");
  }

  let framework = requested;
  let instance: InstanceName = edition;
  if (edition === "enhanced") {
    framework = "none";
  } else if (framework !== "none") {
    instance = `${edition}-${framework}`;
    mysqlName += `_${framework}`;
  }

  const mysql = database(env, "MYSQL", "mariadb", 3306, mysqlName);
  const postgres = database(env, "POSTGRES", "postgres", 5432, env.POSTGRES_DB?.trim() || "fivem");
  return {
    edition,
    framework,
    frameworkIgnored: framework !== requested,
    instance,
    recipeUrl: RECIPES[instance],
    needsDatabase: framework !== "none",
    createDatabase: framework === "none" && env.CREATE_DATABASE === "true" && mysql.password !== "",
    licenseKey,
    gamePort,
    serverName: env.SERVER_NAME?.trim() || instance,
    extraConfig: env.EXTRA_CFG?.trim() ?? "",
    mysql,
    mysqlUrl: `${connectionUrl("mysql", mysql)}?charset=utf8mb4`,
    postgresUrl: connectionUrl("postgresql", postgres),
  };
}
