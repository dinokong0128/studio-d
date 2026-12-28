# Studio-D

**A story-independent creative production orchestration platform.**

Studio-D explores how to make AI-assisted creative work reproducible, auditable and independent of individual AI providers. It separates fictional project content from application logic and treats human-approved creative decisions as the authority for automated work.

## Current development status

This is an early, actively developed engineering portfolio project, not a production service or a completed MVP.

The accepted F1a foundation implements internal manuscript revision and approval policies, independent story ordering, temporal creative knowledge and scoped persistence. F0 feasibility probes exercise synthetic REST/MCP approval and replay, reference serialization, and PostgreSQL-backed job enqueue and recovery. These experiments are not a deployed AI pipeline. The browser shows a local Story Planner and a chapter editor for synthetic projects.

## Engineering approach

- **Immutable revisions and human authority:** preserve approved evidence rather than silently overwrite it.
- **Story-independent domain model:** project-scoped manuscripts, planning units, fictional time and creative facts.
- **Deterministic validation:** use software for scope checks, identity, consistency and approval enforcement; reserve future AI integration for judgment.
- **Replaceable providers:** keep model-specific behavior out of the core domain.
- **Durable execution:** use PostgreSQL-backed persistence; pg-boss transaction and crash-recovery behavior has been evaluated in F0 tests, with production execution still ahead.

```mermaid
flowchart TD
    Web["Next.js local status UI"] --> API["Fastify API"]
    API --> DB["PostgreSQL"]
    Domain["Domain and revision services"] --> DB
    Tests["Synthetic integration tests"] --> Domain
    Tests --> API
    Worker["Worker readiness process"] --> DB
    Probe["F0 pg-boss feasibility probes"] --> DB
```

The domain services are verified through integration tests; they are not yet exposed as a complete public application API.

## Run locally

