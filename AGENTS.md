# AGENTS.md

<!-- distilled from vault Reference/code-standards-* on 2026-12-29; refresh (merges, keeps hand edits): run the sync-code-standards skill -->

Conventions for everyone who changes umm-actually, agents and people alike.
Edit this file by hand when a convention changes.

## What this project is

A Docker-based GitHub Action that reviews pull requests with an LLM via
OpenRouter and posts one consolidated PR review with inline findings. The
review is diff-anchored but not diff-bounded: changed code is traced into
its callers, and pre-existing bugs in traced code are valid findings.

## Structure

```text
.claude/          # session hooks that run npm ci in a fresh clone or worktree (the rest is gitignored)
action.yml        # action metadata
assets/           # README pictures and the preview card for shared links (its SVG holds the render and upload steps)
Dockerfile        # multi-stage: build → slim runtime
fixtures/         # test fixtures
scripts/
  replay/         # replay command for past pull requests (its README.md); not part of the action image
src/
  main.ts         # entrypoint — reads inputs, wires clients into orchestrate, sets outputs
  config.ts       # action inputs → validated ActionConfig
  logger.ts       # structured JSON logger
  github/         # GitHub I/O: event payload → PrContext, octokit wrappers
  openrouter/     # OpenRouter I/O: default models, requests, response validation, retries, cost
  diff/           # pure transforms over parse-diff output
  context/        # workspace I/O: conventions file, changed files, related files and docs
  review/         # pure review logic; the model call is a function the caller passes in
  orchestrate.ts  # pipeline
```

## Module layering

Pure leaves (`diff/`, `review/`) → I/O clients (`github/`, `openrouter/`,
`context/`) → composition (`orchestrate.ts`) → entry points (`main.ts` for the
action, `scripts/replay/replay.ts` for the replay command). Only the entry
points construct SDK clients and touch real `process.env`, except that
`logger.ts` reads `LOG_LEVEL`. Nothing in `src/` imports from `scripts/`. A
pure module never imports an I/O module, except for types (ESLint enforces
it). Tests are the outermost layer, so only tests import from a `__tests__/`
folder.

Use the official SDKs — don't hand-roll what `@actions/core`,
`@actions/github` (octokit), `@openrouter/agent`, `@openrouter/sdk` (installed
by `@openrouter/agent`), or `parse-diff` already do. Before writing any
parsing or validation helper, check the SDK's utility surface first:
`@actions/core` ships `getBooleanInput`. Our own validation rules live in
`config.ts`. Zod validates the things that are genuinely ours: LLM structured
output and action config.

What the code knows about OpenRouter or GitHub (slugs, endpoint, error shapes)
stays in `openrouter/` or `github/`, and the client there holds no review
logic. An adapter for a second provider is a decision of its own.

Types are colocated with the code that uses them — no standalone types files.
Prefer SDK-provided types.

## Code style

- Prefer functional code over OOP and arrow functions over `function`
  declarations. A file reads top to bottom in the order the work happens: leaf
  helpers sit above their callers, and each outcome is handled in one place. A
  long comment that explains a mechanism means the code needs restructuring.
- Stateful modules use the factory/closure pattern, and a cohesive service
  surface is one object of operations (`githubClient.submitReview(…)`).
  Parsers and config readers export named functions. Each module keeps one
  export style.
- Use the `node:` prefix for built-ins. ESLint enforces `type` over
  `interface`, and `tsc` enforces strict mode and `.js` extensions on relative
  imports. Every `.ts` file outside `fixtures/` compiles in `npm run build`. A
  file that cannot meet the project's strictness gets its own small tsconfig
  wired into the build, never an exemption.
- Exports declare explicit return types. Never use `any`, `as` or `!`
  (`as const` exempt); narrow with runtime guards or schema validation. Prefer
  truthy/falsy checks (`if (value)`) over explicit `!== undefined` comparisons
  unless `null`, `0`, `""` or `false` must stay distinct from `undefined`.
  When later code needs the narrowed type, a `.filter()` callback compares its
  parameter to `undefined` or `null`; `filter(Boolean)` does not narrow. Use
  `Boolean(x)` over `!!x`. Optional chaining and nullish coalescing flatten
  guards (`value?.prop ?? fallback` over guard-then-access).
