import { describe, expect, it } from "vitest"
import {
  CI_WORKFLOW_CHECKS,
  DIMENSION_CODE_QUALITY,
  DIMENSION_CORRECTNESS_SECURITY,
  DIMENSION_SUBTLE_BUGS,
  DIMENSION_TEST_QUALITY,
  REPORTING_RULES,
  resolveStages,
} from "../phases.js"

// Test-owned copies of the phase shapes: drift in a phase's id or in the
// sections it applies fails here rather than passing through the resolver.
const expectedCombinedPhase = { id: "combined", pass: null }

const expectedCorrectnessSecurityPhase = {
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

const expectedConventionsTestsPhase = {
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

const expectedSubtleBugsPhase = {
  id: "subtle-bugs",
  pass: [{ subject: "subtle bug patterns", name: "DIMENSION 4", checklist: DIMENSION_SUBTLE_BUGS }],
}

describe("resolveStages", () => {
  it("resolves combined to one stage of one phase that covers the whole review", () => {
    expect(resolveStages("combined")).toEqual([[expectedCombinedPhase]])
  })

  it("resolves parallel to one stage of the three split phases", () => {
    expect(resolveStages("parallel")).toEqual([
      [expectedCorrectnessSecurityPhase, expectedConventionsTestsPhase, expectedSubtleBugsPhase],
    ])
  })

  it("resolves sequential to three single-phase stages in dimension order", () => {
    expect(resolveStages("sequential")).toEqual([
      [expectedCorrectnessSecurityPhase],
      [expectedConventionsTestsPhase],
      [expectedSubtleBugsPhase],
    ])
  })

  it("rejects an unknown phases value naming the valid modes", () => {
    expect(() => resolveStages("correctness,tests")).toThrow(
      new Error(
        'unknown phases value "correctness,tests" — valid: combined | parallel | sequential',
      ),
    )
  })
})

describe("DIMENSION_CORRECTNESS_SECURITY", () => {
  it("carries the filesystem containment and symlinked-root rules", () => {
    const normalized = DIMENSION_CORRECTNESS_SECURITY.replace(/\s+/g, " ")
    expect(normalized).toContain("realpath-style containment")
    expect(normalized).toContain("a symlinked search root bypasses per-entry validation")
  })

  it("includes the unchanged-doc staleness instruction", () => {
    expect(DIMENSION_CORRECTNESS_SECURITY.replace(/\s+/g, " ")).toContain(
      "When unchanged documentation files are provided as context, check every factual claim in those docs against the current implementation — flag stale descriptions, outdated architecture references, incorrect parameter names, and capability claims that no longer hold.",
    )
  })

  it("includes the multi-path doc coherence walkthrough with its single-path boundary", () => {
    expect(DIMENSION_CORRECTNESS_SECURITY.replace(/\s+/g, " ")).toContain(
      "walk EACH path through the whole document",
    )
    expect(DIMENSION_CORRECTNESS_SECURITY).toContain("Skip this walkthrough for single-path docs.")
  })

  it("requires widened eligibility checks to preserve the old filter's guarantees", () => {
    expect(DIMENSION_CORRECTNESS_SECURITY.replace(/\s+/g, " ")).toContain(
      "the new branch must preserve the guarantees the old filter implicitly provided",
    )
  })
})

describe("DIMENSION_CODE_QUALITY", () => {
  it("carries the structure triggers beyond immutability — optional chaining, thunks, loops, boolean mode params", () => {
    const normalized = DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain("optional chaining (value?.prop ?? fallback)")
    expect(normalized).toContain("accept T directly")
    expect(normalized).toContain("for...of")
    expect(normalized).toContain(
      "A boolean mode parameter → the function does two things; split it",
    )
  })

  it("gates immutability findings on readability, exempting honest-loop mutation", () => {
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      "a const-declared Set/array mutated via .add()/.push() in an honest loop is fine",
    )
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      "readability is the deciding gate",
    )
  })

  it("keeps the conventions-file precedence and no-invented-conventions rule", () => {
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      "it wins on conflict, and do not invent project conventions it doesn't state",
    )
  })

  it("flags side-effect prefixes on value-returning functions with a call-site boundary", () => {
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      "Side-effect prefixes (ensure*, check*, init*, setup*) on functions whose return value callers consume misstate the point — name for the return (getPdfEngine, resolveConfig). Boundary: keep the prefix when every call site in the provided files ignores the return (a true ensure-invariant).",
    )
  })

  it("flags manual string surgery when a stdlib parser exists, with Wrong/Right pair", () => {
    const normalized = DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain("Built-ins over manual string surgery")
    expect(normalized).toContain("split/slice/index arithmetic")
    expect(normalized).toContain('Wrong: req.originalUrl.split("?")[0] ?? req.originalUrl')
    expect(normalized).toContain("URL.parse(req.originalUrl")
  })

  it("exempts the comparison that narrows a .filter() callback from the truthy-check trigger", () => {
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      '- !== undefined / !== null guards where 0, "", and false are not legitimate values for the type → truthy/falsy check. Boundary: keep the explicit comparison when falsy values are meaningful for correctness, or when a .filter() callback compares its own parameter, which narrows the type as filter(Boolean) does not.',
    )
  })

  it("keeps why-comments out of the long-comment signal", () => {
    expect(DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")).toContain(
      "a long explanatory comment is a signal to simplify the code instead. Boundary: a why-comment on a limit, a constant or an outside contract (a vendor quirk, a wire format) stays.",
    )
  })

  it("carries docs and comment concision triggers with a trim-safety boundary", () => {
    const normalized = DIMENSION_CODE_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain(
      "Docs and comment concision — name the unnecessary content and the drift",
    )
    expect(normalized).toContain("Doc-comment padding restates the signature")
    expect(normalized).toContain("Rationale duplication:")
    expect(normalized).toContain("never merge two distinct claims into one")
  })
})

