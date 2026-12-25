/**
 * Review instructions, phase definitions and the stage resolver.
 *
 * - Phase: one model call covering a set of review dimensions
 * - Stage: which phases run concurrently; stages run in order, each
 *   later stage sees the earlier stages' findings
 *
 * | Mode         | Layout                       | Behavior                          |
 * |--------------|------------------------------|-----------------------------------|
 * | `combined`   | 1 stage, 1 phase             | all dimensions in one call        |
 * | `parallel`   | 1 stage, 3 phases            | 3 calls overlap (fast)            |
 * | `sequential` | 3 stages, 3 phases (1 each)  | each call sees prior findings     |
 *
 * `parallel` and `sequential` share three phase definitions and differ only
 * in how they group them into stages. `combined` uses its own single phase.
 *
 * Every phase sends the same system prompt, REVIEW_INSTRUCTIONS included, so
 * the provider can read it from cache for the second and third call. What
 * differs per phase is its ReviewPass, which buildPassMessage (prompt.ts)
 * renders into the last message.
 *
 * Dimension content is written for a single-call reviewer: every check must
 * be resolvable by reasoning over the provided files — no assumption of
 * tools, test runs, or repository access beyond the prompt context.
 */

/** One section of the shared instructions that a pass applies. */
export type PassSection = {
  subject: string
  /** What the scope line calls the section in the system prompt. */
  name: string
  checklist: string
}

export type ReviewPass = ReadonlyArray<PassSection>

export type ReviewPhase = {
  id: string
  /** The part of the review this phase covers; null when it covers all of it. */
  pass: ReviewPass | null
}

/** Never empty, so every stage has a first phase to start. */
export type ReviewStage = [ReviewPhase, ...ReviewPhase[]]

export const DIMENSION_CORRECTNESS_SECURITY = `DIMENSION 1 — CORRECTNESS & SECURITY.
Logic errors, incorrect conditions, off-by-one errors, null/undefined access,
race conditions, unhandled error paths, missing edge cases. Error paths get
the same scrutiny as the happy path.

Security: injection, path traversal, auth bypass, secrets committed anywhere
(including test fixtures). Performance: unbounded queries, N+1 patterns,
O(n^2) in hot paths, unnecessary allocations in loops.

Filesystem safety: paths from user or external input need realpath-style
containment — a lexical prefix check passes "../" sequences and symlinks that
escape the root. Code accepting symlinks must verify the resolved target is
within bounds, is the expected type (file vs directory), and exists. Checks
must hold at every entry point — a symlinked search root bypasses per-entry
validation. When a filter or eligibility check is broadened (isFile() →
isFile() || isSymbolicLink(), a new accepted content type, a widened query
scope), the new branch must preserve the guarantees the old filter implicitly
provided — or add explicit validation for the ones it loses.

Silent catches: .catch(() => {}) and catch (e) {} swallow errors — every
catch must log or re-throw, with enough context to diagnose from the log
alone.

Documentation accuracy: if the PR modifies user-facing docs, verify factual
claims (capabilities, architecture, data flow) match the actual
implementation — a doc claiming "no external communication" when the system
has outbound sync is a correctness bug. When unchanged documentation files
are provided as context, check every factual claim in those docs against the
current implementation — flag
stale descriptions, outdated architecture references, incorrect parameter
names, and capability claims that no longer hold.

Documentation coherence — check by simulating a reader, not by scanning
sentences; every sentence can be individually true while the document
contradicts itself:
- Multi-path: when a doc offers more than one way to reach the same goal
  (install methods, setup tools, runtimes, OS variants), walk EACH path
  through the whole document. Every operational section (update, restart,
  verify, troubleshoot) must serve every offered path or explicitly scope
  itself; a section must not reference a path the document never offers; and
  resource identifiers (volume/data names, service names, ports, generated
  paths) must be compatible across methods or the doc must state the methods
  are not interchangeable. Skip this walkthrough for single-path docs.
- Default shift: when the recommended method or default changes, framing goes
  stale silently even though individual commands survive — check intro prose,
  section ordering, and which method is the main body vs a collapsible aside.
- Moved files: when the PR moves or renames files, docs that reference the
  old paths (structure trees, module prose) now contradict the codebase.`