- Model states in the type system. A result with modes is a discriminated
  union with `never` exhaustiveness, not optional fields documented as
  "present only in mode X". Each fact has one discriminant, so a new case
  becomes a member of that union, never a second result shape with a
  converter. A distinction checked again and again across a module means one
  type holds two things: split the type rather than share a helper. A new or
  changed branch on a union of outcomes uses an exhaustive `switch` naming
  every member, never an `if` plus a ternary whose fallback catches the rest
  unnamed. A param read only for truthiness becomes a `boolean`, never a
  value-or-`""` sentinel. Past `parseConfig`, an absent value is `undefined`
  or `null`, never a placeholder (`""`, `{}`, `"none"`). Prefer type-only
  imports over structural duplication.
- Code is immutable by default; avoid `let`. A `reduce` must return a new
  accumulator each step. When mutation is genuinely needed, add a comment
  justifying it. Prefer the non-mutating array methods
  (`toSorted`, `toSpliced`, `with`, `at(-1)`, `findLast`). A helper never
  mutates its inputs; it returns the new value and types collection params as
  readonly views (`ReadonlyArray`, `ReadonlySet`). Readability outranks
  functional style in any refactor.
- Use explicit names over abbreviations everywhere. A placeholder (`row`,
  `item`) fails whenever a domain noun exists, and a pipeline intermediate
  keeps its domain prefix (`statusInput → statusValues`). Value-returning
  functions name what they return (`getX`, not `ensureX`); side-effect
  functions say what they do; every name carries the noun it acts on, and a
  converter goes input noun → output noun. Never end a name with `Of`
  (`findPhaseResult`, not `phaseResultOf`), and never start one with `with`
  when the function returns an edited value (a callback wrapper keeps it:
  `withDeadline`); rename an existing one only when a change already touches
  it. Every term in a name must make sense to a reader who never saw the
  change's planning. Booleans are named for the affirmative state, and a
  boolean that gates a step is named for that step (`needsPriorityDocFloor`).
  A generic destructured key keeps its source
  (`const { kept: reviewableFiles } = partitionExcludedFiles(…)`). Modules and
  folders are named for what the code does and everything it owns, and a file
  name uses the code's own word.
- Wire names stay at the boundary. Action inputs are `snake_case` and
  `ActionConfig` is `camelCase`; map once in `main.ts`/`config.ts`. An input
  is named for the user's mental model of the switch, not for the
  implementation's flag. When both cost the same, an input takes a maximum
  over a boolean; a genuinely two-valued choice stays a boolean.
- When a function has a primary and a secondary path (first run vs re-run),
  return early from the simpler one. Extract multi-clause conditionals and
  cryptic sub-expressions into named consts.
- Never write a chained ternary (ESLint) or assign a `let` through if/else
  branches; use one `if … return` per branch in a small helper, or one named
  const per decision step. Use `while (condition)` over `for (;;)` + `break`
  when the exit condition fits the loop head.
- Blank lines separate logical steps inside a function. Put one before each
  guard, each step and each commented declaration.
- A function stays at complexity 20 or less and nests at most 4 deep; ESLint
  enforces both. A function a new branch pushes over the limit gets no
  disable. Split out the part being changed first, in its own commit, and
  never extract a helper only to stay under the limit.
- A function whose returned expression spans lines gets a block body `{}`.
  Guard chains get explicit early returns, never a chained `||`/ternary
  expression body.
- Use named params for functions with more than two args, adjacent
  same-typed args, or one literal whose purpose is unclear at the call site.
  When a param only labels a log or report, keep the check a pure predicate
  and let the caller report. Use named records over positional tuples;
  index-aligned parallel arrays become one record per item; destructure an
  object accessed twice or more. When every call site passes
  `() => alreadyComputed`, accept the plain value instead of a thunk.
