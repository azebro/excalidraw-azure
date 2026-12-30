# Agent instructions

These rules apply to every AI agent working in this repository.

## Mandatory independent review ("rubber duck")

Run an independent review (for example the `rubber-duck` agent) at both
points below. Self-review does not count.

1. **Decisions:** before implementing any design decision or plan, review
   it. This covers architecture, data model, security model, API shape,
   infrastructure and new dependencies.
2. **Code:** after implementing and before reporting done, committing or
   deploying, review the full diff. This covers backend, frontend overlay
   and patches, Bicep, scripts and the Dockerfile.

For each review:

- Give the reviewer the goal, the constraints and the full change, not a
  summary.
- Fix the High and Critical findings, then re-run tests. Re-review if the
  fixes are substantial.
- Record the findings and their status as a new round in
  [docs/design-review.md](docs/design-review.md). Use the same table
  format (#, severity, finding, status).
- Tell the user what the review found and what you changed.

Never deploy (`scripts/2-deploy-infra.ps1`) or commit a change whose code
review hasn't been run and recorded.

## Creating issues

Every new issue must follow
[.github/ISSUE_TEMPLATE/feature_request.yml](.github/ISSUE_TEMPLATE/feature_request.yml).
When you create one with `gh issue create --body-file`, the form isn't
applied, so write the body yourself:

- Use the form's sections as `##` headings, in the same order.
- Use a `feat: ` title prefix and the `enhancement` label.
- Ask the user about open decisions before you create the issue.

## Validation before done

- Backend: `npm --prefix backend test`. For storage changes, also run
  `node backend/test/azurite.integration.mjs` against Azurite.
- Frontend: run `docker build --target build web` (it applies and checks
  the patches), plus `tsc` and lint inside the image.
- User-facing changes: run the browser E2E in `e2e/` (see README).
- Update the docs in `docs/` and the README in the same change.
