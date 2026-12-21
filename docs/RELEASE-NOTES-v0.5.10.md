# Jevora IDE v0.5.10

- Auto uses a bounded wait across eligible fallback models and displays switches in the timeline.
- The tester runs an independent suite after changes. Empty npm suites return to the tester for repair, and failed implementations return to the coder with test output.
- Added support for npm workspaces and additional test summaries from Node, Vitest, Jest, Mocha and Cargo.
- Workspace snapshots now track changes past 5,000 files. The text capture limits still apply.
- New Docker sandbox builds include Node and npm. Rebuild any cached jevora-sandbox:latest image to pick up the new tools.
- Windows installer builds resume normal Electron shutdown after stopping the backend. Allow the update to download, then quit Jevora or use Restart to update. Portable copies require a manual download.
- Per-user Windows upgrades preserve embedded vault history in the Jevora profile. If a profile vault already exists, the previous one is saved separately as vault-pre-0.5.9.
