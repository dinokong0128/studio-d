# Studio-D

Private development foundation · [Topic 00.1 / DIN-84](https://linear.app/dino-kong/issue/DIN-84)

Use Node 24 LTS, pnpm 10.34.10 and Docker with Compose v2. Run from the repository root. With nvm, run `nvm install` and `nvm use`. If needed install pnpm with `npm install -g pnpm@10.34.10` under Node 24.

## First run

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
```

Set POSTGRES_PASSWORD in .env to a new random local value before first startup. Keep it for the lifetime of the volume. For an existing disposable PostgreSQL 17 database instead, set the PG variables and password to match and skip Compose.

```sh
docker compose up -d --wait
pnpm migrate
pnpm check
bash scripts/smoke.sh
```

The check runs TypeScript, Biome, integration tests and builds. Smoke starts the built services on the default ports and stops them on exit. Free those ports first.

## Development

Run each command in its own terminal.

| Command | Check |
| --- | --- |
| `pnpm api` | [Readiness](http://127.0.0.1:4100/health) and [OpenAPI](http://127.0.0.1:4100/openapi.json) |
| `pnpm worker` | [Heartbeat](http://127.0.0.1:4101/health) after the first successful database query |
| `pnpm web` | [Local status](http://127.0.0.1:3000) queries the API on each request |

Stop processes with Ctrl+C. `docker compose down` retains data. Reapply migrations after pulling changes. The marker row is synthetic. No job queue, provider or creative content is required.

See [Studio-D in Notion](https://app.notion.com/p/42e9085cab888150804dc0cfb42a4dc6) for engineering documentation and [Linear](https://linear.app/dino-kong/issue/DIN-84) for execution tracking.
