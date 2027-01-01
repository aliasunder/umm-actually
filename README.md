# umm-actually

[![CI](https://img.shields.io/github/actions/workflow/status/aliasunder/umm-actually/ci.yml?branch=main&logo=github&label=CI&cacheSeconds=43200)](https://github.com/aliasunder/umm-actually/actions/workflows/ci.yml)
[![Image scan: Trivy](https://img.shields.io/badge/image_scan-Trivy-1904da?logo=trivy)](https://github.com/aliasunder/umm-actually/actions/workflows/trivy.yml)
[![GitHub Release](https://img.shields.io/github/v/release/aliasunder/umm-actually?cacheSeconds=43200)](https://github.com/aliasunder/umm-actually/releases)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub_Marketplace-7c3aed?logo=github)](https://github.com/marketplace/actions/umm-actually)

LLM-powered pull request review as a GitHub Action. One consolidated review per PR with inline findings, powered by any model on [OpenRouter](https://openrouter.ai).

umm-actually posted this finding on a PR in its own repository, and it was fixed before the merge:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/finding-dark.webp">
  <img src="./assets/finding-light.webp" width="776" alt="Inline comment by the umm-actually bot on src/config.ts: a high-severity finding that an empty conventions_budget_tokens fails the run instead of taking its documented default, with a failure scenario and a collapsed suggested fix">
</picture>

## What it does

- Reviews the PR diff **and traces changed code into its callers** — regressions and pre-existing bugs in affected code are findings, not noise
- Reads your repo's conventions file (`AGENTS.md` by default) and reviews against it
- Posts one consolidated PR review when there are inline findings, with comments anchored to diff lines; completed runs also update a status comment, including when there are no findings
- **Reads your replies** — the next review gets the findings already posted on the PR, with your replies. Rejecting or deferring one also tells the model when to leave out the same kind of defect elsewhere (see [Replying to findings](#replying-to-findings))
- Structured output end to end: every finding carries a category, severity, confidence, and a concrete failure scenario
- **Drops non-findings before they post** — findings that conclude "no bug here" (an `N/A — …` title, a "no action needed" suggestion, a "…is correct" title) are filtered deterministically
- Model-agnostic via OpenRouter — pick your model, see your per-call costs; every finding comment carries an `umm-actually · <model>` byline naming the model that produced that finding
- Findings outside the diff on files the model was given (e.g. callers of changed code), findings in a changed file whose diff path can't take an inline comment, and every in-diff finding when GitHub rejects the inline review are posted as standalone comments on the PR
- PRs with oversized diffs are skipped gracefully with a body-only review stating the reason. For a diff over half the token budget, that review also gives the comment that raises the budget for the PR (see [Settings for one PR](#settings-for-one-pr))
- Reports as its **own branded check run** in the PR checks list — the App's avatar, the outcome as the check title (findings count, clean pass, or skip reason), and a details page carrying the summary and per-run cost
- Surfaces the review context in the workflow job summary — files seen, how much of the conventions file reached the model, which `priority_docs` were included, the token budget breakdown, and how many findings each filter step dropped

## Setup

umm-actually runs as a Docker-based action. It needs a GitHub token (for fetching the diff and posting the review) and an OpenRouter API key. The steps below use a [GitHub App](https://docs.github.com/en/apps/creating-github-apps), so that reviews come from a bot of your own, with its own name and avatar. To start without one, see [Using GITHUB_TOKEN](#using-github_token), where reviews post as `github-actions[bot]`.

- **What it costs:** OpenRouter charges your key for each review, and every push to a PR starts one. With the default settings, a review of a large PR costs an estimated $0.03 at the default model's [list price](https://openrouter.ai/z-ai/glm-5.3-flash). Some companies that host the model charge several times that price, and setting `phases` to `parallel` or `sequential` can cost about three times as much. The job summary shows what each completed review cost. A review that fails can still be charged.
- **What leaves GitHub:** the PR's diff and whole files from the repository go to OpenRouter and to the company that hosts the model. [SECURITY.md](./SECURITY.md#data-flow--know-what-leaves-github) lists everything that is sent. To use only hosts that do not routinely store it, turn on [Zero Data Retention](https://openrouter.ai/docs/guides/features/zdr) in your OpenRouter privacy settings and choose **ZDR only**.

In an organization, steps 2 to 5 need an organization owner or someone allowed to manage its Apps.

1. Create an [OpenRouter API key](https://openrouter.ai/settings/keys). To cap what reviews can spend, set a credit limit on the key.
2. Start [registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) under the account or organization that owns the repository. In the form, clear **Active** under **Webhook**.
3. In the same form, set these repository permissions, then create the App:
   - **Contents:** Read-only
   - **Pull requests:** Read and write
   - **Checks:** Read and write (optional), for a check run of its own with the App's avatar
4. On the App's settings page, copy the client ID and generate a private key, which downloads as a `.pem` file.
5. On the same page, choose **Install App** and install it on the repository.
6. Under the repository's **Settings → Secrets and variables → Actions**, add three secrets: `OPENROUTER_KEY` with the OpenRouter key, `UMM_CLIENT_ID` with the client ID and `UMM_PRIVATE_KEY` with the contents of the `.pem` file.
7. Add the workflow below to the default branch, for example as `.github/workflows/review.yml`.

## Usage

```yaml
name: Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: read

jobs:
  review:
    runs-on: ubuntu-latest
    if: >-
      (
        github.event_name == 'pull_request' &&
        github.event.pull_request.head.repo.full_name == github.repository &&
        github.event.pull_request.user.login != 'dependabot[bot]'
      ) ||
      (
        github.event_name == 'issue_comment' &&
        github.event.issue.pull_request &&
        contains(fromJSON('["OWNER", "MEMBER", "COLLABORATOR"]'), github.event.comment.author_association) &&
        startsWith(github.event.comment.body, '@umm review')
      )
    # Keep this block at the job level. At the workflow level, every PR comment
    # would cancel a running review, including comments the condition above skips
    concurrency:
      group: review-${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    steps:
      # A comment event does not include the PR's commit, so this step looks it up.
      # For a fork's PR it returns nothing, which keeps the fork's code out of a
      # job that holds secrets
      - name: Find the commit to review
        id: pr-head
        if: github.event_name == 'issue_comment'
        env:
          GH_TOKEN: ${{ github.token }}
          PR_NUMBER: ${{ github.event.issue.number }}
        run: |
          sha=$(gh api "repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}" \
            --jq 'select(.head.repo.full_name == .base.repo.full_name) | .head.sha')
          echo "sha=${sha}" >> "$GITHUB_OUTPUT"

      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          # Empty for a fork's PR, so this step checks out the default branch
          ref: ${{ github.event.pull_request.head.sha || steps.pr-head.outputs.sha }}

      - uses: actions/create-github-app-token@acaece7d8da19e4b5d04e168913c70a76932682e # v3.5.0
        id: app-token
        with:
          client-id: ${{ secrets.UMM_CLIENT_ID }}
          private-key: ${{ secrets.UMM_PRIVATE_KEY }}

      - uses: aliasunder/umm-actually@v1
        with:
          github_token: ${{ steps.app-token.outputs.token }}
          openrouter_api_key: ${{ secrets.OPENROUTER_KEY }}
```

- **What starts a review:** a PR from one of the repository's own branches gets a review when it is opened, reopened, pushed to or marked ready for review. On any PR, a comment that begins with `@umm review` starts one. Post it in the PR's conversation; a reply in a review thread starts nothing.
- **Who can start one by comment:** the repository's owner, members of the organization that owns it, and collaborators. GitHub may not recognize a member whose membership is private. If a member's comment is skipped, they can make their membership public.
- **PRs from forks and from Dependabot:** opening or pushing to one starts no review, because GitHub withholds the repository's Actions secrets from those runs. An `@umm review` comment starts one. On a fork's PR, the model gets the PR's diff and reads whole files from the default branch, not from the fork.
- **The action's version:** `@v1` runs the newest 1.x release. To stay on one release, see [Versioning](#versioning).
- **Changes to the workflow:** a review started by a comment runs the workflow file on the default branch, so an edit reaches those reviews once it is merged there.
- **Narrowing the App's token:** the token from the `create-github-app-token` step has every permission the App has. If yours has more permissions than [Setup](#setup) lists, add `permission-contents: read` and `permission-pull-requests: write` to that step, and `permission-checks: write` if the App has **Checks**. Requesting a permission the App lacks fails the step.

### Using GITHUB_TOKEN

To run without a GitHub App, follow steps 1, 6 and 7 of [Setup](#setup) with `OPENROUTER_KEY` as the only secret, and change the workflow as follows:

1. Under `permissions`, set `pull-requests: write`.
2. Remove the `actions/create-github-app-token` step.
3. On the `aliasunder/umm-actually` step, set `github_token: ${{ github.token }}`.

Reviews then post as `github-actions[bot]`, without a check run of their own. umm-actually reads every PR comment from `github-actions[bot]` as one of its own earlier findings, so use a GitHub App in a repository where other workflows comment on PRs.

## Inputs

An empty value, such as an unset repo variable, selects the input's default, so a workflow can wire repo variables without fallbacks of its own. There are two exceptions: `github_token` and `openrouter_api_key` are required, and an empty `priority_docs` disables priority docs.

| Input                        | Default                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `github_token`               | _(required)_                | Token for fetching the diff and posting the review. A GitHub App installation token keeps the bot identity. Every PR comment and review thread the token's account starts is read as one of the bot's earlier findings, so use an account that posts nothing else on PRs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `openrouter_api_key`         | _(required)_                | OpenRouter API key. A value with a space or line break inside is refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `model`                      | `z-ai/glm-5.3-flash`        | OpenRouter model slug exactly as listed on openrouter.ai/models, optionally followed by a [routing suffix](https://openrouter.ai/docs/guides/routing/model-variants/overview) such as `:online` (web search). Many companies host the default model, and your code goes to the one OpenRouter picks; [SECURITY.md](./SECURITY.md#the-default-models-and-their-hosts) says what limits that choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `fallback_model`             | `""` _(depends on `model`)_ | Model tried after the primary model's attempts fail (up to two per model). A timed-out primary attempt moves to this model immediately, without retrying the primary. Auth and credit errors (HTTP 401/402/403) stop the review without trying it. `none` = no fallback. Empty = `deepseek/deepseek-v4.1-flash-1214` when `model` is empty or `z-ai/glm-5.3-flash`, with or without a routing suffix such as `:online`; otherwise no fallback                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `request_timeout_seconds`    | `900`                       | Deadline for one model request, in seconds, capped by the time left in `review_timeout_seconds`. When it elapses, the attempt is recorded as `timeout` and the review moves to the fallback model if there is one; a timeout on the last model (the primary, when there is no fallback) may be retried once. The HTTP call is aborted best-effort: a request the provider keeps serving is still billed, and its cost-summary row shows `n/a`. Empty = 900                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `review_timeout_seconds`     | `1500`                      | Shared model-work budget from action start, in seconds, including context preparation, all phases, retries and fallbacks. Completed phases post when it expires, with incomplete coverage identified; the run fails if none completed. Leave room below the workflow job timeout for setup and GitHub publication. External cancellation stops the run at once; unlike the deadline, it does not post completed phases. Empty = 1500                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `max_findings`               | `""` _(uncapped)_           | Cap on posted findings, highest severity first, then highest confidence. Empty = all validated findings post.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `severity_threshold`         | `low`                       | Minimum severity to post: `low` \| `medium` \| `high` \| `critical`. The model is asked to label a severe problem `medium` when the text it was given does not prove it, so a threshold of `high` or `critical` leaves that finding out. Empty = `low`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `conventions_file`           | `AGENTS.md`                 | Repo-relative path to the conventions file included in the prompt (truncated at `conventions_budget_tokens`). When the PR also changes the file, its full text is sent at most once, never twice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `conventions_budget_tokens`  | `8000`                      | Approximate token budget for the conventions file section of the prompt. A file over the budget is truncated to its beginning, with a notice in the prompt. To send the whole file, also list it in `priority_docs`, which reads it in full when the context budget allows. The job summary reports every truncation. The status comment and the check run's details page also report it when the whole file never reached the model. They also report it when the whole file reached the model only because this PR changes the file (or, for a JavaScript/TypeScript conventions file, a file it imports) and the file is not listed in `priority_docs`, since later PRs will see just the truncated beginning. A listed file that stops fitting is reported on the PR where it does not fit. Empty = the 8000 default                                                                                                                   |
| `phases`                     | `combined`                  | How the review dimensions are split across model calls: `combined` (one call carrying every dimension), `parallel` (three focused calls that each read deeper and run side by side, so the review takes about as long as its slowest call), or `sequential` (the same three calls in order, each seeing the earlier calls' findings). `parallel` and `sequential` send roughly triple the prompt tokens. Most of the prompt is the same in each call, so a provider that caches prompts automatically can bill the repeated part at its lower cache-read price. When two calls report findings on overlapping lines of the same file, only the finding with the higher severity is kept, or the higher confidence when their severities match. Empty = `combined`                                                                                                                                                                          |
| `context_budget_tokens`      | `300000`                    | Approximate token budget for the diff plus every file sent in the prompt. A diff over half the budget skips the review. The conventions file has its own budget, `conventions_budget_tokens`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `trace_related_files`        | `true`                      | Add files beyond the diff to the prompt: JavaScript/TypeScript files that import a changed file by relative path (to catch caller regressions) and `.md`/`.json` files that mention a changed file (to catch stale docs). Does not affect `priority_docs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `priority_docs`              | `README.md`                 | Comma-separated repo-relative paths sent to the model in full, with 10% of `context_budget_tokens` reserved for them, independent of `trace_related_files`. Docs not changed in the PR are read first, then changed ones, each in listed order, before changed files can use the budget. Reserved space they don't use goes back to changed files. A doc that doesn't fit the reserve is retried at the end with any budget left, and left out if it still doesn't fit. A doc already sent in full by another part of the prompt is not read again; a changed doc the prompt shows only as a diff can still be read here in full. A changed file excluded from the review diff stays excluded — `diff_exclude_paths` and linguist rules win over this list. Empty = disabled                                                                                                                                                               |
| `max_scan_files`             | `5000`                      | Maximum files each repo scan collects before stopping. There are two scans, both run only when `trace_related_files` is on: JavaScript/TypeScript files for import tracing and `.md`/`.json` files for doc mentions. Files of other types or over `max_scan_bytes` don't count                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `max_scan_bytes`             | `524288`                    | Maximum byte size of a single file in the repo scans; larger files are skipped. It also caps the root `.gitattributes`; a larger one is ignored, so none of its `linguist-generated` rules apply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `max_related_files`          | `15`                        | Maximum import-traced related files to include in review context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `max_related_docs`           | `10`                        | Maximum mention-matched documentation files to include in review context. `priority_docs` entries are never mention-matched and don't count toward this cap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `exclude_paths`              | `""`                        | Comma-separated folder paths, relative to the repo root, excluded from the repo scans (see `max_scan_files`). Files under these folders are invisible to import-tracing and doc-mention matching. Entries match folders only, by full path: `fixtures` skips the top-level `fixtures/` but not `src/fixtures/`. The scans also always skip folders whose names start with `.` and any folder named `node_modules`, `dist`, `build`, `out`, or `coverage`. Changed files in the PR diff and `priority_docs` are never excluded. Empty = no exclusions. Example: `evals, fixtures, test/fixtures`                                                                                                                                                                                                                                                                                                                                            |
| `diff_exclude_paths`         | `""` _(built-in list)_      | Comma-separated folder prefixes or globs removed from the review diff before the token budget check. Excluded files are listed by name in the review output, but their content is not reviewed — excluded is not vetted. Supplied patterns extend a built-in default list of generated artifacts (ecosystem lockfiles, `*.min.js`, `*.min.css`, `*.map` — the classes GitHub's linguist auto-collapses; snapshots are deliberately not defaulted, since GitHub renders them expanded). A leading `none` drops the defaults: `none` alone disables the built-in list (`.gitattributes` linguist-generated exclusions are governed separately by `respect_linguist_generated`), `none, evals/**` replaces the list. Unlike `exclude_paths`, empty means the default list, not "no exclusions". Patterns with more than 2 `*` in one path segment are rejected (`**` segments exempt) — glob matching backtracks exponentially on such shapes |
| `respect_linguist_generated` | `true`                      | Also exclude changed files the repo's root `.gitattributes` marks `linguist-generated=true` (nested `.gitattributes` files are not read). Negated entries (`-linguist-generated`) keep a file reviewable even when the default `diff_exclude_paths` list matches it; explicitly supplied `diff_exclude_paths` patterns always win. Rules are read from the PR head, so a PR changing `.gitattributes` reviews under its own rules — every exclusion is named in the review output                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `cost_summary`               | `true`                      | Write a per-run cost report (model, outcome, duration in seconds, prompt tokens, cached prompt tokens, completion tokens, USD) to the workflow job summary and the check run's details page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `pr_number`                  | `""`                        | PR number override — required only when the triggering event does not identify a PR directly. Empty = taken from the event                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Settings for one PR

To review one PR with other settings, such as a bigger budget for a large diff, comment on it:

```text
@umm review context_budget_tokens=600000
```

The PR's reviews use these settings from then on, and other PRs keep the workflow's. With the workflow under [Usage](#usage), the comment also starts a review.

- **A diff over half the budget:** the skipped review gives the comment to post, with a budget that is big enough. The budget has to fit your model's context window, listed on [OpenRouter](https://openrouter.ai/models), and a larger prompt costs more.
- **What you can set:** every [input](#inputs) except `github_token`, `openrouter_api_key` and `pr_number`.
- **How to write them:** put only settings on the first line, as `name=value` without quotes. Put a space between two settings and commas inside a list: `@umm review phases=parallel diff_exclude_paths=docs/**, evals`. Notes go on the lines below.
- **Whose comments count:** people who can write to the repository. Anyone else's settings are not used, even on their own PR, and the review says so. Settings from an App, such as a coding agent's bot, are ignored without a note.
- **How they combine with the workflow's:** a setting replaces the workflow's value, and an empty one, such as `max_findings=`, works as an empty [input](#inputs) does. Only `diff_exclude_paths` adds to the workflow's list, so an empty one leaves that list as it is. A leading `none` drops that list and the built-in one.
- **Changing them:** post a new comment with every setting you want to keep, because only the newest one counts. A plain `@umm review` changes nothing. An edit starts no review and counts from the next.
- **Ending them:** delete every comment with settings. Deleting only the newest brings back the one before.
- **A wrong setting:** the PR's reviews are skipped, with the reason, until you post a corrected comment or delete the wrong one.
- **What a review used:** its status comment names the settings and links their comment.

## Outputs

| Output           | Description                                                                                                                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findings_count` | Number of new findings posted this run. Non-findings, findings on files the model never saw or that diff exclusion removed, duplicates, findings already posted on an earlier run, and findings below `severity_threshold` are removed before `max_findings` applies; a finding whose post failed is not counted |
| `review_url`     | URL of the submitted review; empty when no review was posted                                                                                                                                                                                                                                                     |
| `model_used`     | Model(s) that answered, as named in OpenRouter's response for each completed phase (the routed model, so a phase that fell back reports the fallback model), comma-separated when phases used different models. Empty when the review was skipped                                                                |
| `skipped_reason` | Non-empty when the review was skipped (e.g. diff too large)                                                                                                                                                                                                                                                      |

## How it works

1. Resolves the PR from the triggering event (supports `pull_request`, `pull_request_target`, and `issue_comment` events) and reads the PR's comments for [settings for that PR](#settings-for-one-pr); once the PR context is known, opens a check run under the token's identity (best-effort — skipped when the token lacks `checks: write`)
2. Fetches the unified diff via the GitHub API — PRs that exceed the API's diff size limit are skipped
3. Reads the conventions file, priority docs within their reserved budget, and changed files; then traces imports and scans docs (`.md`, `.json`) with the remaining budget
4. Builds a structured prompt that wraps PR content in tags with a random suffix, so PR text can't forge a closing tag to place text outside its tag; on re-runs, the newest 100 of the bot's earlier findings are included, with the replies to them (see [Replying to findings](#replying-to-findings)). Sends one request per review phase to OpenRouter (see the `phases` input for dispatch modes)
5. Validates each response. An attempt fails when the response doesn't match a strict Zod schema, when the review has no findings and no account of what it checked, or when a `z-ai/glm-5.3-flash` review's token count shows that the model skipped its reasoning (recorded as `no_reasoning`)
6. Retries after a failed attempt: up to two attempts per model, then the fallback model, if there is one (see `fallback_model` for timeouts and auth errors). A phase whose attempts all fail, or that reaches the shared deadline (`review_timeout_seconds`), is named on the status comment and the check run while the other phases' findings still post; the run fails only when no phase completes
7. Drops non-findings (see [Non-finding filter](#non-finding-filter)) and findings on files the model was never given or that diff exclusion removed (see [Unknown-file filter](#unknown-file-filter)), collapses findings that two phases reported on overlapping lines of the same file, then on re-runs deduplicates against previously posted bot comments (three-tier: positional match by hidden HTML anchor, content match by title similarity within 50 lines in the same file, or title-only match by high title similarity across any file)
8. Filters remaining findings by severity threshold, drops the less severe of two same-category findings that overlap in the same file (at equal severity, the less confident one; when confidence matches too, the one on the later line), and caps if configured
9. Maps findings to inline PR review comments anchored to diff lines, with a snap-to-nearest-hunk fallback
10. Posts one review with inline comments (its body is only a hidden marker); beyond-diff findings, findings in a changed file whose diff path can't take an inline comment, and every in-diff finding when GitHub rejects the inline review post as standalone PR comments; every run upserts a status comment with cross-run totals
11. Completes the check run with the outcome — the conclusion grades the run, not the code:
    - `success` for any completed review (with or without findings — the count is in the check title, and a review that lost a phase says so there too)
    - `neutral` for a skip
    - `failure` only when the pipeline itself errors
    - `cancelled` when the workflow run is cancelled mid-review (the action closes its own check on the way out instead of leaving it in progress)

## Replying to findings

To tell the next review what you decided about a finding, reply on its thread before you push again. A finding that is already posted seldom posts again, whatever the reply says. The reply decides what the model is told to do with the same kind of defect in another place:

| Your reply                                                             | The same kind of defect in another place                                                              |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Fixed** — "Fixed in …", "Already handled"                            | Reported                                                                                              |
| **Rejected** — "Not changing this", "This is intentional", "Won't fix" | Left out where the reason you give is a fact about the code that also holds there. Reported otherwise |
| **Deferred** — "Deferring this to a follow-up change"                  | Reported only on lines the PR adds                                                                    |
| No reply, or any other reply                                           | Reported                                                                                              |

- **Whose replies count:** people who can write to the repository. Only the account is checked, so a reply that a coding agent posts through such a person's account counts as theirs, even when the reply says an agent wrote it. Replies from anyone else, and from other Apps, are not sent to the model.
- **Resolved without a reply:** counts as fixed.
- **Standalone comments:** a finding posted as a PR comment has no thread, so answers to it are not read.
- **A quiet review doesn't confirm a fix:** the model is told to report a finding again when the code still has a defect you called fixed, or contradicts your reason for rejecting it. The duplicate check ([How it works](#how-it-works), step 7) usually drops that report, because it sits where the first one did.
- **Close or similar defects:** the same check can drop a defect in another place, when it sits near an earlier finding or has much the same title.
- **What the model can get wrong:** an answered finding can still come back, and a valid one can be left out along with one you rejected.
- **Seeing what was left out:** search the run log. `findings the model says it left out` is the model's own list of what a reply settled, which can miss one or add one. `dedup suppressed finding` names each finding the duplicate check dropped.

## Non-finding filter

Models sometimes report "findings" that conclude the code is fine — titled `N/A — …` or `…is correct`, with suggestions like "No action needed". The system prompt prohibits these, but models don't always comply, so every finding also passes a deterministic filter before cross-phase and cross-run deduplication, the severity threshold, and the cap. A finding is dropped when:

- its **title**, **failure_scenario**, or **suggestion** starts with a non-finding signal — `N/A`, `not applicable`, `placeholder`, or a separator-delimited confirmation phrase (`none — …`, `not a finding — …`, `no failure — …`, `no concrete failure scenario — …`, `no bug — …`, `no (further) action needed — …`, `no change needed — …`)
- its **title** ends with a declarative confirmation — `…is correct` or `…is accurate` — or starts with a prior-finding resolution confirmation — `Prior (bot) finding(s) addressed/resolved/fixed …`
- its **title** contains a self-negating phrase followed by a separator or end-of-title — `…not actionable`, `…not a defect`, `…not a(n) (real) issue/bug/problem`
- its **failure_scenario** ends with a leaked conclusion — `…no bug` / `…no bug here`, `…not actionable` / `…not a defect` / `…not a(n) (real) issue/bug/problem`, or `…analysis was wrong`

The patterns are deliberately anchored (start-of-field, end-of-field, or separator-delimited) so real findings survive: a scenario like "No failure occurs until the third retry…" or "None of the guards catch this input" never matches. Dropped counts are logged per run (`per-phase finding filters applied to model output`) and appear in the job summary.

## Unknown-file filter

A finding's `file` (the path it is filed on) must name a file the model was given. A finding on any other path is ungrounded, because the model saw nothing there, and is dropped before cross-phase and cross-run deduplication, the severity threshold, and the cap. The model was given:

- paths in diff headers, including renamed-from and deleted paths (findings on renamed-from and deleted paths post as standalone comments)
- changed files, import-traced related files, mention-matched docs, and priority docs
- the conventions file

Files removed by `diff_exclude_paths` or linguist rules are listed by path at the end of the diff, but their content is withheld, so findings on them are dropped too and reported as excluded-file drops. When the conventions file is excluded, it is still sent as the review's conventions, but findings on it are dropped like those on any other excluded file. The filter compares paths and reports drops as follows:

- Paths are normalized before comparison: surrounding whitespace, `.` segments, `..` segments that stay inside the repository, repeated slashes, and a leading or trailing `/` don't affect the match (`./src/x.ts`, `/src/x.ts`, and `src/x.ts` match). Matching is case-sensitive, and only whole paths match: a bare filename or a directory prefix does not.
- A path containing `"` reaches the model with each `"` written as `&quot;` in the tags that wrap each file's content and the conventions file. A diff header prints the decoded path, so each `"` appears as written, and the filter matches that spelling as written. A path whose decoding was rejected keeps the diff's escaped spelling in its header. A model that copies the path from a tag writes `&quot;` into `file`, so a `file` that matches no given path as written, but matches once each `&quot;` becomes `"`, is kept and posts under that decoded path. Each such rewrite is logged at debug level (`resolved escaped finding file to a prompt path`) with the model's spelling and the decoded path.
- Each drop is logged as a warning with the file, line, and category: `dropping finding: file not in prompt context` for a file the model was never given, and `dropping finding: file excluded from the review diff` for an excluded file. The job summary counts each kind per run, in the `Dropped as unknown file` and `Dropped as excluded file` rows.

## Debug logging

To see the model's reasoning behind its findings, set the `LOG_LEVEL` environment variable (not an action input) on the umm-actually step:

```yaml
- uses: aliasunder/umm-actually@v1
  env:
    LOG_LEVEL: debug
  with:
    github_token: ${{ steps.app-token.outputs.token }}
    openrouter_api_key: ${{ secrets.OPENROUTER_KEY }}
```

- **What it logs:** one JSON line per completed review phase, with the message `review phase analysis` and that phase's `analysis` field.
- **Matching a finding:** search the `analysis` text for the finding's title, then for its file path. A finding can have several lines, each led by its title. The model is asked to mark some of them with the next three words.
- **`reached:`** how a failure that needs a certain state, such as a setting or a call order, can happen, from where it starts to the failing line.
- **`shown:`** for a `high` or `critical` finding, the quoted text that proves the part the model was least sure of. `(missing here)` after a quote marks the line that a missing piece, such as a check or an `await`, belongs beside.
- **`blocked:`** the quoted line that prevents the failure, or the quoted test or text that the model first took to be missing. In both cases no finding was posted.
- **Findings already posted:** runs with debug off don't log the reasoning behind a posted finding. Turn debug on and push for a new review, which may not report the same finding. The Actions **Re-run** button replays the original workflow file, without the `env:` line. An `@umm review` comment runs the default branch's, so merge the `env:` line there first.
- **Who can read it:** the analysis quotes repository content, and anyone who can read the workflow's logs can read it. On a public repository, that is everyone.
- **Values:** `debug`, `info` (the default), `warn`, or `error`, in any letter case. Any other value falls back to `info`.

## Versioning

`@v1` points to the newest 1.x release, so a workflow that uses it gets fixes and new features without an edit. To update only when you choose, use a release's commit SHA in its place:

```yaml
- uses: aliasunder/umm-actually@<commit SHA> # <release>
```

A release's commit is linked on its [release page](https://github.com/aliasunder/umm-actually/releases).

These stay the same until v2:

- **Inputs:** names, accepted values, and what an empty one does, except the defaults below
- **Outputs:** names, and when each is empty
- **Settings for one PR:** how the comment is written, whose comments count, and that the settings apply to the PR's later reviews
- **Setup:** the trigger events and the token's permissions
- **The check run:** its name, `umm-actually`, and what passes or fails it
- **The review type:** comments only, never an approval or change request
- **Earlier findings:** the duplicate check recognizes older releases' comments

These can change only in a minor release, such as 1.1 to 1.2, and the [CHANGELOG](./CHANGELOG.md) says so:

- **The default models:** to keep the ones you use now, set `model` and `fallback_model`.
- **Default numbers and exclusion patterns:** token budgets, timeouts, file limits and the default patterns of `diff_exclude_paths`. To keep a number, set its input.
- **What is sent to the model:** a minor release can add to [the current list](./SECURITY.md#data-flow--know-what-leaves-github).

These can change in any release:

- **What a review finds:** the instructions to the model change, so the same PR can get different findings.
- **Text and layout:** comments, the job summary, the cost report and log lines.

## Roadmap

- Under consideration: a `read_file` tool, so the model can read more files before finalizing findings
- Later: bounded multi-step investigation, where the model uses tools to explore the repo before reporting

See the [CHANGELOG](./CHANGELOG.md) for what each release shipped.

## License

[MIT](./LICENSE)
