# Changelog



















## [1.0.1] — 2026-12-27

### Bug Fixes

- No dollar amounts in the error text of a refused review (#248)

### Documentation

- Issue forms, a pull request template and a Trivy badge (#247)
- Picture of a finding and badges in the README, and a preview card for shared links (#246)
- Update CHANGELOG.md for v1.0.0

### CI / Infrastructure

- Gitleaks, markdownlint, knip and five lint rules (#245)

### Other Changes

- Npm, corepack and yarn removed from the action's image, and a vulnerability scan (#244)

## [1.0.0] — 2026-12-27

### Features

- **replay:** Choice of cases by id, and a short replay in the guide (#234)
- GLM 5.3 Flash as the default model, with a DeepSeek V4.1 Flash fallback (#240)
- **review:** Search before a missing-claim finding, and loose matchers accepted on control calls (#208)
- Replies to earlier findings in the next review round (#205)
- Shared, cacheable prompt for the calls of a split review (#182)
- Cached prompt tokens in the cost summary (#168)

### Bug Fixes

- **review:** Line numbers in the file text the model reads (#209)
- Startup errors that name every input as the workflow spells it (#236)
- OpenRouter's listed slug for the default model (#235)
- **review:** High severity only for proven findings, and confidence as the tie-break (#202)
- Retry for a GLM 5.3 Flash review written without reasoning, and a new provider choice for each retry (#220)
- Retry for a review that comes back blank (#177)
- **review:** Reachability proof for findings that depend on a runtime state (#174)

### Refactoring

- Separate context assembly step in the review pipeline (#187)

### Documentation

- Versioning policy for 1.x, v1 in the examples, and cost and data notes in Setup (#242)
- Replies that an agent posts through a maintainer's account (#232)
- Guarded example workflow and complete setup steps in the README (#238)
- Update CHANGELOG.md for v0.5.2

### CI / Infrastructure

- Self-review of the pull request's head commit (#243)

### Maintenance

- Replay command that scores prompt and model changes on past reviews (#180)
- **deps-dev:** Patched minimatch and cross-spawn, minimatch override removed (#183)
- **deps-dev:** Bump the development group with 2 updates (#167)
- **deps:** Bump actions/create-github-app-token from 3.4.0 to 3.5.0 (#166)
- **deps:** Bump node from `115c028` to `57701ab` (#165)

## [0.5.2] — 2026-12-19

### Documentation

- Update CHANGELOG.md for v0.5.1

### Maintenance

- **deps-dev:** Bump the development group with 5 updates (#164)
- **deps:** Bump @openrouter/agent (#163)
- **deps:** Bump node from `dc26ae9` to `115c028` (#162)

## [0.5.1] — 2026-12-10

### Documentation

- Update CHANGELOG.md for v0.5.0

### Maintenance

- **deps:** Bump the production group with 2 updates (#160)
- **deps-dev:** Bump the development group with 3 updates (#161)
- **deps:** Bump actions/setup-node from 7.1.0 to 7.2.0 (#159)
- **deps-dev:** Bump the development group with 6 updates (#158)

## [0.5.0] — 2026-11-27

### Features

- **openrouter:** Review requests through the Agent SDK, with each attempt's duration in the cost report (#143)

### Documentation

- Update CHANGELOG.md for v0.4.13

### Maintenance

- **deps-dev:** Bump the development group with 3 updates (#156)
- **deps:** Bump the production group with 2 updates (#155)
- **deps:** Bump actions/create-github-app-token from 3.3.0 to 3.4.0 (#154)

## [0.4.13] — 2026-11-20

### Documentation

- Update CHANGELOG.md for v0.4.12

### Maintenance

- **deps-dev:** Bump the development group with 5 updates (#153)
- **deps:** Bump node from `c86ecea` to `dc26ae9` (#152)
- **deps:** Bump @openrouter/sdk (#151)
- **deps:** Bump docker/login-action from 4.7.0 to 4.8.0 (#148)
- **deps:** Bump @openrouter/sdk (#149)
- **deps-dev:** Bump vitest (#150)

## [0.4.12] — 2026-11-07

### Documentation

- **agents:** Refresh code standards from the vault notes (#139)
- Update CHANGELOG.md for v0.4.11

### Maintenance

- **deps:** Bump node from `0e0ff40` to `c86ecea` (#140)
- **deps:** Bump @openrouter/sdk (#141)
- **deps-dev:** Bump the development group with 3 updates (#142)

## [0.4.11] — 2026-11-03

### Documentation

- Update CHANGELOG.md for v0.4.10

### Maintenance

- **deps:** Bump undici from 6.29.0 to 6.29.1 (#137)
- **deps:** Bump docker/login-action from 4.6.0 to 4.7.0 (#134)
- **deps:** Bump the production group with 2 updates (#135)
- **deps-dev:** Bump the development group with 5 updates (#136)
- **deps:** Bump actions/create-github-app-token from 3.2.0 to 3.3.0 (#131)
- **deps-dev:** Bump the development group across 1 directory with 8 updates (#128)
- **deps:** Bump actions/setup-node from 7.0.0 to 7.1.0 (#132)
- **deps:** Bump the production group across 1 directory with 2 updates (#133)

### Other Changes

- **deps:** Override minimatch to 11.0.4 to clear GHSA-g3hv-75wg-m249 (#138)

## [0.4.10] — 2026-10-01

### Features

- **openrouter:** Tag client log lines with the review phase (#120)

### Bug Fixes

- **diff:** Decode git-quoted paths from the PR diff (#125)
- **review:** Resolve escaped finding paths and drop findings on an excluded conventions file (#124)
- Describe both related-doc reasons and stop sending a full conventions file twice (#123)
- **deps:** Bump brace-expansion to 5.0.12 (#119)
- **deps:** Bump undici to 6.29.0 (#117)

### Refactoring

- Clear readability pauses in the client, orchestrator, and entrypoint (#121)

### Documentation

- **agents:** Refresh the code standards from the shared standards notes (#116)
- Update CHANGELOG.md for v0.4.9

### Maintenance

- **hooks:** Install dependencies at session start and worktree entry (#118)

## [0.4.9] — 2026-09-29

### Features

- Treat an empty input as its default and match defaults to what workflows run (#114)
- Report conventions-file truncation on the PR (#108)

### Bug Fixes

- **openrouter:** Retry a context-overflow 400 with an output ceiling that fits (#110)
- Tie each beyond-diff finding to its source file block (#109)

### Documentation

- Correct and clarify the input and output descriptions (#112)
- Update CHANGELOG.md for v0.4.8

### Maintenance

- **lint:** Enforce declaration-guard spacing and set Prettier to 100 columns (#107)
- **deps:** Bump docker/setup-buildx-action from 4.3.0 to 4.4.1 (#104)
- **deps:** Bump docker/build-push-action from 7.3.0 to 7.4.0 (#103)
- **deps:** Bump node from `2fe369e` to `0e0ff40` (#102)
- **deps:** Bump @openrouter/sdk in the production group (#105)
- **deps-dev:** Bump the development group with 4 updates (#106)

### Other Changes

- Assert each log message's full entry list instead of containment (#111)

## [0.4.8] — 2026-09-24

### Bug Fixes

- **context:** Reserve priority-doc budget before changed files (#101)
- **review:** Attribute findings to their routed model (#100)

### Documentation

- Update CHANGELOG.md for v0.4.7

### Maintenance

- **deps:** Bump the production group with 2 updates (#97)
- **deps-dev:** Bump the development group with 3 updates (#98)

## [0.4.7] — 2026-09-19

### Features

- Add conventions_budget_tokens input (#99)

### Documentation

- Update CHANGELOG.md for v0.4.6

## [0.4.6] — 2026-09-17

### Bug Fixes

- **prompt:** State the response envelope in prose for schema-dropping providers (#96)

### Documentation

- Update CHANGELOG.md for v0.4.5

## [0.4.5] — 2026-09-17

### Bug Fixes

- Publish partial reviews before the job timeout (#95)

### Documentation

- Update CHANGELOG.md for v0.4.4

## [0.4.4] — 2026-09-15

### Features

- Title-only dedup tier for re-anchored duplicate findings (#94)

### Documentation

- Update CHANGELOG.md for v0.4.3

## [0.4.3] — 2026-09-12

### Bug Fixes

- Close the branded check run as cancelled when the job is cancelled (#93)
- Advance to the fallback model on a timed-out attempt instead of retrying the primary (#92)

### Documentation

- Update CHANGELOG.md for v0.4.2

## [0.4.2] — 2026-09-11

### Documentation

- Update CHANGELOG.md for v0.4.1

### Maintenance

- **deps:** Bump @openrouter/sdk in the production group (#90)
- **deps:** Bump node from `ba849c6` to `2fe369e` (#89)
- **deps-dev:** Bump the development group with 5 updates (#91)

## [0.4.1] — 2026-09-08

### Features

- Exclude generated files from the review diff by default (#88)

### Documentation

- Update CHANGELOG.md for v0.4.0

## [0.4.0] — 2026-09-05

### Features

- Run review phases in parallel or in sequence behind the phases input (#79)
- **review:** Content-based cross-run dedup for shifted/reworded findings (#85)

### Bug Fixes

- **review:** Content dedup follow-ups — coalesceAnchors, titleSimilarity, logging (#86)
- **review:** Filter self-negating findings the model labels not actionable (#84)

### Documentation

- **readme:** Drop the early-development status section (#83)
- Update CHANGELOG.md for v0.3.14
- Update CHANGELOG.md for v0.3.14 (#77)

### CI / Infrastructure

- **release:** Make the release workflow resumable and dispatchable (#78)
- **release:** Fetch full history so release notes can range between tags (#76)

### Maintenance

- Bump default context_budget_tokens from 80K to 300K (#87)
- **deps:** Bump node from `3638d9a` to `ba849c6` (#81)
- **deps:** Bump the production group with 2 updates (#80)
- **deps-dev:** Bump the development group with 4 updates (#82)

## [0.3.14] — 2026-09-02

### Bug Fixes

- Make the per-attempt request deadline authoritative (#75)
- Drop findings whose file the model was never given (#74)
- **release:** Pass previous release as --notes-start-tag (#71)

### CI / Infrastructure

- **release:** Adopt CHANGELOG.md pattern with generated release notes (#72)

### Maintenance

- **deps:** Bump @openrouter/sdk in the production group (#68)
- **deps-dev:** Bump the development group with 3 updates (#69)

## [0.3.13] — 2026-08-27

### Features

- Surface priority-doc skips and token budget in job summary (#70)

## [0.3.12] — 2026-08-27

### Features

- Add priority doc visibility note and budget floor (#67)

### Maintenance

- Add CLAUDE.md as symlink to AGENTS.md (#65)
- Sync code standards from vault (#64)

## [0.3.11] — 2026-08-20

### Features

- Append model attribution to every posted finding comment (#63)

### Maintenance

- **deps:** Bump @openrouter/sdk in the production group (#61)
- **deps:** Bump docker/setup-buildx-action from 4.2.0 to 4.3.0 (#60)
- **deps-dev:** Bump typescript-eslint in the development group (#62)

## [0.3.10] — 2026-08-19

### Features

- Add `exclude_paths` input to prune folders from workspace scan (#59)

## [0.3.9] — 2026-08-18

### Bug Fixes

- Replace SDK AbortSignal.timeout with application-level AbortController (#58)
- Drop false maxScanBytes justification in priorityDocsInContext comment (#57)

## [0.3.8] — 2026-08-18

### Features

- Refresh review instructions from upstream skill updates (#55)

## [0.3.7] — 2026-08-18

### Bug Fixes

- Disable SDK-internal retry so request_timeout_seconds bounds the attempt (#54)
- Never render a file's full text twice in the review prompt (#53)

## [0.3.6] — 2026-08-15

### Bug Fixes

- Add per-attempt request timeout so a hung provider call fails into the retry ladder (#52)

## [0.3.5] — 2026-08-13

### Bug Fixes

- Filter prior-finding resolution confirmations from review output (#51)

### Maintenance

- **deps:** Bump node from `6f7b03f` to `3638d9a` (#48)
- **deps:** Bump @openrouter/sdk in the production group (#49)
- **deps-dev:** Bump the development group with 4 updates (#50)

## [0.3.4] — 2026-08-08

### Maintenance

- **deps:** Bump undici from 6.27.0 to 6.28.0 (#47)
- **deps:** Bump @openrouter/sdk in the production group (#45)
- **deps-dev:** Bump the development group with 2 updates (#46)

## [0.3.3] — 2026-08-04

### Bug Fixes

- Set maxCompletionTokens to prevent truncated structured output (#44)

## [0.3.2] — 2026-08-03

### Bug Fixes

- Log oversized files skipped during workspace scan (#43)

## [0.3.1] — 2026-08-03

### Features

- **review:** Self-describing finding headers (#42)

## [0.3.0] — 2026-07-30

### Features

- Branded check run via Checks API (#41)

### Maintenance

- **deps:** Bump @openrouter/sdk in the production group (#38)
- **deps-dev:** Bump the development group with 3 updates (#39)
- **deps:** Bump actions/checkout from 7.0.0 to 7.0.1 (#37)
- **deps:** Bump docker/login-action from 4.4.0 to 4.6.0 (#36)

## [0.2.0] — 2026-07-27

### Features

- Manual release workflow — one-click version bump and tag (#32)
- Expand review dimension instructions with systematic checks and reporting rules (#31)
- Feed prior bot comments to model for conceptual dedup (#27)
- Extend non-finding filter to title + suggestion fields (#24)
- Doc-staleness context — mention-based reverse-reference scan (#10)
- Quiet re-runs — cross-run dedup, one status comment, no per-run review blocks (#12)
- Request bot as PR reviewer via GraphQL botIds (#11)
- Cross-run finding dedup + updatable summary on re-run (#8)
- Filter non-findings and constrain comment verbosity (#9)
- V1 orchestration pipeline, workflows, and README (#7)
- V1 I/O clients — github, openrouter, workspace context (#3)
- Scaffold V1 — configs, action metadata, pure review core (#1)

### Bug Fixes

- **release:** Correct private-key secret name — RELEASE_APP_PRIVATE_KEY (#35)
- Include changed lockfiles as diff-only — lockfiles starve the context budget (#33)
- Migrate app-id to client-id + add pipeline observability logs (#26)

### Refactoring

- Remove requestBotReview — GitHub silently drops bot reviewer requests (#23)

### Documentation

- **AGENTS:** Distill cross-project code standards from vault (#25)

### CI / Infrastructure

- Skip self-review on dependabot PRs (#21)

### Maintenance

- **deps-dev:** Bump postcss from 8.5.16 to 8.5.23 (#34)
- **deps:** Bump @openrouter/sdk in the production group (#29)
- **deps:** Bump actions/checkout from 7.0.0 to 7.0.1 (#28)
- **deps-dev:** Bump the development group with 3 updates (#30)
- **deps:** Bump docker/setup-buildx-action from 3.12.0 to 4.2.0 (#17)
- **deps:** Bump docker/login-action from 3.7.0 to 4.4.0 (#16)
- **deps:** Bump docker/metadata-action from 5.10.0 to 6.2.0 (#14)
- **deps:** Bump docker/build-push-action from 6.19.2 to 7.3.0 (#13)
- **deps:** Bump actions/setup-node from 6.4.0 to 7.0.0 (#18)
- **deps:** Bump node from `cb4e8f7` to `6f7b03f` (#15)
- **deps-dev:** Bump typescript-eslint in the development group (#20)
- **deps:** Bump @openrouter/sdk in the production group (#19)
- **deps-dev:** Bump the development group with 2 updates (#6)
- **deps:** Bump @openrouter/sdk in the production group (#5)
- Expand dependabot config — npm, github-actions, docker major ignore (#4)
- Remove misleading parseJsonOrNull comment
- Initial commit — license, readme, gitignore
