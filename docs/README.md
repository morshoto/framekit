# Framekit documentation

These five files are the maintained documentation set:

- [Getting started](./getting-started.md) for local setup and user integration.
- [Architecture](./architecture.md) for runtime responsibilities and safety boundaries.
- [Testing](./testing.md) for reproducible checks and evidence levels.
- [Release](./release.md) for publishing, signing, and provenance.

See [Trademarks and attribution](../TRADEMARKS.md) for official channels and examples in English and Japanese.

Implementation rationale belongs in issues, pull requests, reviews, and tests.
The explicitly requested [native recovery decision](./adr/0676-native-recovery.md)
and [telemetry architecture and privacy decision](./adr/0940-telemetry-architecture-and-privacy.md)
are the sole exceptions to the ADR restriction. Do not add other ADRs, per-feature
guides, generated catalogs, or one-off evidence reports under `docs/`. Keep durable release and QA evidence attached to its
issue, pull request, workflow run, or GitHub release so the source and status
remain traceable.
