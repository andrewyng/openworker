---
name: openworker-contribute
description: Contribute to andrewyng/openworker — fork workflow, branch from upstream/main, focused changes, validation matrix from CONTRIBUTING.md, and pull request expectations. Use when preparing fixes or docs for this repository.
---

# Contribute to OpenWorker

Follow `CONTRIBUTING.md` and the root `README.md`. Prefer a focused change with a reproduction, the smallest useful fix, and a regression test.

## Before coding

1. Search open issues and open pull requests so work is not duplicated.
2. For a new feature or large behavior change, discuss direction in an issue first; the project has an active internal roadmap.
3. Security reports go through `SECURITY.md` privately — do not open a public issue for vulnerabilities.

## Prepare the fork

```bash
git clone https://github.com/<your-user>/openworker.git
cd openworker
git remote add upstream https://github.com/andrewyng/openworker.git
git fetch upstream
git switch -c fix/short-description upstream/main
bash packaging/setup_dev_env.sh
```

Branch from `upstream/main`, not a stale fork default. Use WSL on Windows for bootstrap (see `CONTRIBUTING.md`).

## Scope the change

- Keep unrelated cleanup on a separate branch.
- Harness SDK PRs: `harness/README.md` asks contributors to hold off on SDK pull requests while the API is evolving — prefer issues for SDK API requests unless maintainers ask otherwise.
- Desktop App UI changes need before/after screenshots on the PR (root `README.md`).

## Validate

Match the changed area (`CONTRIBUTING.md`):

| Changed area | Focused check | Full check |
| --- | --- | --- |
| Python backend | `.venv/bin/pytest tests/test_relevant_area.py -q` | `.venv/bin/pytest tests -q --cov=coworker --cov-report=term-missing` |
| GUI logic | `cd surfaces/gui && npm test -- path/to/relevant.test.tsx` | `cd surfaces/gui && npx tsc --noEmit && npm test` |
| GUI workflow | `cd surfaces/gui && npx playwright test e2e/relevant.spec.ts` | `cd surfaces/gui && npx playwright install chromium && npm run e2e` |

If a check cannot run locally, say so in the PR and list what did run. A first-time fork's GitHub Actions run may need maintainer approval — an unstarted workflow is not a pass.

## Open the pull request

1. Rebase or merge the latest `upstream/main` and resolve conflicts.
2. Commit the focused change; push the branch to the fork.
3. Open a PR targeting `andrewyng/openworker:main`. Link the issue; explain failure, fix and validation.
4. Attach screenshots for visible UI changes; for nonvisual changes explain why screenshots are not applicable.
5. Watch CI and review feedback; update the same branch.

License is MIT (`LICENSE`). Do not invent repository commands, npm package names or CLI flags — verify against this checkout's docs and source.

Helper checklist: [references/pr-checklist.md](references/pr-checklist.md).