- `process.env` is never read via raw property access. Action inputs
  (`INPUT_*`) go through `@actions/core` `getInput`/`getBooleanInput`, and the
  event name and payload come from `@actions/github` `context`. Remaining
  ambient environment (`GITHUB_WORKSPACE`, …) goes through the `env-var`
  package, with the env record injectable.
- A new default-on input gets an explicit off value (`false` for a boolean,
  `none` otherwise), never an empty string. A new list input extends its
  shipped default list, and a leading `none` replaces it
  (`diff_exclude_paths`). `priority_docs` is the documented exception, where
  any value replaces the default.
- Decide each comment at write time, and write one (`/** */`) only when it
  is earned:
  1. When the name, params and return type explain the function, write no
     comment.
  2. When something is non-obvious, write a one-line JSDoc stating the
     constraint the signature doesn't convey.
  3. When a comment explains what instead of why, rewrite it as the
     constraint.
  4. When a comment needs more than 2 lines, pick the format the reader
     absorbs quickest (bullets, numbered steps), never multi-paragraph prose.
- Inline comments go directly above the relevant line; keep implementation
  details out of the docstring. Regex constants get doc comments. A guard's
  comment states the scenario, the mechanism, and what breaks without it; an
  undefined term fails. A borrowed standard term gets a one-line gloss and a
  link to its authoritative source.
- Comments carry durable rationale only, never transition history, decision
  narrative or name-choice provenance; a genuine risk of retracing an
  abandoned error is rationale, not history. Every chosen number in workflow
  or action YAML (caps, timeouts) gets its why directly above it. Comment
  prose uses short complete sentences. No sentence opens with a label and a
  colon (`Note:`), and none lacks a subject or a verb, except that a docstring
  may open with its verb ("Parses…"). "It", "one" or "both" never stands for a
  noun that is a sentence away or unwritten.
- Use named constants over bare magic literals, with the one-line why at
  the definition. Scope constants to where they're used.
- A function whose boolean param picks between two behaviors is split in two,
  and the caller owns the gating.
- Decomposition must earn its seams, and DRY targets shared decisions, not
  repeated text: extract one decision that must change in several places
  together, or one worth naming. A one-expression wrapper over an SDK or Zod
  call stays inline even with several call sites (`z.boolean().default(true)`
  at each input). A parameter a function only forwards means the seam is wrong
  — compile configuration once into a factory/closure and pass the resulting
  collaborator. A module boundary needs an independent consumer, so files that
  only import each other belong in one module. A shared helper needs two gates
  before it moves into a shared folder such as `utils/`: zero domain
  knowledge, and either a decision several callers share or a standalone
  primitive describable without naming a caller. A one-caller helper lives in
  its caller's file, unless it is a subject of its own
  (`title-similarity.ts`). Search for a new helper's body first: a copy in
  another file is real duplication.
- When config switches multiply, list them in a declarative registry and
  combine one predicate per switch with AND, never per-flag branching.
- Extract multi-step `.map()`/`.reduce()` callbacks into named functions when
  they nest chains or build intermediates. For assembling an array,
  conditional spreads and `.filter(Boolean)` are both fine. Name non-trivial
  `.filter()` predicates.
- Each try/catch encloses one operation with one failure meaning. Broad
  catch-alls are banned; a bare `try/finally` for resource scoping is fine.
  Use `async/await` over `.catch()` chains.
- Throw on an unreachable null that the type allows, instead of a `?? ""`
  sentinel.
- At the action-input boundary (`config.ts`) an invalid value is rejected and
  a machine-derived value is auto-corrected and reported; a user-authored
  value is never auto-corrected. When one rule can fail in several ways, each
  message states the rule once, then what the input was.
- Required inputs are enforced at every entry point — fail fast at
  boot/load. Making an already-expected value mandatory is a bug fix, not a
  breaking change. Breaking means a documented, supported input or output
  stops working; accidental behaviour can change.
- The README's Versioning section lists what stays the same within a major
  version, and a change to an item on that list is a breaking change. A PR
  that changes an item on its second list, which only a minor release may
  change, names that item in its title.
- `action.yml` and the README never advertise a default or a rejection that
  `config.ts` doesn't perform. A stricter contract is a runtime change first,
  then the docs.
