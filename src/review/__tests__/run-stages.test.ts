import { afterEach, describe, expect, it, vi } from "vitest"
import { createTestLogger, logsWithMessage } from "../../__tests__/test-logger.js"
import type { StructuredReviewResult } from "../../openrouter/client.js"
import type { Finding } from "../finding.js"
import type { ReviewPhase } from "../phases.js"
import { AllPhasesFailedError, runStages as dispatchStages, type RunPhase } from "../run-stages.js"
import { makeFinding } from "./make-finding.js"

const runStages = (
  params: Omit<Parameters<typeof dispatchStages>[0], "remainingReviewMs"> & {
    remainingReviewMs?: () => number
  },
  logger: Parameters<typeof dispatchStages>[1],
) => {
  return dispatchStages({ remainingReviewMs: () => Infinity, ...params }, logger)
}

const makePhase = (id: string): ReviewPhase => {
  return { id, pass: null }
}

const makeResult = (overrides: Partial<StructuredReviewResult> = {}): StructuredReviewResult => {
  return {
    review: { analysis: "", findings: [] },
    modelUsed: "test/model",
    attempts: [],
    ...overrides,
  }
}

type RecordedCall = { phase: string; priorFindings: Finding[] }

/** A runPhase stub answering each phase id from a fixed table; records
 *  every call so dispatch order and prior findings can be asserted whole. */
const makeRunPhase = (
  responses: Record<string, () => Promise<StructuredReviewResult> | StructuredReviewResult>,
) => {
  const calls: RecordedCall[] = []
  const runPhase: RunPhase = async ({ phase, priorFindings }) => {
    calls.push({ phase: phase.id, priorFindings })
    const respond = responses[phase.id]

    if (!respond) throw new Error(`stub: no response for phase ${phase.id}`)
    return respond()
  }
  return { runPhase, calls }
}

const captureRejection = async (pending: Promise<unknown>): Promise<unknown> => {
  try {
    await pending
    return undefined
  } catch (error) {
    return error
  }
}

const phaseA = makePhase("a")
const phaseB = makePhase("b")
const phaseC = makePhase("c")

afterEach(() => {
  vi.useRealTimers()
})

