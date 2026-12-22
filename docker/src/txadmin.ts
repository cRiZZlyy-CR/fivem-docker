/** Files that connect the settings with the game server and txAdmin. */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { errorMessage, SetupError } from "./common.ts";
import type { Settings } from "./settings.ts";

interface TxAdminConfig {
  version: number;
  general?: Record<string, unknown>;
  server?: { autoStart?: boolean; [key: string]: unknown };
}

function readExtraConfig(file: string): string {
  try {
    return readFileSync(file, "utf8").replaceAll("\r\n", "\n").trim();
  } catch (error) {
    throw new SetupError(`EXTRA_CFG cannot be read: ${errorMessage(error)}`);
  }
}

export function writeDockerCfg(folder: string, settings: Settings): void {
  const lines = [
    "# Written on every start. Changes here are lost.",
    `endpoint_add_tcp "0.0.0.0:${settings.gamePort}"`,
    `endpoint_add_udp "0.0.0.0:${settings.gamePort}"`,
  ];
  if (settings.licenseKey) lines.push(`sv_licenseKey "${settings.licenseKey}"`);
  if (settings.mysql.password) lines.push(`set mysql_connection_string "${settings.mysqlUrl}"`);
  if (settings.extraConfig) lines.push(readExtraConfig(settings.extraConfig));
  const target = path.join(folder, "docker.cfg");
  writeFileSync(target, `${lines.join("\n")}\n`);
  chmodSync(target, 0o600);
}

export function hasLicense(folder: string): boolean {
  return ["docker.cfg", "server.cfg"]
    .map((name) => path.join(folder, name))
    .some((file) => existsSync(file) && /^\s*(set\s+)?sv_licenseKey\s+"?\w{20,}/im.test(readFileSync(file, "utf8")));
}

/** Points a new txAdmin at the server and holds back autostart until there is a license key. */
export function configure(txData: string, folder: string, settings: Settings): void {
  const profile = path.join(txData, "default");
  const configFile = path.join(profile, "config.json");
  const marker = path.join(txData, "autostart-waits-for-license");

  let config: TxAdminConfig;
  if (existsSync(configFile)) {
    config = JSON.parse(readFileSync(configFile, "utf8")) as TxAdminConfig;
  } else {
    for (const name of ["data", "logs"]) mkdirSync(path.join(profile, name), { recursive: true });
    config = {
      version: 2,
      general: { serverName: settings.serverName },
      server: { dataPath: folder, cfgPath: "server.cfg" },
    };
  }

  const server = (config.server ??= {});
  if (!hasLicense(folder)) {
    if (server.autoStart !== false) {
      server.autoStart = false;
      writeFileSync(marker, "");
    }
  } else if (existsSync(marker)) {
    delete server.autoStart;
    rmSync(marker);
  }
  writeFileSync(configFile, JSON.stringify(config, null, 2));
}