- A guard that cannot engage fails closed: a conventions or config file
  that is present but unparseable is refused with a logged reason, never
  skipped silently; a missing one takes the defaults. A reader whose failure
  only degrades what is read or how it is formatted, such as the root
  `.gitattributes` reader, falls back with a `warn`.
- A misleading error that invites destructive recovery is a bug — detect the
  real condition and refuse honestly at minimum.
- For an external limit that varies per endpoint (a model's context
  window), parse the real limit from the rejection and retry to fit. A
  documented, uniform limit can be a constant.
- LLM-facing contracts (prompt sections, the finding schema) omit an
  optional field whose absence is unambiguous. Keep the field when `0`/`[]`
  is a legitimate value or it names where an item came from. Each result
  field has one meaning, and data from a second source gets its own field.
- Reach for platform built-ins (`URL.parse`, `node:path`) before hand-rolled
  parsing; with none, exact-value comparison beats string surgery. Parse
  genuinely varying structured strings with a declarative, doc-commented regex
  (named groups), not index arithmetic. Dates go through Luxon (`DateTime`),
  never `Date` arithmetic.
- An internal cap on text (`conventionsCharacterCap`) never leaves half a
  surrogate pair at the cut (`toWellFormed()`).
- Lint-enforce mechanically checkable conventions. Prefer curated exceptions
  over blanket bans, and never adopt a rule that fights an established idiom.
- Vet a new dependency's maintainers, release history and downloads before
  adopting it; at negligible adoption with a small core, prefer a local
  implementation. Move off a surface its vendor has replaced while the old one
  still works. Pin dependency overrides to exact versions, and pin a dev tool
  used locally and in CI to one version — never a package manager's current
  version or an npm wrapper fetching an unverified binary.
- An advisory with a patched release gets an override scoped to the parent
  that blocks it, dropped once the parent's range admits the fix. With no
  patch and a path that never runs, dismiss it with a revisit note.
- Prefer simple over clever, and before settling, ask whether fewer moving
  parts do the job. A dead-code claim is proven by enumerating every
  trigger, not by log silence.

## Test conventions

- Tests read as a behavioral spec: one focused `it()` per behavior, named so
  a failure identifies the regression without reading the body, and the name
  matches what is actually asserted.
- Create one `const` per test via factory helpers; use `beforeEach` only
  when per-test creation is genuinely impractical.
- Prefer exact assertions over loose matchers. When fixtures and stubs produce
  deterministic results, assert the entire return value or call params, not
  individual fields or `objectContaining`. For a large deterministic string (a
  prompt, rendered output), assert the full section or constant in one
  `toContain`, never several phrase fragments, except where "Review
  instruction authoring" allows a fragment in `phases.test.ts`.
- Under the two-bar rule, a test must (1) fail when the behavior breaks and
  (2) pass only because the intended behavior occurred. Five traps break bar
  2: **silent no-op** (assert the trigger happened, not just that state was
  retained), **wrong-error** (`rejects.toThrow()` with no argument matches ANY
  error — assert the specific message, and make the intended rejection the
  only one possible), **early-return** (assert a side effect only the intended
  path produces), **wrong-item** (assert the specific expected item, not just
  "something came back"), **coincidental equality** (when production and test
  read the same source, both being `undefined` passes — set a predictable
  value and assert it exactly; `expect.any(String)` still matches `""`).
- Deterministic error messages get exact assertions, and ordered results get
  one positional `toEqual` (never `toHaveLength(1)` plus index-based checks).
  A string passed to `toThrow` matches any message that contains it; pass
  `new Error(message)`, which Vitest compares whole. A looser neighboring test
  is never the standard: fix loose siblings in a test file the PR already
  edits as a separate test-only commit, and note loose tests in files the PR
  does not touch as follow-up work.
- A drift-catching test defines the expected prompt text or default in the
  test file and never imports the production constant.
- Assert stub interactions with `toHaveBeenCalledTimes(1)` +
  `toHaveBeenCalledWith(exactArgs)`, not `mock.calls[i][j]` readback. Derive
  an expected value (a resolved path, a URL) in the test with the same
  platform call production makes, never by reading it back out of the call
  log.
