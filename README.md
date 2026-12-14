# Dispute Desk

<!-- CI badge: added once the repository is pushed and the first workflow run exists. -->

A payments dispute (chargeback) case manager. Stripe test-mode webhooks create dispute cases,
each case moves through a database-enforced state machine with evidence deadlines, and every
money movement is recorded in a double-entry ledger in PostgreSQL.

> **Status:** phase 0 (scaffold). The full README, with architecture diagram, quickstart,
> demo link and tradeoffs, arrives in phase 7.

## Development

Requires Node 22 and Docker.

```bash
npm ci
cp .env.example .env
docker compose up -d postgres
npm run lint && npm run typecheck && npm test
```

## Known limitations

- Stripe inquiries (`warning_*` dispute statuses) are out of scope: they are acknowledged
  but do not create cases. See [ADR-004](docs/DECISIONS.md).

## Credits

Built with AI-assisted tooling (Claude Code) and reviewed by me, Sunny Anand.
