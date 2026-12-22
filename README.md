# fivem-docker

A FiveM server in Docker. You choose the GTA V edition and the framework in `.env`:

| `GAME_EDITION` | `FRAMEWORK` | What starts |
| -------------- | ----------- | ----------- |
| `legacy`       | `qbox`      | GTA V Legacy with the newest [Qbox](https://github.com/Qbox-project/txAdminRecipe) |
| `legacy`       | `esx`       | GTA V Legacy with the newest [ESX Legacy](https://github.com/esx-framework/esx-recipes) |
| `legacy`       | `none`      | GTA V Legacy, plain server |
| `enhanced`     | ignored     | GTA V Enhanced, plain server |

txAdmin is included and already points to the server. MariaDB and PostgreSQL are optional.

## Quick start

You need Docker with Compose v2.24.4 or newer on an x86_64 machine (Linux, or Windows with Docker
Desktop), and a free server key from <https://portal.cfx.re>.

```bash
cp .env.example .env            # set GAME_EDITION, FRAMEWORK, CFX_LICENSE_KEY, and the passwords
docker compose up -d --build
docker compose logs -f fxserver # shows the installation and the txAdmin PIN
```

The first start with a framework downloads up to 80 packages, which takes a minute or more. Then
open <http://localhost:40120>, enter the PIN from the log, create your admin account, and start the server
once on the dashboard. From then on it starts by itself. It listens on `GAME_PORT` (30120).

To join from the same PC:

- Legacy: press F8 in FiveM and enter `connect 127.0.0.1:30120`.
- Enhanced: there is no F8 console in the main menu. Press Win+R and enter
  `cfx://connect/127.0.0.1:30120`.

## Switching

Change `GAME_EDITION` or `FRAMEWORK` in `.env` and run `docker compose up -d --build`.

Every combination has its own files, database, and txAdmin account, so you can switch back and
forth without losing anything:

```
server-data/
├── resources/[local]/   your own resources, loaded by every server
├── legacy-qbox/         server.cfg, resources, ...    database fivem_qbox
├── legacy-esx/                                        database fivem_esx
├── legacy/
├── enhanced/
└── backups/             created by updates
```

Only `server-data/resources` is tracked by git.

## Your own resources

Put them into `server-data/resources/[local]/<name>/`. They start automatically. After a change,
restart the resource in txAdmin.

Settings go into `server.cfg` of the server you use, for example `server-data/legacy-qbox/server.cfg`.
Do not edit `docker.cfg` next to it: it is written from `.env` on every start and contains the
ports, the license key, and the database connection.

Resources can also read these environment variables:

- `MYSQL_CONNECTION_STRING` (the same value as the `mysql_connection_string` convar for oxmysql)
- `DATABASE_URL` for PostgreSQL

## Updates

### Framework

A normal start never changes your files. To get the newest version of all framework packages:

```bash
docker compose run --rm fxserver update
docker compose restart fxserver
```

The update

1. downloads everything the official recipe lists today,
2. saves the old resources, the `.cfg` files, and a database dump to `server-data/backups`,
3. replaces the framework folders in `resources`, and lists every package that changed.

**Changes you made inside framework folders are replaced.** Copy them back from the backup, or keep
your own code in `[local]`. Your `server.cfg`, `[local]`, and folders you added stay as they are.

Your `.cfg` files are kept, and SQL files are not run again, because they are written for an empty
database. If one of them changed upstream, the update says so. The original files are in `.upstream`
inside the server folder. A new framework folder only starts after you add its `ensure` line.

### Server build

`FXSERVER_BUILD=recommended` is looked up when the image is built, and Docker then keeps the result.
To get a newer build:

```bash
docker compose build --no-cache fxserver
docker compose up -d
```

For a fixed version, set a build number from the
[official list](https://docs.fivem.net/docs/server-download/). Cfx.re removes old numbers from that
list. A direct download link keeps working longer.

## GTA V Enhanced

- Enhanced uses its own server program and is still in early access at Cfx.re.
- Players need the matching game edition. Legacy players cannot join an Enhanced server.
- `sv_enforceGameBuild` with a Legacy build such as `3258` is rejected. Only `1` is allowed.
- Existing Legacy resources with 3D models or C# code may have to be converted first.

## Linux servers

- The server runs as the owner of the `server-data` folder, never as root. If root owns the folder,
  it runs as user 1000. Your own resources must be readable for that user.
- Docker opens its ports past `ufw`. The game port 30120 and txAdmin on 40120 are therefore public,
  the databases are not.
- Everything starts again after a reboot if the Docker service is enabled:
  `sudo systemctl enable docker`.

## Databases

`COMPOSE_PROFILES` selects the bundled databases: `mariadb`, `postgres`, `mariadb,postgres`, or empty.
Both are reachable from your own machine only, at `localhost:3306` and `localhost:5432`.

Qbox and ESX need MariaDB or MySQL. To use your own server, leave `COMPOSE_PROFILES` empty and set
`MYSQL_HOST`, `MYSQL_USER`, and `MYSQL_PASSWORD`. The user must be allowed to use the framework
database (`fivem_qbox` or `fivem_esx`). If it is not, the log shows the SQL commands to fix that.

If you delete a server folder but keep the database, the next start reinstalls the files and keeps
your data.

## Traefik and Cloudflare

`docker-compose.traefik.yml` adds HTTPS for txAdmin and creates both DNS records:

| Address        | Cloudflare     | Used for |
| -------------- | -------------- | -------- |
| `TXADMIN_HOST` | proxied        | txAdmin at `https://panel.example.com` |
| `GAME_HOST`    | DNS only       | players: `connect play.example.com` |

1. Fill in the last block of `.env`. The API token comes from the *Edit zone DNS* template.
2. In Cloudflare, set SSL/TLS to **Full (strict)**.
3. Start both files:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.traefik.yml up -d --build
   ```

Cloudflare cannot proxy game traffic, so `GAME_HOST` shows the real IP of your server.

### Real player IPs

Traefik also forwards the game port, so the server sees Traefik's address for every player. This
affects IP bans and rate limits. To publish the game port directly, remove these parts from
`docker-compose.traefik.yml`: both `fivem-*` entry points, both `30120` ports of `traefik`, and all
`traefik.tcp.*` and `traefik.udp.*` labels. Then replace `ports: !reset []` with:

```yaml
    ports: !override
      - "${GAME_PORT:-30120}:${GAME_PORT:-30120}/tcp"
      - "${GAME_PORT:-30120}:${GAME_PORT:-30120}/udp"
```

## Commands

```bash
docker compose up -d --build                # start, or apply changes from .env
docker compose logs -f fxserver             # log
docker compose restart fxserver             # restart
docker compose run --rm fxserver update     # newest framework version
docker compose down                         # stop, data is kept
docker compose down -v                      # stop and delete databases and txAdmin data
```

**With players online, stop the server in txAdmin first.** Only then do the frameworks save everyone.
Docker stops it without that notice, and progress since the last automatic save can be lost.

`down -v` does not delete `server-data`. The next start creates empty framework tables again.

## Problems

| Log message | Solution |
| ----------- | -------- |
| `No connection to the database` | Set `COMPOSE_PROFILES=mariadb`, or check `MYSQL_*`. MariaDB only reads its passwords when its volume is created. |
| `cannot use the database` | The database volume is older than this setup. Open the bundled database with `docker compose exec mariadb sh -c 'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"'` and enter the SQL from the log. The server then continues by itself. |
| `No license key yet` | Set `CFX_LICENSE_KEY`, then `docker compose up -d`. |
| `This image contains GTA V ...` | Run `docker compose up -d --build`. |
| `Permission denied` on Linux | The server runs as the owner of `server-data`. Give the files back to that user: `sudo chown -R "$(id -u):$(id -g)" server-data` |

## Development

```
docker/
├── Dockerfile      image for one edition
├── src/            install, update, and start logic (TypeScript)
└── seccomp.json    Docker's default profile plus io_uring
```

Node runs the TypeScript files directly, there is no build step. With Node 24.2 or newer:

```bash
cd docker
npm ci
npm run typecheck
```