- Register cleanup at creation (`onTestFinished`, `afterEach`), never at the
  end of a test body, and remove a temp folder only after everything that
  writes to it has stopped. Use Vitest helpers (`vi.mocked`,
  `vi.restoreAllMocks`) over module-level `let` plumbing.
- `it.each` is only for identical assertion shapes, with labeled case objects
  and `$label` in the title (a bare `%i` placeholder is fine when the
  primitive itself names the case).
- Cover error paths and boundaries (zero, one, empty), not just the happy
  path. For every guard, ask what unrelated change could silently undo it, and
  write the test that catches that erosion. Coverage percentage is not a goal.
- Test helpers and stubs earn their place by removing real duplication, not
  anticipated reuse. A stub must not allow a condition production can't
  produce, and must keep the dimension under test (order, timing, size)
  varied, with decoys where ranking or selection is the behavior.
- For retry and deadline logic, prefer a controllable seam (an injected
  timeout, stubbed client outcomes such as fail-once-then-succeed) over fake
  timers; the policy itself (attempt count, backoff) is usually testable pure.
  When timing is the contract, assert outcomes after advancing the clock,
  never the tick-by-tick schedule. A time limit the test does not check is
  generous: 10 s or more, and about 30 s for a test that runs git or a child
  process.
- Production code never carries test-serving structure (extra branches or
  cache keys that exist only to isolate tests); tests own isolation through
  factories and `vi.resetModules`. One module-scope `env-var` read with a
  default (an endpoint URL that a live test overrides) is allowed outside
  `main.ts` when no other seam makes that test possible. Production type rules
  apply in tests: no `!` (guard or restructure instead), while `?.` array
  access and `?? fallback` are legitimate narrowing.
- When the risky path touches an external system, a real integration with
  blast-radius controls (a write path disabled, throwaway identifiers) beats
  a structural check against a stand-in.
- Test a workflow shell snippet under `bash -e` before committing, and use
  `if/then/fi` over `[ test ] && cmd`.
- When unsure a test can fail for the right reason, mutate the production code
  and watch it fail — for that specific reason. Commit the real work first.
- Filter tests seed data both inside AND outside the filter.
- Stub SDK clients are plain objects injected through factories — no HTTP
  mocking libraries.
- Every test file maps to a real source module. Never create a second test
  file for one module only to mock it differently;
  `vi.mock(path, { spy: true })` keeps the real implementation while one test
  overrides an export and restores it with `mockRestore()`
  (`vi.restoreAllMocks` skips automocked exports). Only test files sit
  directly in `__tests__/`: a module a test imports goes in
  `__tests__/helpers/`, and data the code under test reads goes in
  `fixtures/`. A PR moves the loose helpers it touches.

## Logging & observability

- Use `logger.ts`, never `console.log`. The logger stamps info, warn and error
  entries with the caller's file and line (`source`), so never add a
  hand-maintained module tag. A cap on log field size goes inside `logger.ts`,
  never at each call site.
- A function that logs takes `(params, logger)`, and the logger is required.
  Thread the caller's logger into domain functions.
- An I/O client never truncates its output or returns data that exists only
  for logging; presentation limits belong to the consumer, and the client logs
  at the site. A reason string or error summary the client composes for
  display may cap its own length (`summarizeError`).
- Levels are **error** (failed, needs attention), **warn** (degraded but
  handled — state the fallback taken), **info** (state changes an operator
  cares about), and **debug** (diagnostic detail, off by default). Per-item
  loops log debug; their summary logs info.
- Never log PII, credentials, tokens, or secrets — log identifiers, not
  identity payloads. Redact via destructuring, not `delete` on copies.
- A catch that does not re-throw logs the error AND enough context (path,
  operation) to diagnose from the log alone. Errors log as one self-contained
  `[ErrorName]: message` string; property names are spelled out (`message`,
  not `msg`). A helper that builds text for the PR or the job summary only
  returns that text and takes no logger.
- Code that posts to GitHub logs its decision trail: the inputs it
  considered, what it posted (findings, anchors), and a stated reason
  whenever it skips.
