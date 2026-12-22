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

## Local Story Planner preview (DIN-88)

Use the disposable loopback development database above with a role able to create temporary schemas and roles. From the repository root with Node 24 and pnpm 10.34.10, choose unused ports, then run

```sh
pnpm migrate
pnpm build
API_PORT=4156 WEB_PORT=3156 node apps/api/planner-demo.ts
```

Open http://127.0.0.1:3156 with the numeric host. Each preview creates two fresh 12-unit synthetic projects. Choose a universe and an axis, then select a title, text or source to inspect its history. Arrows move a placed unit before another visible unit in the full order. Use All remaining to move across pages. Refresh after a conflict. The browser acts as the local owner. Anyone with access to this machine's loopback interface can use this preview. Run it on a trusted development machine only.

The optional stdio client starts with Node 24, the absolute path to apps/api/planner-stdio.ts and one absolute session file path printed by the preview. Use the corresponding project UUID with next_units. Treat the file as a private bearer grant. Never paste its contents into a conversation. move_unit requires an exact snapshot, a fresh command UUID and native Mac confirmation. Retry an uncertain move with the same arguments. Other platforms deny external writes. Remove the corresponding session file to revoke a client. Ctrl+C ends the session and removes its temporary schema, role and files. No host registration is required for the synthetic tests.

The normal readiness processes remain independent. Run pnpm check with PostgreSQL available for the paired web adapter, HTTP and subprocess tests.

### Reopening synthetic work

For persistence, choose a new, absolute workspace path outside the repository. Its parent must exist. Run the same command again with the same path and the same local PostgreSQL database after stopping the preview.

```sh
API_PORT=4156 WEB_PORT=3163 node apps/api/planner-demo.ts --workspace "$HOME/Studio-D-synthetic"
```

The first launch creates a private directory with a workspace descriptor and source blobs, plus a dedicated PostgreSQL schema and non-login role. Subsequent launches validate the migration fingerprint, scope, boards and stored bytes before serving the existing projects. Both the directory and database are required. A missing descriptor, wrong database, incompatible migration history or damaged blob prevents reopening. Keep the original build available. This development workspace has no automatic upgrade or reset. Use a separate new path for fresh projects.

Session files and bearer grants rotate on each launch. Reconnect stdio with the newly printed file. The browser starts at the first project each time. Saved ranks, revisions, spans and command history stay in PostgreSQL. Omitting --workspace keeps the original disposable preview behavior. Only use synthetic data on a trusted machine.

The built-service smoke test now also launches the planner twice and verifies a saved move, exact evidence, replay and credential rotation in a temporary workspace.

### Local runtime role and optional planner API

Migration 0010 requires a migration principal with CREATEROLE and creates a NOLOGIN role named studio_app_<database OID> in the cluster. Reserve this name for this database. Use a trusted launcher with permission to SET ROLE. The API sets the role locally inside each transaction and checks project ownership with row security active. Restores use separate isolated privileges. The synthetic schemas use the same grant definitions.

The normal API leaves planner access disabled unless a trusted local launcher supplies STUDIO_LOCAL_SESSION as JSON with a fresh UUIDv4 token, tenant, project, actor and continuity UUIDs, board name and optional writable flag (default false). Use only synthetic projects and a loopback database. Never save the token in a descriptor, source file or log. Restart without that session to revoke access. This is a local development capability. Production authentication and database login provisioning remain separate work.

Reordering preserves archived slots. Archive inactive branches from dependents toward their prerequisites. Reopen unfinished prerequisites first. Archiving never implies completion.

### Creative structure corrections

Migration 0011 keeps original unit intervals, dependencies and storyline memberships as version one. Corrections append a scoped version with the owner and reason. Current views determine planner filters, active dependency cycles and illustration timing. Use a new time anchor to refine an approximate date. Existing historical anchors stay intact. Exports use studio-d/2. The isolated loader also accepts studio-d/1 rows and checks parity against their original shape. Restored copies stay paused.

### Snapshot and approval behavior

A single move uses the affected list version and rereads placement under lock. Archival, reactivation or a competing move on that list invalidates consent. A full order replacement, structural correction, cursor or workspace read still requires an exact snapshot. Shot history retains its interval and optional omissions. Review can suggest matching paragraphs and find attempts by revision. A match grants no authority on a revised manuscript.

## Local synthetic authoring and recovery

Finish First run above. Keep PostgreSQL running. The following launcher starts the API and built web app on loopback. Only use a trusted single-user computer, a development database with schema and role creation privileges, and synthetic text. Anyone with access to the local web port can operate this session.

```sh
export API_PORT=4159 WEB_PORT=3159
project="$HOME/Studio-D-rain"
node apps/api/author-workspace.ts create "$project" "Rain Atlas"
```

Open http://127.0.0.1:3159 and select **New chapter**. Enter a title, outline, story day and manuscript. Save a draft and review the exact text before approving it. Draft-only chapters appear under **Outside this order**. Use **Edit chapter** to revise a draft, correct its day, record work status, change prerequisites or manage storylines. Enter a reason for structural corrections. Manual chronology order stays independent of story day.

Under **Illustration preparation**, choose an approved paragraph and supply a composition and style for a setting study. The local shot records the paragraph and required inputs for a 1024 × 1024 PNG. This workflow assumes no named cast or location. No image is generated. A new approval or timing correction can flag previous shots for review. Even an exact matching paragraph requires explicit review before preparing a replacement. The editor lists the ten most recent preparations per chapter.

Stop with Ctrl+C. Keep both the private directory and database. Reopen with the same build and port variables.

```sh
node apps/api/author-workspace.ts open "$project"
```

To back up, stop the launcher and select an unused file. Store its printed digest separately. Recovery requires the original digest, a compatible build and a **new** absolute directory. It creates an independent database namespace and new access tokens. It never changes the original project or unlocks a paused import.

```sh
backup="$HOME/Studio-D-rain.backup"
node apps/api/author-workspace.ts backup "$project" "$backup"
# Replace the placeholder with the digest saved during backup.
node apps/api/author-workspace.ts recover "$HOME/Studio-D-rain-copy" "$backup" '<saved digest>'
```

Local backups are unencrypted and use the existing 32 MiB encoded project limit. The digest checks integrity against a trusted value. A working directory alone is insufficient for recovery. Back up before changing builds as the workspace checks its migration fingerprint. This is a synthetic development exercise, with no automatic upgrades, cloud sync or production recovery guarantee.