describe("runStages", () => {
  it("does not invoke any phase when the review deadline has already expired", async () => {
    const { runPhase, calls } = makeRunPhase({})
    const rejection = await captureRejection(
      runStages(
        { stages: [[phaseA], [phaseB]], runPhase, remainingReviewMs: () => 0 },
        createTestLogger(),
      ),
    )
    expect(calls).toEqual([])
    expect(rejection).toBeInstanceOf(AllPhasesFailedError)
    if (!(rejection instanceof AllPhasesFailedError)) throw new Error("expected phase failure")
    expect(rejection.outcomes).toEqual(
      [phaseA, phaseB].map((phase) => ({
        phase,
        status: "failed",
        error: new Error("not attempted: review deadline exceeded"),
        deadlineExceeded: true,
      })),
    )
  })

  it("keeps a completed stage and skips later stages when the review deadline expires", async () => {
    const budget = { remaining: 100 }
    const result = makeResult()
    const { runPhase, calls } = makeRunPhase({
      a: () => {
        budget.remaining = 0
        return result
      },
    })
    const outcomes = await runStages(
      {
        stages: [[phaseA], [phaseB], [phaseC]],
        runPhase,
        remainingReviewMs: () => budget.remaining,
      },
      createTestLogger(),
    )
    expect(calls).toEqual([{ phase: "a", priorFindings: [] }])
    expect(outcomes).toEqual([
      { phase: phaseA, status: "completed", result },
      ...[phaseB, phaseC].map((phase) => ({
        phase,
        status: "failed",
        error: new Error("not attempted: review deadline exceeded"),
        deadlineExceeded: true,
      })),
    ])
  })

  it("propagates deadlineExceeded from a phase error to the outcome", async () => {
    const resultA = makeResult()
    const deadlineError = Object.assign(new Error("review deadline exceeded"), {
      deadlineExceeded: true,
    })
    const { runPhase } = makeRunPhase({
      a: () => resultA,
      b: () => Promise.reject(deadlineError),
    })

    const outcomes = await runStages({ stages: [[phaseA, phaseB]], runPhase }, createTestLogger())

    expect(outcomes).toEqual([
      { phase: phaseA, status: "completed", result: resultA },
      {
        phase: phaseB,
        status: "failed",
        error: deadlineError,
        deadlineExceeded: true,
      },
    ])
  })

  it("starts a stage's later phases together 20 seconds after the first, and returns outcomes in phase order", async () => {
    vi.useFakeTimers()
    const resultA = makeResult({ modelUsed: "model/a" })
    const resultB = makeResult({ modelUsed: "model/b" })
    const resultC = makeResult({ modelUsed: "model/c" })
    const deferredA = Promise.withResolvers<StructuredReviewResult>()
    const deferredB = Promise.withResolvers<StructuredReviewResult>()
    const { runPhase, calls } = makeRunPhase({
      a: () => deferredA.promise,
      b: () => deferredB.promise,
      c: () => resultC,
    })
    const callA = { phase: "a", priorFindings: [] }
    const callB = { phase: "b", priorFindings: [] }
    const callC = { phase: "c", priorFindings: [] }

    const pending = runStages({ stages: [[phaseA, phaseB, phaseC]], runPhase }, createTestLogger())
    await vi.advanceTimersByTimeAsync(19_999)
    expect(calls).toEqual([callA])

    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual([callA, callB, callC])

    deferredB.resolve(resultB)
    deferredA.resolve(resultA)
    expect(await pending).toEqual([
      { phase: phaseA, status: "completed", result: resultA },
      { phase: phaseB, status: "completed", result: resultB },
      { phase: phaseC, status: "completed", result: resultC },
    ])
  })

  it.each([
    { label: "completes", respondToFirstPhase: () => makeResult() },
    {
      label: "fails",
      respondToFirstPhase: () => Promise.reject(new Error("model exploded")),
    },
  ])(
    "starts the later phases without waiting out the lead when the first one $label",
    async ({ respondToFirstPhase }) => {
      vi.useFakeTimers()
      const { runPhase, calls } = makeRunPhase({
        a: respondToFirstPhase,
        b: () => makeResult(),
        c: () => makeResult(),
      })

      // The clock never moves, so a wait for the lead would hang this test
      await runStages({ stages: [[phaseA, phaseB, phaseC]], runPhase }, createTestLogger())

      expect(calls.map((call) => call.phase)).toEqual(["a", "b", "c"])
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it("sets no lead for a stage with one phase", async () => {
    vi.useFakeTimers()
    const deferredA = Promise.withResolvers<StructuredReviewResult>()
    const { runPhase, calls } = makeRunPhase({
      a: () => deferredA.promise,
      b: () => makeResult(),
    })

    const pending = runStages({ stages: [[phaseA], [phaseB]], runPhase }, createTestLogger())
    expect(calls.map((call) => call.phase)).toEqual(["a"])
    expect(vi.getTimerCount()).toBe(0)

    deferredA.resolve(makeResult())
    await pending
    expect(calls.map((call) => call.phase)).toEqual(["a", "b"])
  })

  it("passes every earlier stage's raw findings to the next stage", async () => {
    const findingA = makeFinding({ title: "From a" })
    const findingB = makeFinding({ title: "From b", line: 20 })
    const { runPhase, calls } = makeRunPhase({
      a: () => makeResult({ review: { analysis: "", findings: [findingA] } }),
      b: () => makeResult({ review: { analysis: "", findings: [findingB] } }),
      c: () => makeResult(),
    })

    await runStages({ stages: [[phaseA], [phaseB], [phaseC]], runPhase }, createTestLogger())

    expect(calls).toEqual([
      { phase: "a", priorFindings: [] },
      { phase: "b", priorFindings: [findingA] },
      { phase: "c", priorFindings: [findingA, findingB] },
    ])
  })

  it("drops non-findings before threading them to the next stage", async () => {
    const realFinding = makeFinding({ title: "Real defect" })
    const nonFinding = makeFinding({
      line: 20,
      title: "N/A — the guard is correct",
    })
    const { runPhase, calls } = makeRunPhase({
      a: () => makeResult({ review: { analysis: "", findings: [realFinding, nonFinding] } }),
      b: () => makeResult(),
    })

    await runStages({ stages: [[phaseA], [phaseB]], runPhase }, createTestLogger())

    expect(calls).toEqual([
      { phase: "a", priorFindings: [] },
      { phase: "b", priorFindings: [realFinding] },
    ])
  })

  it("keeps a sibling's result when one phase in the stage fails", async () => {
    const resultA = makeResult()
    const failure = new Error("model exploded")
    const { runPhase } = makeRunPhase({
      a: () => resultA,
      b: () => Promise.reject(failure),
    })

    const outcomes = await runStages({ stages: [[phaseA, phaseB]], runPhase }, createTestLogger())

    expect(outcomes).toEqual([
      { phase: phaseA, status: "completed", result: resultA },
      { phase: phaseB, status: "failed", error: failure },
    ])
  })

  it("throws an error carrying the outcomes when the only phase fails", async () => {
    const failure = new Error("model exploded")
    const { runPhase } = makeRunPhase({ a: () => Promise.reject(failure) })

    const rejection = await captureRejection(
      runStages({ stages: [[phaseA]], runPhase }, createTestLogger()),
    )

    if (!(rejection instanceof AllPhasesFailedError)) {
      throw new Error("expected an AllPhasesFailedError")
    }
    expect(rejection.message).toBe("every review phase failed: a: [Error]: model exploded")
    expect(rejection.outcomes).toEqual([{ phase: phaseA, status: "failed", error: failure }])
  })

  it("names every failure in the message when nothing completed", async () => {
    const { runPhase } = makeRunPhase({
      a: () => Promise.reject(new Error("boom a")),
      b: () => Promise.reject(new Error("boom b")),
    })

    const stagesFailure = runStages({ stages: [[phaseA], [phaseB]], runPhase }, createTestLogger())
    await expect(stagesFailure).rejects.toThrow(
      new AllPhasesFailedError([
        { phase: phaseA, status: "failed", error: new Error("boom a") },
        { phase: phaseB, status: "failed", error: new Error("boom b") },
      ]),
    )
    await expect(stagesFailure).rejects.toMatchObject({
      name: "AllPhasesFailedError",
      message: "every review phase failed: a: [Error]: boom a; b: [Error]: boom b",
    })
  })

  it("skips later stages after an auth/credit abort and reports their phases as not attempted", async () => {
    const resultA = makeResult()
    const abort = Object.assign(new Error("HTTP 401"), { keyRejected: true })
    const { runPhase, calls } = makeRunPhase({
      a: () => resultA,
      b: () => Promise.reject(abort),
      c: () => makeResult(),
    })

    const outcomes = await runStages(
      { stages: [[phaseA, phaseB], [phaseC]], runPhase },
      createTestLogger(),
    )

    expect(calls.map((call) => call.phase)).toEqual(["a", "b"])
    expect(outcomes).toEqual([
      { phase: phaseA, status: "completed", result: resultA },
      { phase: phaseB, status: "failed", error: abort },
      {
        phase: phaseC,
        status: "failed",
        error: new Error("not attempted: an earlier phase aborted on an auth/credit error"),
      },
    ])
  })

  it("names the skipped phases in a warning after a key rejection", async () => {
    const logger = createTestLogger()
    const keyRejection = Object.assign(new Error("HTTP 402"), { keyRejected: true })
    const { runPhase } = makeRunPhase({
      a: () => Promise.reject(keyRejection),
    })

    await captureRejection(runStages({ stages: [[phaseA], [phaseB], [phaseC]], runPhase }, logger))

    expect(
      logsWithMessage(logger, "skipping remaining review stages after an auth/credit abort"),
    ).toEqual([
      {
        level: "warn",
        message: "skipping remaining review stages after an auth/credit abort",
        data: { skippedPhases: ["b", "c"] },
      },
    ])
  })

  it.each([
    { label: "an ordinary failure", failure: new Error("HTTP 500") },
    // The client sets keyRejected on every error it throws, so only its value
    // may decide the skip
    {
      label: "a failure with keyRejected: false",
      failure: Object.assign(new Error("HTTP 500"), { keyRejected: false }),
    },
  ])("does not skip later stages after $label", async ({ failure }) => {
    const resultC = makeResult()
    const { runPhase, calls } = makeRunPhase({
      a: () => Promise.reject(failure),
      c: () => resultC,
    })

    const outcomes = await runStages({ stages: [[phaseA], [phaseC]], runPhase }, createTestLogger())

    expect(calls.map((call) => call.phase)).toEqual(["a", "c"])
    expect(outcomes).toEqual([
      { phase: phaseA, status: "failed", error: failure },
      { phase: phaseC, status: "completed", result: resultC },
    ])
  })

  it("throws before any call when there are no stages", async () => {
    const { runPhase, calls } = makeRunPhase({ a: () => makeResult() })

    await expect(runStages({ stages: [], runPhase }, createTestLogger())).rejects.toThrow(
      new Error("no review phases to run"),
    )
    expect(calls).toEqual([])
  })

  it("logs each phase's completion or failure under its id, with a completed phase's analysis at debug", async () => {
    const logger = createTestLogger()
    const findingA = makeFinding()
    const { runPhase } = makeRunPhase({
      a: () => {
        return makeResult({
          review: {
            analysis: 'Guard the empty name — src/greeter.ts: "return name.trim()"',
            findings: [findingA],
          },
          modelUsed: "model/a",
          attempts: [
            {
              model: "model/a",
              outcome: "accepted",
              promptTokens: 1,
              cachedPromptTokens: 0,
              completionTokens: 1,
              costUsd: null,
              durationMs: 1,
              errorSummary: null,
            },
          ],
        })
      },
      b: () => Promise.reject(new Error("boom")),
    })

    await runStages({ stages: [[phaseA, phaseB]], runPhase }, logger)

    expect(logger.messages).toEqual([
      {
        level: "info",
        message: "review phase completed",
        data: {
          phase: "a",
          modelUsed: "model/a",
          totalAttemptCount: 1,
          findingsCount: 1,
        },
      },
      {
        level: "debug",
        message: "review phase analysis",
        data: {
          phase: "a",
          analysis: 'Guard the empty name — src/greeter.ts: "return name.trim()"',
        },
      },
      {
        level: "warn",
        message: "review phase failed",
        data: { phase: "b", error: "[Error]: boom" },
      },
    ])
  })

  describe("the findings a model says it left out", () => {
    const LEFT_OUT_MESSAGE = "findings the model says it left out"

    it.each([
      {
        label: "on a line of its own",
        analysis: [
          "src/a.ts: traced greet",
          "- Left out: src/a.ts:4 — Close the handle — Fixed in abc1234",
          "Left out: src/b.ts:9 — Escape the name — Won't fix.",
          "src/c.ts: nothing to report",
        ].join("\n"),
        leftOutEntries: [
          "Left out: src/a.ts:4 — Close the handle — Fixed in abc1234",
          "Left out: src/b.ts:9 — Escape the name — Won't fix.",
        ],
      },
      {
        label: "inside a one-line analysis",
        analysis:
          "src/a.ts: traced greet. Left out: src/a.ts:4 — Close the handle — Fixed in abc1234 left out: src/b.ts:9 — Escape the name — Won't fix.",
        leftOutEntries: [
          "Left out: src/a.ts:4 — Close the handle — Fixed in abc1234",
          "left out: src/b.ts:9 — Escape the name — Won't fix.",
        ],
      },
      {
        label: "cut at 300 characters when the rest of the analysis follows",
        analysis: `Left out: src/a.ts:4 — Close the handle${" and more".repeat(100)}`,
        leftOutEntries: [`Left out: src/a.ts:4 — Close the handle${" and more".repeat(29)}`],
      },
      {
        // The text before the emoji is 299 characters, so the cut falls between
        // the emoji's two UTF-16 code units
        label: "with a replacement character when the cut splits an emoji",
        analysis: `Left out: src/a.ts:4 — ${"x".repeat(276)}😀 and more`,
        leftOutEntries: [`Left out: src/a.ts:4 — ${"x".repeat(276)}\uFFFD`],
      },
    ])("logs each one $label", async ({ analysis, leftOutEntries }) => {
      const logger = createTestLogger()
      const { runPhase } = makeRunPhase({
        a: () => makeResult({ review: { analysis, findings: [] } }),
      })

      await runStages({ stages: [[phaseA]], runPhase }, logger)

      expect(logsWithMessage(logger, LEFT_OUT_MESSAGE)).toEqual([
        { level: "info", message: LEFT_OUT_MESSAGE, data: { phase: "a", leftOutEntries } },
      ])
    })

    it("logs nothing when the analysis names none", async () => {
      const logger = createTestLogger()
      const { runPhase } = makeRunPhase({
        a: () => makeResult({ review: { analysis: "nothing was left out here", findings: [] } }),
      })

      await runStages({ stages: [[phaseA]], runPhase }, logger)

      expect(logsWithMessage(logger, "review phase completed")).toHaveLength(1)
      expect(logsWithMessage(logger, LEFT_OUT_MESSAGE)).toEqual([])
    })
  })
})
