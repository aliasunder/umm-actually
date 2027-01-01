# Contributing

Thanks for your interest in umm-actually! It's a single-purpose GitHub Action,
so the contribution loop is simple.

## What this is

A Docker-based GitHub Action that reviews pull requests with an LLM via
[OpenRouter](https://openrouter.ai) and posts one consolidated PR review with
inline findings. TypeScript inside, Node 26, strict mode throughout.

## Prerequisites

- Node.js 26 (an `.nvmrc` is provided — `nvm use`)
- Docker (for the image build check)

**Windows:** this repo uses symlinks (`CLAUDE.md → AGENTS.md`). Run
`git config core.symlinks true` before cloning, or re-clone after setting
it — otherwise Git checks out symlinks as plain text files containing the
target path.

## Build & test

```bash
npm ci
npm test              # vitest — the full unit suite
npm run lint          # eslint (typescript-eslint strict)
npm run markdownlint  # every Markdown file except the changelog, the fixtures and the PR template
npm run knip          # exports and dependencies that nothing uses
npm run prettier:check
npm run build         # tsc for every .ts file outside fixtures/, root config files included
docker build .        # what CI's smoke step runs
```

All of these must pass before pushing — CI runs the same steps. CI also runs
gitleaks, which scans the commit history for secrets, and Trivy, which scans the
Docker image for known vulnerabilities.

`npm ci` installs a pre-commit hook. It type-checks the whole project and runs
knip on it, then runs ESLint, markdownlint and Prettier on the staged `.ts`,
`.md` and `.json` files and commits what they fix.

To see what a prompt or model change does to reviews before it ships, replay past
pull requests: [scripts/replay/README.md](./scripts/replay/README.md).

## Benchmarks

The benchmarks in `benchmarks/` measure the work the action does on its own
CPU: diff parsing and annotation, diff exclusion, prompt assembly, and finding
deduplication and mapping. They run on synthetic inputs the size of a large
pull request.

```bash
npm run bench  # compiles with tsc, then runs dist/benchmarks with Vitest
```

The CodSpeed workflow runs the same command on every PR and on `main`, in
CodSpeed's CPU simulation mode, and
[CodSpeed](https://app.codspeed.io/aliasunder/umm-actually) reports on the PR
which benchmarks got faster or slower.

## Code conventions

Conventions live in [AGENTS.md](./AGENTS.md) — the single source of truth. Key
points:

- Functional style, immutable by default; no `any`, no `as`, no `!` — runtime
  guards and Zod narrowing instead
- Pure modules (`diff/`, `review/`) never import I/O modules; only the entry
  points (`main.ts`, `scripts/replay/replay.ts`) construct SDK clients and touch
  `process.env`, except that `logger.ts` reads `LOG_LEVEL`
- Use the official SDKs (`@actions/core`, `@actions/github`,
  `@openrouter/agent`, `@openrouter/sdk` (installed by `@openrouter/agent`) for
  Responses result and error shapes and the `HTTPClient` fetcher in tests,
  `parse-diff`) — don't hand-roll what they already do
- Relative imports carry explicit `.js` extensions (ESM runtime requirement)
- Tests are behavioral specs: one focused `it()` per behavior, exact
  assertions, `const` per test

## Pull request process

**Before a feature PR:** open a
[feature request](https://github.com/aliasunder/umm-actually/issues/new?template=feature_request.yml)
and wait for the maintainer to agree to the design before you write code. A
feature is a new input, a new output, or a change to how a review works. A bug
fix, a docs fix or any other change can go straight to a PR.

1. **Branch from `main`** with a descriptive prefix (`feat/`, `fix/`, `docs/`,
   `ci/`, `chore/`)
2. **Keep PRs focused** — one logical change per PR
3. **Run the full local check** (every command under
   [Build & test](#build--test)) before pushing
4. **Use a Conventional Commit PR title** (`feat: …`, `fix: …`) — PRs are
   squash-merged and the title becomes the changelog entry
5. **Fill out the PR template** — say what the PR changes and why, and tick each
   checklist item that applies
6. **Required checks must pass** — CI runs the step 3 commands, plus the
   gitleaks and Trivy scans

## Issues

- **Bug reports**: use the
  [bug report form](https://github.com/aliasunder/umm-actually/issues/new?template=bug_report.yml)
- **Feature requests**: use the
  [feature request form](https://github.com/aliasunder/umm-actually/issues/new?template=feature_request.yml)
  — required before a feature PR
- **Security issues**: see [SECURITY.md](./SECURITY.md) — report privately,
  not as a public issue

## Releases

Releases are cut by the maintainer with the Manual Release workflow, which
bumps the version and pushes a `vX.Y.Z` tag. The Release workflow then
publishes the action's Docker image, pins the tag to it, creates the GitHub
Release, and updates [`CHANGELOG.md`](./CHANGELOG.md) from Conventional
Commit messages — which is why PR titles matter: on a squash merge the title
becomes the changelog entry.

Every Release step is idempotent. If a run stops part-way, dispatch the
Release workflow with the tag as input and it finishes what is missing.

## License

[MIT](./LICENSE). By contributing, you agree your contributions are licensed
under the MIT License.
