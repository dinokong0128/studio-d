# Studio-D

**A story-independent creative production orchestration platform.**

Studio-D explores how to make AI-assisted creative work reproducible, auditable and independent of individual AI providers. It separates fictional project content from application logic and treats human-approved creative decisions as the authority for automated work.

## Current development status

This is an early, actively developed engineering portfolio project, not a production service or a completed MVP.

The accepted F1a foundation implements internal manuscript revision and approval policies, independent story ordering, temporal creative knowledge and scoped persistence. F0 feasibility probes exercise synthetic REST/MCP approval and replay, reference serialization, and PostgreSQL-backed job enqueue and recovery. These experiments are not a deployed AI pipeline. The browser currently shows local service readiness; the richer Story Planner and authoring interfaces are separate development work pending integration.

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
```

The check runs TypeScript, Biome, integration tests and builds. Smoke starts built services on the default ports and stops them on exit; free these ports first.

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
- F1 source context, portable recovery and the interactive Story Planner are subsequent development work, not claims about this baseline.
- Real provider integration, production-grade authentication, deployed workflow execution, publishing and M0 remain incomplete.
- Engineering design and acceptance are maintained separately from the code repository.

## Rights and security

Source is made available for portfolio inspection when the repository is public. No open-source license has been granted. Copyright © Dino Kong 2026; all rights reserved in the original project code and material. Third-party dependencies remain subject to their own licenses. See [SECURITY.md](SECURITY.md) for safe local use and responsible reporting.