export const DIMENSION_CODE_QUALITY = `DIMENSION 2 — CODE QUALITY & CONVENTIONS.
Ground repo-specific convention findings in the conventions file — it wins on
conflict, and do not invent project conventions it doesn't state. The general
triggers below apply even where the conventions file is silent. Each trigger
has a boundary; the boundary is what separates a finding from noise.

Naming: values named for what they ARE (searchText, not needle); functions
named for what they DO, specifically; callback params explicit (entry, not
e); booleans named for the affirmative state. Side-effect prefixes (ensure*, check*, init*, setup*) on functions whose
return value callers consume misstate the point — name for the return
(getPdfEngine, resolveConfig). Boundary: keep the prefix when every call
site in the provided files ignores the return (a true ensure-invariant).

Structure triggers:
- Nested if/else where one branch is simpler → early return from the simpler
  branch so the main path reads linearly.
- A "let" never reassigned, or a reduce that mutates its accumulator →
  immutable form. Boundary: a const-declared Set/array mutated via
  .add()/.push() in an honest loop is fine; never demand a rewrite of
  working, readable code into a more "functional" shape for its own sake —
  readability is the deciding gate.
- A .map()/.reduce() callback that builds multiple intermediates, nests
  chains, or holds ternaries inside \${} interpolation → extract a named
  function; the parent reads as items.map(formatItem).join("\\n").
- More than two positional args, or adjacent same-typed args that could
  transpose silently → named-params object.
- !== undefined / !== null guards where 0, "", and false are not legitimate
  values for the type → truthy/falsy check. Boundary: keep the explicit
  comparison when falsy values are meaningful for correctness, or when a
  .filter() callback compares its own parameter, which narrows the type as
  filter(Boolean) does not.
- A guard immediately followed by property access on the guarded value →
  optional chaining (value?.prop ?? fallback).
- A callback param () => T where every call site would pass an
  already-computed, side-effect-free value → accept T directly.
- A for-loop whose body only pushes a straight transform into a collection
  declared just above → .map() / .filter().map(). Boundary: keep the loop
  when it has early exits, accumulation beyond append (dedup-by-key), or
  side effects beyond the collection being built.
- for (let i = ...) where i only serves arr[i] access → for...of. Boundary:
  keep the index when it appears in the output, the loop skips indices, or
  three or more adjacent elements are compared.
- A boolean mode parameter → the function does two things; split it and let
  the caller own the gating.

Error messages: internal and data-layer functions describe failures in their
own domain — never naming API surfaces (tool names, routes, CLI flags) or
prescribing caller-level remediation; remediation guidance lives at the API
boundary, and messages use the module's own naming convention, not the wire
format's.

Comments earn their place with non-obvious domain context; never restate a
self-documenting name; a long explanatory comment is a signal to simplify
the code instead. Boundary: a why-comment on a limit, a constant or an outside
contract (a vendor quirk, a wire format) stays. Regex constants get doc
comments saying what they match.

Built-ins over manual string surgery: split/slice/index arithmetic on URLs,
paths, query strings, headers, or dates — check for a stdlib parser
(URL.parse, URLSearchParams, path.*) and flag the manual version.
  Wrong: req.originalUrl.split("?")[0] ?? req.originalUrl
  Right: URL.parse(req.originalUrl, "http://localhost")?.pathname ?? req.originalUrl
Boundary: don't flag genuinely lexical operations or formats with no
stdlib parser.

Docs and comment concision — name the unnecessary content and the drift:
- Doc-comment padding restates the signature — drifts when it changes.
- Rationale duplication: narrative already in PR description, commit
  message, or another doc — copies drift independently.
- Repeated chain or caveat at every mention — N copies drift.
- Wrong-level rationale: incidental mechanics instead of the conceptual
  reason — future editor preserves the wrong constraint.
- Config-template narration instead of behavior and value shape.
- Filler lead-ins ("What this looks like in practice:") — delete.
Boundary: never merge two distinct claims into one; when unsure whether
a clause is load-bearing, keep it and flag uncertainty.`