Requirements: Node 24 LTS, pnpm 10.34.10, Docker with Compose v2. Run from the repository root. With nvm, use `nvm install` and `nvm use`. If needed, install pnpm under Node 24 with `npm install -g pnpm@10.34.10`.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
```

Set `POSTGRES_PASSWORD` in the ignored local .env file to a new random value before first startup. Keep it for the lifetime of the volume. Use a dedicated disposable development database, never one containing real projects or production data. If using an existing disposable PostgreSQL 17 database, configure the PG variables and password to match and skip Compose.

```sh
docker compose up -d --wait
pnpm migrate
pnpm check
bash scripts/smoke.sh
pnpm exec playwright install --only-shell chromium
pnpm test:browser
```

The check runs TypeScript, Biome, integration tests and builds. Smoke starts built services on the default ports and stops them on exit; free these ports first. The browser test drives the built chapter editor in Chromium on the same ports.

## Reproducible synthetic demonstration

Run each command in its own terminal:

| Command | Check |
| --- | --- |
| `pnpm api` | [Readiness](http://127.0.0.1:4100/health) and [OpenAPI](http://127.0.0.1:4100/openapi.json) |
| `pnpm worker` | [Heartbeat](http://127.0.0.1:4101/health) after the first successful database query |
| `pnpm web` | [Local status](http://127.0.0.1:3000) checks API readiness |

Then run `pnpm test` against the disposable database to see synthetic manuscript revision, approval and revocation, scoped planning, temporal knowledge and F0 delivery tests. Tests are the current demonstration of domain behavior. No real creative material, model API key, hosted account or external agent is required.

Stop processes with Ctrl+C. `docker compose down` retains data; only remove volumes if you deliberately intend to discard disposable data.

## Verification

The accepted F1a commit `99af25c` passed 36 tests and the Foundation CI workflow, including two migration applications, typecheck, lint, build and smoke. See the [baseline CI run](https://github.com/dinokong0128/studio-d/actions/runs/50978284600) and the Actions tab for subsequent results.

## Limitations and next work

- The current implementation is trusted-local development only. Do not expose it to the internet or use real creative data.
- Real provider integration, production-grade authentication, deployed workflow execution, publishing and M0 remain incomplete.
- Engineering design and acceptance are maintained separately from the code repository.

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

A single move uses the affected list version and rereads placement under lock. Archival, reactivation or a competing move on that list invalidates consent. The next page of a list needs only an unchanged list version. A chapter edit is checked against that chapter's own outline, manuscript, approvals and story day, so work elsewhere in the project never refuses it. If the chapter itself changed, the editor keeps the typed text and shows the newer version beside it. A full order replacement still requires an exact snapshot. Shot history retains its interval and optional omissions. Review can suggest matching paragraphs and find attempts by revision. A match grants no authority on a revised manuscript.

## Local synthetic authoring and recovery

Finish First run above. Keep PostgreSQL running. The following launcher starts the API and built web app on loopback. Only use a trusted single-user computer, a development database with schema and role creation privileges, and synthetic text. Anyone with access to the local web port can operate this session.

```sh
export API_PORT=4159 WEB_PORT=3159
project="$HOME/Studio-D-rain"
node apps/api/author-workspace.ts create "$project" "Rain Atlas"
```

Open http://127.0.0.1:3159 and select **New chapter**. Enter a title, outline, story day and manuscript. Save a draft and review the exact text before approving it. Draft-only chapters appear under **Outside this order**. Use **Edit chapter** to revise a draft, correct its day, record work status, change prerequisites or manage storylines. Enter a reason for structural corrections. Manual chronology order stays independent of story day.

Under **Illustration preparation**, choose an approved paragraph and supply a composition and style for a setting study. The local shot records the paragraph and required inputs for a 1024 × 1024 PNG. This workflow assumes no named cast or location. No image is generated. A new approval or timing correction can flag previous shots for review. Even an exact matching paragraph requires explicit review before preparing a replacement. The editor lists the ten most recent preparations per chapter.

Stop with Ctrl+C. Keep both the private directory and database. Reopen with the same port variables.

```sh
node apps/api/author-workspace.ts open "$project"
```

To back up, stop the launcher and select an unused file. Store its printed digest separately. Recovery requires the original digest, the same or a later build and a **new** absolute directory. It creates an independent database namespace and new access tokens. It never changes the original project or unlocks a paused import.

```sh
backup="$HOME/Studio-D-rain.backup"
node apps/api/author-workspace.ts backup "$project" "$backup"
# Replace the placeholder with the digest saved during backup.
node apps/api/author-workspace.ts recover "$HOME/Studio-D-rain-copy" "$backup" '<saved digest>'
```

Local backups are unencrypted and use the existing 32 MiB encoded project limit. Every save or move adds to it. The app warns from 70% of the limit and again once a project is too large to back up. The digest checks integrity against a trusted value. A working directory alone is insufficient for recovery. This is a synthetic development exercise, with no cloud sync or production recovery guarantee.

Opening or backing up a project with a later build upgrades it in one transaction. A failed upgrade changes nothing. It first saves the previous version as `before-upgrade-<digest>.backup` in the project directory, with its digest in the name. A project above the backup limit is upgraded without that copy, with a printed warning. Older builds then refuse the project. Stop every launcher using a project before upgrading it.

### Artwork Studio preview

For the local synthetic project above, stop the launcher first. Opt in when opening the project. This starts the existing synthetic queue consumer and may resume previously granted work. Keep the web port private.

```sh
STUDIO_ARTWORK=synthetic node apps/api/author-workspace.ts open "$project"
```

1. Open **Edit chapter** on an approved manuscript and choose **Artwork Studio**. Save a style, a square PNG output (512 or 1024), and a named synthetic reference. An empty identity blocks only shots that require it.
2. Add a shot, choose its paragraph and all participants, and review the requirements. Use **Repair** to supply a missing PNG (up to 90,000 bytes and 2048 pixels per side). Verify the image before pinning. A correction revises the profile for all linked shots in this continuity. For a later appearance, create a separate reference and assign it only where applicable.
3. Choose the shots and dependencies. Prepare a proposal, check the included and omitted work, then approve the exact scope. A proposal supports up to 32 shots. Compact accepts four references and wide accepts seven, leaving one review slot.
4. A separate ten-minute SIM grant permits one attempt per included shot. Reload to recover progress. If an input changes, inspect and pin the replacement. A blocked unsent shot can be replanned with fresh approval. A dependency requiring final selection waits for a later workflow.

The sample images are synthetic colors. This preview stops at review. No live model, visual fidelity, paid operation, creative correction or final acceptance is implied. The backup limits above apply to image evidence too. The ordinary launcher leaves this worker off.

## Rights and security

Source is made available for portfolio inspection when the repository is public. No open-source license has been granted. Copyright © Dino Kong 2026; all rights reserved in the original project code and material. Third-party dependencies remain subject to their own licenses. See [SECURITY.md](SECURITY.md) for safe local use and responsible reporting.
