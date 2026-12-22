# Security

## Supported scope

Studio-D is an early-stage trusted-local development project for synthetic workloads. No production deployment, production authentication or supported internet-facing service is provided.

- Bind application and database services to loopback; do not relax these settings for remote use.
- Use a disposable development database with randomly generated local credentials.
- Keep .env files, session grants, backups and creative source material outside Git. Store local workspaces outside the checkout or in the ignored local directories.
- Never commit real manuscripts, personal data, proprietary assets or provider credentials.
- Treat project backups as sensitive unless explicitly verified otherwise.

## Reporting a vulnerability

Do not place secrets, exploit details or personal information in a public issue or pull request. If GitHub private vulnerability reporting is available for this repository, use it. Otherwise contact the repository owner privately for a secure reporting channel. Provide affected commit, a minimal synthetic reproduction and redacted evidence.

No bounty, response SLA or production security guarantee is offered.

## Maintenance

Review CI and dependency changes before integration. Run the automated checks and use offline secret scanning before publication. Do not transmit private source or credentials to third-party scanners.
