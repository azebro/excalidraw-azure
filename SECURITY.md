# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please report it
privately using GitHub's **Report a vulnerability** (private security advisory)
feature on the repository's **Security** tab rather than opening a public issue.

Please include:
- A clear description of the issue and its impact
- Steps to reproduce or a proof of concept
- Affected files or configuration (backend, frontend overlay/patch, nginx, Bicep, or deployment scripts)

## Security Model Notes

- Share links and live-collaboration rooms are end-to-end encrypted in the
  browser; the server stores ciphertext only.
- **My drawings** and **Workspaces** are stored as plain JSON per signed-in
  Entra user (`users/<oid>/`) and rely on Easy Auth, per-user scoping, and
  Azure Storage encryption at rest.
- Never set `DEV_USER_ID` in Azure (local development only).
- See [docs/architecture.md](docs/architecture.md#security-summary) for the full
  security summary and accepted trade-offs.