- Internal functions describe what went wrong in their own domain, using the
  module's own names — never name API surfaces or prescribe caller-level
  remediation. Input names (`max_related_files`) belong at the config
  boundary. Self-correction data (the list of valid values) is welcome in a
  message.
- Prevent a failure rather than document its remedy: make an input impossible
  to get wrong, or accept it. Code whose only effect is a clearer message for
  a rare, non-default misconfiguration earns no place when it prevents no
  failure.
- Full detail stays in the run log; text posted to the PR never carries
  internal paths, stack traces or implementation state. The check run's
  failure summary is the exception: it carries `describeError` output. Keep
  the dollar amounts in OpenRouter's error text out of the run log and the
  check run (`summarizeError` removes them), and keep the reason and the reset
  time.
- Reject explicitly instead of normalizing silently when the normalized
  value would post or write the wrong thing. User-supplied identifiers that
  arrive in mixed case (URLs, headers) are compared case-insensitively,
  normalized once at the boundary. That case-folding is not auto-correction.

## Docs

- Docs update in the same PR that alters behavior, including the README, the
  `action.yml` inputs and the AGENTS.md structure tree.
- Adding a concept (env var, input, file, feature) means sweeping every
  doc that lists its peers, and verifying each candidate before deciding it
  needs the change.
- Decide the format at write time. Information gets structured format (table
  for lookups, bullets for parallel items, numbered steps for sequences);
  narrative goes in the PR description, not committed files. A prose paragraph
  over three sentences usually needs one of those formats. Match sibling
  sections in length, put a passage under the heading its reader would look
  for, and state a fact that siblings share once. Write one idea per sentence
  and one action per step; a new requirement bolted onto an existing step
  becomes its own step.
- Setting references (the README input table, `action.yml` descriptions,
  workflow comments) state the knob, its effect, its limits and its valid
  values, and end with the default in the form the README rows use
  (`Empty = 900`). Give the literal value that replaces a default list
  (`none, evals/**`). Never describe a setting by the order of steps the
  code runs. Cut a sentence a neighboring row already carries.
- Factual claims match the implementation. Mechanism words ("retries",
  "caches", "falls back") appear only when the code implements that mechanism,
  and conditional capabilities are stated conditionally. Read another
  company's price or limit on its current page, never from memory. A claim is
  wrong only when this doc's reader would act on it and get a different
  result. Credential copy states the positive inventory — what the action
  reads and what it keeps, anchored to the service that issued each credential
  (GitHub, OpenRouter) — never bare negatives.