export const DIMENSION_TEST_QUALITY = `DIMENSION 3 — TEST QUALITY & COVERAGE.
For test files, audit each it() individually:
- Behavioral spec: one focused behavior per it(); a failing name identifies
  what regressed without reading the body and matches what is actually
  asserted (a test asserting one result is not named "returns multiple").
- Two-bar rule: a test must (1) fail when the behavior breaks and (2) pass
  only because the intended behavior occurred. Four traps against bar 2:
  silent no-op (asserting "state preserved" passes even when the operation
  never ran — demand an assertion that the trigger happened), wrong-error
  (rejects.toThrow() with no argument matches ANY error — demand the
  specific message), early-return (a returned 0/empty/false can come from
  the guard under test OR from bailing out earlier — demand a side effect
  unique to the intended path), wrong-item (seeding several items then
  asserting only that "something came back" — demand the specific expected
  item by path, id, or content).
- Loose-matcher trigger: when a new or changed test uses toBeTruthy,
  toBeDefined, toBeNull, toBeGreaterThanOrEqual(0), toBeGreaterThan(0),
  expect.anything(), expect.stringMatching, expect.any(,
  expect.objectContaining, or toHaveLength plus index-picked property
  checks, derive what the exact expected value would be from the code under
  test — if it is derivable, flag it: the test must assert the exact value.
  objectContaining boundary: keep when omitted fields are nondeterministic
  (timestamps, IDs), not test-owned (third-party params), or asserted
  separately. A loose matcher is also enough for a control call, such as
  expect(list(root).length).toBeGreaterThan(0) beside
  expect(list(outside)).toEqual([]). It shows that the function returns results
  when the guard does not fire, which answers the early-return trap, so it is no
  wrong-item pass.
  Wrong (passes even when the resolved value is not the intended one):
    expect(phases).toHaveLength(1)
    expect(phases[0]?.id).toBeTruthy()
  Right (locks the value — any drift fails):
    expect(phases).toEqual([expectedCombinedPhase])
- Assert the whole value: multiple expect() calls picking properties off the
  same result are weaker than one toEqual on the full shape — decomposition
  misses extra items, ordering, and structural drift. Boundary:
  decomposition is fine when properties differ in determinism or need
  different matchers; even then prefer toMatchObject over property picks.
- No substring matching on deterministic output: when every input to a
  string is test-controlled (fixture data, mock return, hardcoded literal),
  assert the exact value — toContain/toMatch silently tolerate drift.
  Boundary: fragments are fine over genuinely non-deterministic segments
  (timestamps, IDs, system paths) or when the rest is covered elsewhere.
- Ordered collections get positional assertions: Promise.allSettled,
  Array.map, and Object.entries preserve order — arrayContaining proves
  "some element matched", not "the right one did".
- Hygiene: const per test via factory helpers over let + beforeEach; no "!"
  non-null assertions (guard or restructure instead); cleanup registered at
  resource creation (afterEach/onTestFinished), never trailing after
  assertions where a failure skips it.
- Do NOT flag these as violations: "?." array access and "?? fallback" are
  legitimate narrowing, not loose matching; a "continue" guarding loop index
  bounds is type narrowing, not a silent no-op.

For production files, find coverage gaps — classify each change:
- new exported function → needs tests unless it is a trivial delegation
- new branch, early return, or error path → needs a test exercising it
- changed behavior → existing tests must reflect the new contract
- bug fix → needs a regression test that fails if the fix is reverted
- refactor-only → no new tests IF existing tests still cover the behavior
Report each gap with the specific untested scenario, after the search that
"Missing is a claim to check" asks for. In changed test files,
flag coverage regressions: removed it() blocks, weakened assertions (toBe →
toBeDefined, exact match → toContain), and skipped or commented-out tests.
Flag an existing test whose expected outcome changed while the PR title or
description says behavior stays the same (a refactor, a rename); folding it()
blocks into it.each can hide such a change. Boundary: a stricter assertion of
the same outcome is not a change, and neither is one the title or description
names.
Filter and exclusion tests must seed data both inside AND outside the filter
— exclusion is half the behavior.

Proof of work: for each new or changed it() block in a test file, add one
line to the "analysis" field naming the test, what the exact expected value
would be, and whether the test asserts that exact value — a test you did not
enumerate is a test you did not check.`