describe("DIMENSION_TEST_QUALITY", () => {
  it("names the loose matchers as scan targets and demands the exact derivable value", () => {
    const normalized = DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain(
      "toBeTruthy, toBeDefined, toBeNull, toBeGreaterThanOrEqual(0), toBeGreaterThan(0), expect.anything(), expect.stringMatching, expect.any(, expect.objectContaining,",
    )
    expect(normalized).toContain("the test must assert the exact value")
  })

  it("carries the objectContaining boundary for nondeterministic fields", () => {
    const normalized = DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain(
      "objectContaining boundary: keep when omitted fields are nondeterministic",
    )
    expect(normalized).toContain("not test-owned (third-party params)")
  })

  it("accepts a loose matcher on the control call that proves a guard caused an empty result", () => {
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      "A loose matcher is also enough for a control call, such as expect(list(root).length).toBeGreaterThan(0) beside expect(list(outside)).toEqual([]). It shows that the function returns results when the guard does not fire, which answers the early-return trap, so it is no wrong-item pass.",
    )
  })

  it("flags an expected outcome that changed under a title or description of unchanged behavior", () => {
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      "Flag an existing test whose expected outcome changed while the PR title or description says behavior stays the same (a refactor, a rename); folding it() blocks into it.each can hide such a change. Boundary: a stricter assertion of the same outcome is not a change, and neither is one the title or description names.",
    )
  })

  it("sends every coverage gap through the missing-claim search", () => {
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      'Report each gap with the specific untested scenario, after the search that "Missing is a claim to check" asks for.',
    )
    expect(REPORTING_RULES).toContain("- Missing is a claim to check:")
  })

  it("names all four two-bar traps including wrong-item", () => {
    const normalized = DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")
    expect(normalized).toContain("silent no-op")
    expect(normalized).toContain("wrong-error")
    expect(normalized).toContain("early-return")
    expect(normalized).toContain("wrong-item")
  })

  it("requires every changed it() to be enumerated in the analysis field", () => {
    // Lives in the test dimension, not the shared proof-of-work section, so
    // phases without the test dimension do not enumerate tests they are not
    // reviewing
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      'Proof of work: for each new or changed it() block in a test file, add one line to the "analysis" field naming the test, what the exact expected value would be, and whether the test asserts that exact value — a test you did not enumerate is a test you did not check.',
    )
  })

  it("guards against false positives on optional chaining and loop-bounds continue", () => {
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      'Do NOT flag these as violations: "?." array access and "?? fallback"',
    )
    expect(DIMENSION_TEST_QUALITY.replace(/\s+/g, " ")).toContain(
      "type narrowing, not a silent no-op",
    )
  })
})

describe("DIMENSION_SUBTLE_BUGS", () => {
  it("checks step and job names, with descriptions and doc comments, against the code path", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      'Quote each sentence of every description, doc comment, and step or job name in changed files, extract its factual claims ("sorted by X", "creates X if missing", "requires Z", "returns empty array, not an error"), and trace each claim to the code path.',
    )
  })

  it("carries the SQL, merge-asymmetry, and TOCTOU sub-checks", () => {
    const normalized = DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")
    expect(normalized).toContain("COUNT(*) vs COUNT(DISTINCT)")
    expect(normalized).toContain(
      "apply filters and limits equivalently to each source BEFORE merging",
    )
    expect(normalized).toContain("TOCTOU gaps between stat/readdir")
  })

  it("flags position searches whose guard drops a match at position 0", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      'a "> 0" test on indexOf, lastIndexOf, findIndex or search, which drops a match at position 0 (write ">= 0"). Boundary: do not flag code that needs something before the match (a dotfile, items[index - 1]), or that says it skips position 0.',
    )
  })

  it("flags a cached value that ignores the parameter it was computed from", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      "a module-level variable that keeps one value computed from a parameter and returns it to later calls whatever they pass (cached ??= read(path)). Boundary: do not flag a Map keyed by that parameter or a function that takes none.",
    )
  })

  it("flags a failed read that falls back to the destructive branch", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      'a failed read, parse or lookup whose fallback (a catch, "??") selects the branch that deletes, overwrites, skips a check or grants access. "Not set" (ENOENT, an absent key) may take that fallback, unless it opens access. "Could not read" (EACCES, a parse error) must fail or take the other branch.',
    )
  })

  it("requires mechanism language to be earned by the implementation", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      "Mechanism language must be earned",
    )
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      "a per-call fallback is not a state transition",
    )
  })

  it("checks structural self-references in docs against the current document", () => {
    expect(DIMENSION_SUBTLE_BUGS.replace(/\s+/g, " ")).toContain(
      "must resolve against the current document after restructuring",
    )
  })
})

