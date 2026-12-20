# CI Workflow Inventory and Ownership Map

This document is the authoritative record of every GitHub Actions workflow file in this repository. Any new `.github/workflows/*.yml` file must be added here before or alongside the PR that introduces it. The `workflow-inventory` CI job enforces this.

---

## Active Workflows

### `.github/workflows/ci.yml`

| Field | Value |
|---|---|
| **File path** | `.github/workflows/ci.yml` |
| **Purpose** | Primary continuous-integration pipeline. Validates code quality, correctness, and security on every push and pull request. |
| **Trigger — push** | Branches: `main`, `develop` |
| **Trigger — pull_request** | Branches: `main`, `develop` |
| **Permissions** | `contents: read` (GitHub Actions default; no explicit grant in the file) |
| **Owning area** | Core SDK / all packages |

#### Jobs

| Job ID | Name | What it does |
|---|---|---|
| `typecheck` | Typecheck | Installs dependencies with `npm install --legacy-peer-deps --no-fund`, then runs `npm run typecheck` to verify TypeScript types across the monorepo. |
| `lint` | Lint | Installs dependencies, then runs `npm run lint` to enforce code-style rules via ESLint. |
| `test` | Test | Installs dependencies, then runs `npm run test` with `NODE_OPTIONS=--max-old-space-size=4096` to execute the full test suite. |
| `build` | Build | Installs dependencies, runs `npm run build`, and optionally checks bundle size via `npm run size:check --if-present`. |
| `security` | Security Audit | Installs dependencies, then runs `npm audit --audit-level=moderate` to surface known vulnerabilities (non-fatal; exits 0 so a moderate finding blocks the job only when the threshold is set higher). |
| `workflow-inventory` | Workflow Inventory Check | Runs on `pull_request` only. Checks that every `.yml` file under `.github/workflows/` is referenced by filename in this inventory document. Fails the PR if a workflow file is undocumented. |

---

## Stale Entries

An entry is stale when the corresponding workflow file has been deleted or renamed but this document was not updated. Signs to look for:

- A filename listed here that no longer exists under `.github/workflows/`.
- A job listed for a workflow that has been substantially restructured without updating the job table.
- Trigger branches that no longer exist in the repository.

There are currently **no stale entries**.

To verify: run the same check the `workflow-inventory` job runs:

```bash
for f in .github/workflows/*.yml; do
  basename "$f"
  grep -qF "$(basename "$f")" docs/ci-workflow-inventory.md || echo "MISSING: $f"
done
```

---

## How to Update This Inventory

Whenever you add, rename, or delete a `.github/workflows/*.yml` file:

1. Open `docs/ci-workflow-inventory.md`.
2. For a **new** workflow, add a section under "Active Workflows" following the template above: file path, purpose, trigger conditions, jobs table, permissions, and owning area.
3. For a **renamed** workflow, update the section heading and the file path row.
4. For a **deleted** workflow, remove its section entirely (or move it to a "Retired Workflows" section if audit history is needed).
5. Include the inventory update in the same commit or PR as the workflow change. The `workflow-inventory` CI job will reject any PR that adds a workflow file without a matching entry here.

---

## Permissions Policy

### Principle

Every workflow and every job should request only the permissions it actually needs. The default GitHub Actions permission set (`contents: read`, all others restricted) is the safest baseline and is what this repository uses unless a job has a documented reason to request more.

### Rules

1. **No privileged permissions on `pull_request` from forks.** The `pull_request` trigger runs in the context of the fork and cannot access repository secrets, but granting `write` permissions on that event is still unnecessary and misleading. Keep `pull_request` jobs at `contents: read`.

2. **Use `pull_request_target` with extreme care.** `pull_request_target` runs in the context of the base branch and *can* access secrets. It must never check out or run code from the PR branch without explicit sandboxing. If you need a `pull_request_target` workflow, document the security rationale here and get a second review.

3. **Restrict elevated permissions to push/main jobs only.** Jobs that publish packages, create releases, or write to the repository (e.g., committing changelogs) should run only on `push` to `main` or on tags, and must declare the minimum permission set required (e.g., `contents: write` for a release job, nothing more).

4. **Document every non-default permission.** If a job in any workflow sets a permission above the default, record it in the job's row in the table above and explain why.

### Current permission summary

| Workflow | Explicit permissions | Notes |
|---|---|---|
| `ci.yml` | None declared (default: `contents: read`) | No job writes to the repository or accesses secrets. |