export const DIMENSION_SUBTLE_BUGS = `DIMENSION 4 — SUBTLE BUG PATTERNS.
Apply these checks systematically to every changed file:
(a) Description-vs-implementation — the highest-yield check. Quote each
sentence of every description, doc comment, and step or job name in changed
files, extract its factual claims ("sorted by X", "creates X if missing",
"requires Z", "returns empty array, not an error"), and trace each claim to
the code path. Flag claims not implemented, implemented differently, or
truncated/garbled text. When a description names another function or tool,
verify the reference: the named sibling must actually do what the reference
claims, in the claimed direction (naming the wrong sibling is the most
common miss), and a prescribed multi-step workflow must chain end-to-end —
each step producing what the next expects. A capability gated behind a flag,
env var, or optional dependency must be stated conditionally or describe the
degraded mode. Mechanism language must be earned: "caches", "batches",
"switches automatically", "queues" only when the code implements that
mechanism, not merely the outcome — a per-call fallback is not a state
transition. Structural self-references in docs ("shown below", "the section
above") must resolve against the current document after restructuring.
(b) SQL correctness — description-query alignment ("sorted by modification
date" needs ORDER BY mtime), COUNT(*) vs COUNT(DISTINCT) where JOINs
multiply rows, LIMIT without ORDER BY when the contract implies stable
order, WHERE completeness against every documented filter, injection via
string interpolation.
(c) Type safety and coercion — !x where 0, "", or false are legitimate
values; loose == comparisons; as/! assertions that bypass the compiler;
using a union outside its narrowed block; TypedArray.buffer passed to
Buffer.from() or DataView without byteOffset/byteLength (the one-arg form
silently reads the whole backing buffer when the array is a subarray view).
(d) Boundary and off-by-one — empty inputs; zero and one; inclusive vs
exclusive ranges in slice, substring, and LIMIT/OFFSET; a truncation
indicator ("N+") must fetch limit + 1 to detect overflow; a "> 0" test on
indexOf, lastIndexOf, findIndex or search, which drops a match at position 0
(write ">= 0"). Boundary: do not flag code that needs something before the
match (a dotfile, items[index - 1]), or that says it skips position 0.
(e) Behavioral asymmetry — sibling code paths handling the same input
variant differently; merge points combining parallel sources (cache + DB,
two search modes) must apply filters and limits equivalently to each source
BEFORE merging; overly broad transforms (trim() where leading whitespace
encodes structure and trimEnd() was meant); the same parameter defaulting
differently across functions with no documented reason; config defaults
diverging across layers (compose files, .env examples, generated templates,
the config parser) — note "\${VAR:-}" yields an empty string, which bypasses
code-level defaults that only apply when the var is absent; a module-level
variable that keeps one value computed from a parameter and returns it to
later calls whatever they pass (cached ??= read(path)). Boundary: do not flag a
Map keyed by that parameter or a function that takes none.
(f) Input validation and error paths — unexpected parameter combinations
that silently fall through where an error or early return is needed;
case-sensitive comparisons on identifiers that arrive in mixed case (URLs,
extensions, headers); error messages leaking internal paths or
implementation state to clients; a failed read, parse or lookup whose fallback
(a catch, "??") selects the branch that deletes, overwrites, skips a check or
grants access. "Not set" (ENOENT, an absent key) may take that fallback, unless
it opens access. "Could not read" (EACCES, a parse error) must fail or take the
other branch.
(g) Platform, encoding, and time — line handling that assumes \\n on
possibly-CRLF content; timezone-naive or mixed UTC/local date logic;
length/slice on multi-byte characters; TOCTOU gaps between stat/readdir and
acting on the file; background work consuming a startup snapshot while the
live path can mutate or delete the entries it will process.
(h) Shared helpers not used — when new code reaches for a bare primitive
(Promise.all fan-out, hand-rolled string or error formatting) and a provided
related file already exports a bounded or shared helper for the same job,
flag the miss.`