describe("CI_WORKFLOW_CHECKS", () => {
  it("names the contexts an if: condition cannot read, and the one a step can", () => {
    expect(CI_WORKFLOW_CHECKS.replace(/\s+/g, " ")).toContain(
      "- if: conditions reference only available contexts: never secrets, and never env in a job-level if:. A step's if: can read its own env.",
    )
  })

  it("flags a false test that ends a script or function under bash -e", () => {
    expect(CI_WORKFLOW_CHECKS.replace(/\s+/g, " ")).toContain(
      '- run: blocks survive bash -e — a false "[ test ] && cmd" ending a script or function fails the step; use if/then/fi.',
    )
  })
})

describe("REPORTING_RULES", () => {
  it("bans silent skipping and keeps pre-existing findings reportable", () => {
    const normalized = REPORTING_RULES.replace(/\s+/g, " ")
    expect(normalized).toContain("No silent skipping")
    expect(normalized).toContain('prefix the description "Pre-existing:"')
    expect(normalized).toContain("No environment-specific dismissals")
  })

  it("requires an entry for every runtime state and limits what may block a finding", () => {
    const expectedReachabilityRule = [
      '- Reachability proof: when a failure_scenario needs a runtime state (a value, a setting, a call order, an interleaving), trace that scenario from its entry to the failing line and add one line to "analysis" before reporting:',
      "<finding title> — reached: <entry> → <failing line>",
      "An entry is a call site in the provided files, an input the function's own signature or docs accept, an input an attacker can send, a setting the code reads, a documented step, or a call that can fail or return that value.",
      "For an interleaving, <entry> also names the await, callback, thread or second process that lets the other step in.",
      "When a line stops the scenario for every entry (an early return, a schema .parse(), a default, a catch that prevents the failure), write",
      '<finding title> — blocked: <path>: "<line>"',
      "and emit no finding; a recorded block is not a silent skip.",
      "Wrong: report that a worker reply of nextPage: 0 skips pages, when the same function parses the reply with z.int().positive().",
      'Right: no finding, and this "analysis" line: Reject a zero nextPage — blocked: src/reply.ts: "nextPage: z.int().positive()"',
      "Boundary: only a quoted line blocks. Code you were not shown lowers confidence and never blocks. A function that fails for an input its own signature accepts is reached through that signature, even when no provided caller exists or the only caller checks first. Never block because the failure is rare, small, cheap or limited to the worst reasonable input size.",
    ].join(" ")

    expect(REPORTING_RULES.replace(/\s+/g, " ")).toContain(expectedReachabilityRule)
  })

  it("tells the model never to describe a removed diff line as present or added there", () => {
    expect(REPORTING_RULES.replace(/\s+/g, " ")).toContain(
      '- Removed lines: a diff line marked "-" is gone from that place after this change, so never describe it as present or added there.',
    )
  })

  it("requires a search before a missing-claim finding, and says what does not count as found", () => {
    const expectedMissingClaimRule = [
      "- Missing is a claim to check: before you report that a case has no test, that a document, comment or description lacks something, or that an edit dropped it, look for it in the provided files.",
      "For a test, that is an assertion about the same case, in any provided test file, that would fail if that case broke. A test that only runs the same code does not count.",
      "For text, search the same section, the place it links to, or the comment on the constant it names: where the reader who needs it looks next.",
      'When you find it, write the blocked: line above, quoting it, and emit no finding. Otherwise add a line to "analysis" that starts with the finding\'s title and names the files you searched.',
      "Boundary: this rule does not cover a weak assertion or an unrealistic fixture, so report those as usual. A fact in another document that this text does not link to does not count. Text that the conventions file requires in that place, and two passages that contradict each other, are findings.",
    ].join(" ")

    expect(REPORTING_RULES.replace(/\s+/g, " ")).toContain(expectedMissingClaimRule)
  })

  it("defines the blocked: line before the missing-claim rule points back to it", () => {
    const normalized = REPORTING_RULES.replace(/\s+/g, " ")
    const blockedLinePosition = normalized.indexOf('blocked: <path>: "<line>"')
    const missingClaimPosition = normalized.indexOf("write the blocked: line above")

    expect(blockedLinePosition).toBeGreaterThanOrEqual(0)
    expect(missingClaimPosition).toBeGreaterThan(blockedLinePosition)
  })

  it("requires same-pattern sweep when a trigger fires, with a scope boundary", () => {
    const normalized = REPORTING_RULES.replace(/\s+/g, " ")
    expect(normalized).toContain(
      "Same-pattern sweep: when a trigger fires on changed code, scan the rest of that file and the provided related files",
    )
    expect(normalized).toContain("sweep the specific pattern that fired, not all dimensions")
  })
})