- Describe what a feature does, not why someone would use it. Use plain
  words, gloss a jargon term once, and name the concrete referent where the
  reader is (the input's name, not "the setting above"). A procedure opens
  with the reader's motive ("To review only changed files, set…"), while a
  feature description still states the mechanism.
- State a capability affirmatively, with no implicit contrasts or empty
  intensifiers; when a contrast informs, use the additive form ("traces
  callers as well as the diff"). Policing language ("use at your own risk")
  enters a public doc only after the problem it guards against has occurred.
- A correction states the current design directly, with no parenthetical about
  what the old text got wrong. Before cutting "redundant" reviewed copy, check
  why it exists; a behavior change replaces only the clause it made stale.
  Judge a trim by the section it leaves: a heading over one line, a lost lead
  or a feature section cut to a settings link gets its lines back.
- An addition starts from the doc's reader, not from the finding: extend,
  generalize, relocate or cut, never append code detail by reflex. In the
  README's opening sections it must change the reader's decision, and it joins
  an existing item before it becomes a new one. `SECURITY.md` takes only the
  data-flow list and what a vulnerability reporter needs: the scope, what is
  by design, and which protections a bypass would defeat.
- The README offers two setups (a GitHub App, `GITHUB_TOKEN`). Each section
  serves both or names the one it covers, and the second says what it leaves
  out.
- The README describes the current release. Outside Versioning it names no
  release number beyond `@v1`, and one-time upgrade steps go in the PR
  description.
- After editing a section, re-read the whole document, not just the diff, and
  walk it once as each reader the doc serves: a first-time installer, a
  maintainer tuning inputs. Structural self-references ("shown below", "the
  table above") must resolve against the current document. A clarity pass
  keeps vivid, literally true lines in the README's value-proposition copy.
- A feature section that describes intrusive default-on behavior states its
  opt-out inline, not only in the inputs table.
- Marketplace and listing copy reuses the README's claims.
- No internal references in any public artifact — issue/PR numbers,
  task-board IDs, incident dates, deployment names, and investigation
  chronology never enter committed files, PR descriptions, or comments. The
  sync stamp at the top of this file and the generated `CHANGELOG.md` are
  exempt.

## Review instruction authoring

The bot's instructions live in two files:

- `src/review/phases.ts`: the `DIMENSION_*` prompt constants, the CI/workflow
  checks, the reporting rules, and the phase groups each value of the `phases`
  input dispatches
- `src/review/prompt.ts`: the other sections, and the rule for earlier
  findings, which only a re-review sends

**Phase/stage mechanics:** a phase is one model call covering a set of review
dimensions. A stage groups the phases that run concurrently. Stages run in
order, and each later stage sees the earlier stages' findings.

**What each call sends:** every phase of a review sends the same system prompt
and first message, so that the provider can cache them. A `DIMENSION_*`
constant is sent in every call, and once more in the call whose `pass` in
`phases.ts` lists it. Never pass `buildSystemPrompt` or `buildUserPrompt`
anything that differs between phases.

When writing or updating a review instruction, follow this formula — each
element is here because its absence measurably cost findings in live runs:

- **Trigger, not preference.** Action + condition + boundary: "when you see
  X → derive/trace Y → flag if Z. Boundary: keep quiet when W." Preference
  statements ("prefer exact assertions") get skipped; procedural triggers
  fire. The boundary is what separates a finding from noise — never ship a
  trigger without one.
- **Name literal scan targets.** Spell out the exact tokens the model
  should pattern-match in a diff (`toBeTruthy`, `.catch(() => {})`,
  `${VAR:-}`). A rule whose tokens never appear in the instruction text
  relies on concept-matching, which misses.
- **Wrong/Right micro-examples on high-yield rules.** A few-line pair
  steers the model harder than a paragraph of prose. Budget them — the
  system prompt loads on every review call.
- **Proof-of-work coupling for skippable checklists.** A check the model can
  silently skip needs a required enumeration in the `analysis` field of the
  review response schema (`src/review/finding.ts`), which the model fills once
  per phase. Examples are `PROOF_OF_WORK` in `prompt.ts`, and "Proof of work"
  and "Reachability proof" in `phases.ts`.
- **Single-call constraint.** Every check must be resolvable by reasoning
  over the prompt-provided files — no instruction may assume tools, test
  runs, grep, or repository access beyond the prompt context.
- **Drift-guard the load-bearing rules.** Each rule that matters gets an
  assertion in the test file of the module that holds it, `phases.test.ts` or
  `prompt.test.ts` in `src/review/__tests__/` (test-owned strings). Assert a
  new or changed rule whole when part of it tells the model to leave a finding
  out (a boundary, an exemption, "emit no finding"). For any other rule in
  `phases.test.ts`, a targeted, whitespace-normalized fragment is enough.
- **Validate live with a planted finding.** Before trusting a new check,
  plant a violation it should catch on a PR by the repository owner (Self
  Review runs the action built from the PR's branch), verify the catch, then
  revert the plant.
- **Check against main when a rule leaves findings out.** Plant one false
  alarm the rule must drop and one real violation it must keep. Put the same
  plants on a PR cut from main, so main's instructions review them. The test
  counts only when main's review posts the false alarm.
- **Replay past reviews.** To see what a changed instruction does to findings on
  past pull requests, follow `scripts/replay/README.md`.

## CI conventions

- Pin third-party actions to full commit SHAs with a version comment.
- Top-level `permissions: contents: read`; jobs escalate individually.
- Secrets scoped to steps, never job-level env.
- `persist-credentials: false` on checkout unless a push is required.