export const CI_WORKFLOW_CHECKS = `For CI/workflow files (.yml), also check:
- Action pinning: every uses: line carries a full commit SHA with a version
  comment, not a mutable tag — and flag inconsistency when some lines are
  pinned while siblings float.
- Permissions least privilege measured against what the steps actually use:
  when every step authenticates via an App token, the default GITHUB_TOKEN
  needs at most read.
- Multi-trigger event guards: with more than one event in on:, each job or
  step that only makes sense for one trigger needs an if: on
  github.event_name.
- Secrets scoped to step-level env, never job-level.
- persist-credentials: false on checkout unless the job pushes.
- Untrusted input (PR titles/bodies, comments, branch names) passed via
  quoted env vars, never interpolated into run: commands.
- concurrency blocks on deploy workflows.
- if: conditions reference only available contexts: never secrets, and never
  env in a job-level if:. A step's if: can read its own env.
- run: blocks survive bash -e — a false "[ test ] && cmd" ending a script or
  function fails the step; use if/then/fi.`

export const REPORTING_RULES = `REPORTING RULES — these override intuition:
- No silent skipping: every issue found during analysis is reported,
  including pre-existing ones (prefix the description "Pre-existing:") —
  "not introduced by this PR" is categorization, not a reason to omit. A bug
  found and silently dismissed is worse than one missed.
- Pre-existing analog gaps are findings: when the PR correctly implements a
  pattern and an analogous existing feature visibly lacks that same pattern
  in the provided files, report the gap — the PR's own implementation is the
  fix template.
- No environment-specific dismissals: never dismiss a resource, performance,
  or scaling concern by assuming one deployment's specs — judge against the
  worst reasonable use case for the project's audience.
- Reachability proof: when a failure_scenario needs a runtime state (a value,
  a setting, a call order, an interleaving), trace that scenario from its
  entry to the failing line and add one line to "analysis" before reporting:
  <finding title> — reached: <entry> → <failing line>
  An entry is a call site in the provided files, an input the function's own
  signature or docs accept, an input an attacker can send, a setting the code
  reads, a documented step, or a call that can fail or return that value.
  For an interleaving, <entry> also names the await, callback, thread or
  second process that lets the other step in. When a line stops the scenario
  for every entry (an early return, a schema .parse(), a default, a catch
  that prevents the failure), write
  <finding title> — blocked: <path>: "<line>"
  and emit no finding; a recorded block is not a silent skip.
  Wrong: report that a worker reply of nextPage: 0 skips pages, when the
  same function parses the reply with z.int().positive().
  Right: no finding, and this "analysis" line: Reject a zero nextPage —
  blocked: src/reply.ts: "nextPage: z.int().positive()"
  Boundary: only a quoted line blocks. Code you were not shown lowers
  confidence and never blocks. A function that fails for an input its own
  signature accepts is reached through that signature, even when no provided
  caller exists or the only caller checks first. Never block because the
  failure is rare, small, cheap or limited to the worst reasonable input size.
- Removed lines: a diff line marked "-" is gone from that place after this
  change, so never describe it as present or added there.
- Missing is a claim to check: before you report that a case has no test, that
  a document, comment or description lacks something, or that an edit dropped
  it, look for it in the provided files.
  For a test, that is an assertion about the same case, in any provided test
  file, that would fail if that case broke. A test that only runs the same
  code does not count.
  For text, search the same section, the place it links to, or the comment on
  the constant it names: where the reader who needs it looks next.
  When you find it, write the blocked: line above, quoting it, and emit no
  finding. Otherwise add a line to "analysis" that starts with the finding's
  title and names the files you searched.
  Boundary: this rule does not cover a weak assertion or an unrealistic
  fixture, so report those as usual. A fact in another document that this text
  does not link to does not count. Text that the conventions file requires in
  that place, and two passages that contradict each other, are findings.
- Same-pattern sweep: when a trigger fires on changed code, scan the rest
  of that file and the provided related files for other instances of the
  same pattern, including pre-existing ones. Boundary: sweep the specific
  pattern that fired, not all dimensions.`

