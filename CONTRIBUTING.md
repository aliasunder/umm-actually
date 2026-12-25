# Contributing

Thanks for your interest in umm-actually! It's a single-purpose GitHub Action,
so the contribution loop is simple.

## What this is

A Docker-based GitHub Action that reviews pull requests with an LLM via
[OpenRouter](https://openrouter.ai) and posts one consolidated PR review with
inline findings. TypeScript inside, Node 24, strict mode throughout.

## Prerequisites

- Node.js 24 (an `.nvmrc` is provided — `nvm use`)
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
npm run prettier:check
npm run build         # tsc for every .ts file outside fixtures/, root config files included
docker build .        # what CI's smoke step runs
```

All of these must pass before pushing — CI runs the same steps.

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

## Replaying past reviews

To see what a prompt or model change does to reviews before it ships, replay past
pull requests through the engine. A replay posts nothing. It calls real models,
so it costs what the same number of reviews costs.

### The files

| File                                | Holds                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cases (`--cases`)                   | `inputs` every configuration starts from, and `cases`: a public repository's URL, a reviewed commit, its merge base, and the pull request's title and description as they read at the time            |
| Configurations (`--configurations`) | An array of `{ "name", "inputs" }`. Inputs use the names in `src/config.ts` (`contextBudgetTokens`). `model` and `phases` are required. Claims refer to the name, so give each prompt version its own |
| Claims (`--claims`)                 | `claims`: findings already judged `valid`, `rebutted` or `other`, each with its case, text and locations                                                                                              |

`scripts/replay/replay-files.ts` defines every field. Keep the files outside the
repository, because they quote pull requests.

### Running a replay

```bash
npm run build
OPENROUTER_API_KEY=... node dist/scripts/replay/replay.js \
  --cases cases.json --claims claims.json \
  --configurations configurations.json --max-cost-usd 10 \
  --out replay-results
```

- **To compare two models or settings,** list two configurations. The first is
  the "before" side. Results passed with `--results` come before new runs.
- **To repeat a configuration,** list it twice under the same name.
- **To compare a prompt change,** replay the same inputs on `main` and on the
  branch, under different names. Then pass both results with `--results`,
  which calls no model:

  ```bash
  node dist/scripts/replay/replay.js --claims claims.json --out comparison \
    --results before-results/before-run-1 --results after-results/after-run-1
  ```

- **To run it with the repository's key,** start the Replay workflow on the
  branch and download its `replay-results` artifact. The workflow reads the cases
  from the `REPLAY_CASES` secret, which holds the output of
  `xz --stdout cases.json | base64`.

`--max-cost-usd` stops new cases from starting. Cases already running still
finish, and a call that timed out reports no cost.

### Reading the comparison

`comparison.md` lists what each run found, by phase, severity and case.

- **Judge the unjudged findings first,** on both sides, against the code at the
  reviewed commit. Until then the comparison leaves out claims that either
  configuration contributed.
  - A finding that repeats a known claim in new words: add its title and
    description to that claim's `otherWordings`. The command matches by shared
    words and misses about one repeat in four.
  - A new finding: add it as a claim, with the names of the configurations it was
    `foundIn` (`before`, not the folder `before-run-1`).

  Then run the comparison again with `--results`.

- **Read the matches too** before a decision rests on them. Shared words can
  mislead, and a match marked "ambiguous" had a second candidate with another
  label.
- **"Change" means a chance under 5%** of a difference at least that large
  between two identical configurations. "No change shown" can still hide one: a
  change needs at least six reviews that moved, counted once per pair of runs. Add
  more runs of each configuration to look closer. Two identical runs share only
  about half of their valid findings, so one pair shows large effects only.

## Pull request process

1. **Branch from `main`** with a descriptive prefix (`feat/`, `fix/`, `docs/`,
   `ci/`, `chore/`)
2. **Keep PRs focused** — one logical change per PR
3. **Run the full local check** (test, lint, format, build, docker build)
   before pushing
4. **Use a Conventional Commit PR title** (`feat: …`, `fix: …`) — PRs are
   squash-merged and the title becomes the changelog entry
5. **Required checks must pass** — the CI workflow runs format, lint, tests,
   build, and a Docker build smoke step

## Issues

- **Bug reports** and **feature requests**: open a GitHub issue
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
