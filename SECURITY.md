# Security Policy

## Scope

This is a GitHub Action that sends pull request content to an LLM via
[OpenRouter](https://openrouter.ai) and posts the model's findings as a PR
review. The attack surface this repository owns:

- **The action's TypeScript** — event payload parsing, diff parsing, prompt
  assembly, LLM response validation, and review submission
- **Credential handling** — `github_token` and `openrouter_api_key` arrive as
  action inputs (environment variables inside the container); they are never
  logged, persisted, or included in prompts
- **The Docker image** — base image and build stages
- **CI/CD workflows** — GitHub Actions that test and build the image

## Data flow — know what leaves GitHub

By design, the action sends this to the model you configure via OpenRouter:

- the PR's title, description, branch names and diff
- the changed files, and files that import or mention them
- the `conventions_file` (`AGENTS.md` by default) and the `priority_docs` files
  (`README.md` by default)
- earlier PR comments by the account behind `github_token`, and the replies to
  its review comments from people who can write to the repository

With a model slug that ends in `:online`, OpenRouter also runs a web search, so
a search engine receives a query built from part of that content.

Do not run the action on repositories whose code must not be shared with a
third-party model provider. Review [OpenRouter's privacy policy](https://openrouter.ai/privacy)
and the data retention terms of the companies that host your model.

### The default models and their hosts

When `model` is empty or `z-ai/glm-5.3-flash`, with or without a
[routing suffix](https://openrouter.ai/docs/guides/routing/model-variants/overview)
such as `:online`, the content goes to that model. If it gives no usable review,
the content also goes to `deepseek/deepseek-v4.1-flash-1214`, unless you set
`fallback_model` to another model or to `none`. With any other `model`, a second
one receives the content only if you name it in `fallback_model`. A comment from
someone who can write to the repository can change both models for the PR it is
on (see [Untrusted input](#untrusted-input)).

[Many companies host](https://openrouter.ai/z-ai/glm-5.3-flash/providers) these
two models, and OpenRouter picks the company for each request. The action tells
it to use only hosts that [do not collect user data](https://openrouter.ai/docs/guides/routing/provider-selection).
For any other model, only your [OpenRouter privacy settings](https://openrouter.ai/settings/privacy)
limit the hosts. Neither that rule nor your privacy settings cover the web search
of an `:online` slug.

## Untrusted input

PR content (diffs, file contents, titles, descriptions) is untrusted input to
the LLM — prompt injection by a malicious PR is part of the threat model. The
action's blast radius is deliberately narrow: it writes only the PR review, PR
comments and, when the token allows it, its own check run. It executes no code
from the PR, and the recommended token is a GitHub App installation token scoped
to `pull-requests: write` + `contents: read`. A successful injection can mislead
a review into a false comment or into leaving a finding out. It cannot change the
repository. A review without findings is therefore no proof that a PR from an
untrusted author is safe.

Untrusted content is wrapped in delimiter tags carrying a per-run random
suffix (e.g. `<file-a1b2c3d4e5f6>`), so a PR containing a literal closing tag
cannot break out of the wrapper into instruction position — injected text
always stays visibly inside the untrusted-content block.

With `phases: sequential`, each later call reads the earlier calls' findings,
and a malicious PR could get an earlier call to copy a tag it saw into a
finding. That copy is plain text in the later call: the findings sit in tags
whose suffix no earlier call has seen, and every `<` in a finding is escaped.

The tags wrap only what the action puts in the prompt. With a model slug that
ends in `:online`, OpenRouter adds web search results outside any tag, so text
from a web page reaches the model unmarked.

A reply to one of the bot's findings can make the next review leave a finding
out. Only replies from people who can write to the repository reach the model,
and any one of them can do this, on their own PR too. The action checks the
account, not who wrote the reply, so an agent that posts through such a person's
account can do it as well. Every `<` in an earlier finding or a reply is
escaped, so PR text quoted there can't pass for a reply. Resolving a thread,
which a PR's author can do, settles no more than leaving it unanswered.

A comment on a PR can change the settings of that PR's reviews, except the two
credentials and the PR number. So it can raise what a review costs, leave files
or findings out, or send the code to another model and the company that hosts
it. Only comments from people who can write to the repository count. As with
replies, the action checks the account, not who wrote the comment. Branch
protection and required reviews of the workflow files do not cover these
comments.

## Reporting a vulnerability

Please report security issues through
[GitHub's private vulnerability reporting](https://github.com/aliasunder/umm-actually/security/advisories/new)
rather than opening a public issue.

Please include:

- A description of the vulnerability
- Steps to reproduce or a proof of concept
- The potential impact

You should receive an acknowledgment within **48 hours**, and I'll coordinate a
fix before any public disclosure.

## Supported versions

Security fixes go into a new release, and only the newest release is supported.
A workflow that uses `@v1` already runs it. If yours uses a commit SHA, move it to
the newest release's commit before reporting.

| Version                       | Supported |
| ----------------------------- | --------- |
| Newest release                | Yes       |
| Older releases, including 0.x | No        |