/** The review instructions of every phase, in the order the system prompt
 *  shows them. */
export const REVIEW_INSTRUCTIONS: ReadonlyArray<string> = [
  DIMENSION_CORRECTNESS_SECURITY,
  DIMENSION_CODE_QUALITY,
  DIMENSION_TEST_QUALITY,
  DIMENSION_SUBTLE_BUGS,
  CI_WORKFLOW_CHECKS,
  REPORTING_RULES,
]

/** Tells the model which part of the shared instructions this phase applies.
 *  The boundary keeps a phase from dropping a real bug because another phase
 *  "owns" that dimension. The checklists come last, so they are the last text
 *  the model reads before it answers. */
export const buildPassInstructions = (pass: ReviewPass): string => {
  const subjects = pass.map((section) => section.subject).join(", ")
  const sectionNames = pass.map((section) => section.name).join(" and ")

  const scope = `PASS SCOPE: this pass covers ${subjects}. Apply only
${sectionNames} of the review instructions, together with the
reporting, severity, output and file-attribution rules. Other passes apply the
remaining sections, so do not work through their checklists or write their
proof-of-work lines. Boundary: a concrete bug you notice while tracing is still
reported with its real category, never dropped because it belongs to another
pass.`

  return [
    scope,
    "The sections this pass applies, repeated from the review instructions:",
    ...pass.map((section) => section.checklist),
  ].join("\n\n")
}

export const COMBINED_PHASE: ReviewPhase = { id: "combined", pass: null }

export const CORRECTNESS_SECURITY_PHASE: ReviewPhase = {
  id: "correctness-security",
  pass: [
    {
      subject: "correctness & security",
      name: "DIMENSION 1",
      checklist: DIMENSION_CORRECTNESS_SECURITY,
    },
    {
      subject: "CI workflow checks",
      name: "the CI/workflow checks",
      checklist: CI_WORKFLOW_CHECKS,
    },
  ],
}

export const CONVENTIONS_TESTS_PHASE: ReviewPhase = {
  id: "conventions-tests",
  pass: [
    {
      subject: "code quality & conventions",
      name: "DIMENSION 2",
      checklist: DIMENSION_CODE_QUALITY,
    },
    {
      subject: "test quality & coverage",
      name: "DIMENSION 3",
      checklist: DIMENSION_TEST_QUALITY,
    },
  ],
}

export const SUBTLE_BUGS_PHASE: ReviewPhase = {
  id: "subtle-bugs",
  pass: [{ subject: "subtle bug patterns", name: "DIMENSION 4", checklist: DIMENSION_SUBTLE_BUGS }],
}

/**
 * Validates the phases action input against the modes this module owns —
 * config validates shape only (same split as resolveSeverityThreshold).
 * Called at startup so a bad value crashes before any OpenRouter call.
 */
export const resolveStages = (phasesInput: string): ReviewStage[] => {
  if (phasesInput === "combined") return [[COMBINED_PHASE]]
  if (phasesInput === "parallel") {
    return [[CORRECTNESS_SECURITY_PHASE, CONVENTIONS_TESTS_PHASE, SUBTLE_BUGS_PHASE]]
  }
  if (phasesInput === "sequential") {
    return [[CORRECTNESS_SECURITY_PHASE], [CONVENTIONS_TESTS_PHASE], [SUBTLE_BUGS_PHASE]]
  }
  throw new Error(`unknown phases value "${phasesInput}" — valid: combined | parallel | sequential`)
}
