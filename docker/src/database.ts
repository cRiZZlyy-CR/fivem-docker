/** MariaDB/MySQL access through the command line client. */

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { errorMessage, hint, log, SetupError } from "./common.ts";
import type { DatabaseSettings } from "./settings.ts";
import type { SqlScript } from "./recipe.ts";

const WAIT_MS = 30_000;

export interface FrameworkDatabase {
  create(): Promise<void>;
  recreate(): Promise<void>;
  isEmpty(): Promise<boolean>;
  importSql(script: SqlScript): Promise<void>;
  dump(target: string): Promise<void>;
}

export class Database implements FrameworkDatabase {
  private readonly settings: DatabaseSettings;
  private readonly quotedName: string;

  constructor(settings: DatabaseSettings) {
    this.settings = settings;
    this.quotedName = `\`${settings.name}\``;
  }

  private start(program: string, ...options: string[]) {
    const { host, port, user, password } = this.settings;
    const child = spawn(
      program,
      [
        `--host=${host}`,
        `--port=${port}`,
        `--user=${user}`,
        "--protocol=tcp",
        "--default-character-set=utf8mb4",
        "--skip-ssl-verify-server-cert",
        ...options,
      ],
      // Keeps the password out of the process list.
      { env: { ...process.env, MYSQL_PWD: password }, stdio: "pipe" },
    );
    const finished = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    const errors = text(child.stderr);
    const done = async () => {
      const code = await finished;
      if (code === 0) return;
      const output = await errors;
      // The client repeats the whole SQL statement before the actual error.
      const message = output.slice(Math.max(0, output.search(/^ERROR /m))).trim().replace(/^ERROR /, "SQL error ");
      throw new SetupError(message || `${program} stopped with code ${code}`);
    };
    return { child, done };
  }

  private async query(sql: string, database?: string): Promise<string> {
    const options = ["--batch", "--skip-column-names", "--connect-timeout=5"];
    const { child, done } = this.start("mariadb", ...options, ...(database ? [database] : []));
    child.stdin.on("error", () => {}); // The client may stop early. Its exit code tells why.
    child.stdin.end(sql);
    const [output] = await Promise.all([text(child.stdout), done()]);
    return output;
  }

  async wait(): Promise<void> {
    const { host, port } = this.settings;
    log(`Connecting to the database at ${host}:${port}`);
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      try {
        await this.query("SELECT 1");
        return;
      } catch (error) {
        const message = errorMessage(error);
        if (message.includes("Access denied") || Date.now() > deadline) {
          throw new SetupError(
            `No connection to the database at ${host}:${port}: ${message}\n` +
              "Frameworks need MariaDB/MySQL. " +
              hint(
                "For the bundled one set COMPOSE_PROFILES=mariadb in .env, otherwise check MYSQL_HOST, MYSQL_USER, and MYSQL_PASSWORD.",
                "Install the chart fivem-platform for the bundled one, otherwise check the database values of this server.",
              ),
          );
        }
      }
      await sleep(2000);
    }
  }

  async create(): Promise<void> {
    try {
      // Same defaults as the txAdmin deployer.
      await this.query(`CREATE DATABASE IF NOT EXISTS ${this.quotedName} CHARACTER SET utf8 COLLATE utf8_general_ci`);
    } catch (error) {
      const { user, name } = this.settings;
      throw new SetupError(
        `${errorMessage(error)}\nThe user '${user}' cannot use the database '${name}'. ` +
          "Run this as the database administrator:\n" +
          `  CREATE DATABASE IF NOT EXISTS ${this.quotedName};\n` +
          `  GRANT ALL ON ${this.quotedName}.* TO '${user}'@'%';`,
      );
    }
  }

  async recreate(): Promise<void> {
    await this.query(`DROP DATABASE IF EXISTS ${this.quotedName}`);
    await this.create();
  }

  async isEmpty(): Promise<boolean> {
    return !(await this.query("SHOW TABLES", this.settings.name)).trim();
  }

  async importSql(script: SqlScript): Promise<void> {
    try {
      await this.query(script.text, this.settings.name);
    } catch (error) {
      throw new SetupError(`SQL import of ${script.name} failed: ${errorMessage(error)}`);
    }
  }

  async dump(target: string): Promise<void> {
    log(`Saving database ${this.settings.name}`);
    const { child, done } = this.start("mariadb-dump", "--single-transaction", "--routines", "--triggers", this.settings.name);
    try {
      await Promise.all([pipeline(child.stdout, createWriteStream(target)), done()]);
    } catch (error) {
      throw new SetupError(`Database backup failed: ${errorMessage(error)}`);
    }
  }
}
