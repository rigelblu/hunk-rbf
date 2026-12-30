---
title: Use skills when starting work with the product and its projects
---

Session memory, the product plan, and pickup notes live on the external
rb-drive — not in this repo. Don't start cold; resume.

# 🔵⋯ Session lifecycle

- **Start** — `session-block-pick-up minimal generalist`: loads prior memory, the ship plan, and what to pick up (skip only for a throwaway one-off)
- **Before designing or building a feature** — `conduct-product-dimensions`
- **End** — `session-block-wrap-up`: writes memory and pickup notes back

# 🔵⋯ Where it lives (reference — the skills above resolve these for you)

`prj-use` fills `<PROJECT_NAME>`. If a path here ever disagrees with reality, trust the skill.

## 🟠⋯ Session block — `rb-drive/agents/<PROJECT_NAME>/`

- **Core Memories:** `agents-core-memories.md`
- **Turning Memories:** `agents-turning-memories.md`
- **Find My Bearings:** `agents-find-my-bearings.md`
- **Agent & Human Shared Understanding:** `agents-shared-understanding.md`
- **What to pick up next session:** `agents-pickup.md`

## 🟠⋯ Product — `rb-drive/projects/<PROJECT_NAME>/06_plan-execute/`

- **Product/Feature Ship Plan:** `product-ship-plan.md`
- **Released Features:** `product-ship-released.md`

## 🟠⋯ Project — `rb-drive/projects/<PROJECT_NAME>/06_plan-execute/`

- **Project Workblock Plan:** `project-wb-plan.md`

# 🔵⋯ Repo-specific release ownership

- Put the release in the feature's own pull request, as its last commit: `rbf/RBF_VERSION`, the changelog heading and `rbf/README.md`. Never open a pull request that holds only a release. This fork is built and installed on one machine, so it has no staging step that a separate release would serve
  - A feature merged without its release → put the version in the next pull request
  - A pull request that changes nothing for the user, like tests or CI, needs no version of its own
- Run `docs-to-changelog <scope> rbf/CHANGELOG.md` for RBF user-facing changes; never omit the changelog path
- Keep fork release notes and usage guidance in `rbf/CHANGELOG.md` and `rbf/README.md`; leave the root equivalents aligned with upstream
- Use `rbf/RBF_VERSION` as the fork release version; do not bump `packages/hunk/package.json` for a local RBF release
- Build and release with the Bun upstream pins: stop unless `bun --version` matches the `packageManager` field in `packages/hunk/package.json`
- Keep `rbf/RBF_VERSION`, the RBF changelog heading, feature brief, ship plan, and released test-suite entries on the same version
- Use Changesets only when intentionally preparing an upstream package release
