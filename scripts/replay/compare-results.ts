import { findMatchingClaim, type ClaimMatch } from "./match-claims.js"
import type { CaseResult, Claim, ClaimLabel, ReplayedFinding } from "./replay-files.js"

/** One replay of the case set under one configuration. */
export type ReplayRun = { configuration: string; results: CaseResult[] }

type JudgedFinding = { finding: ReplayedFinding; match: ClaimMatch | undefined }

type JudgedCase = { caseId: string; result: CaseResult; findings: JudgedFinding[] }

type JudgedRun = { runLabel: string; configuration: string; cases: JudgedCase[]; run: ReplayRun }

/** A result is reported as a change below this chance of a false alarm. */
const SIGNIFICANCE_LEVEL = 0.05

/** The chance that review-level net changes add up to a total at least this far
 *  from zero when each one was equally likely to go either way.
 *  https://en.wikipedia.org/wiki/Permutation_test
 *  The review is the unit because its claims come from the same few model calls
 *  and rise and fall together. */
export const computeSignFlipProbability = (netChanges: readonly number[]): number => {
  // Maps each reachable total to its probability, one review at a time, so 45
  // reviews need a few hundred entries instead of 2^45 sign patterns
  const totals = netChanges.reduce<ReadonlyMap<number, number>>(
    (reachable, netChange) => {
      const next = new Map<number, number>()
      for (const [total, probability] of reachable) {
        for (const flippedTotal of [total + netChange, total - netChange]) {
          next.set(flippedTotal, (next.get(flippedTotal) ?? 0) + probability / 2)
        }
      }
      return next
    },
    new Map([[0, 1]]),
  )
  const observedDistance = Math.abs(netChanges.reduce((sum, netChange) => sum + netChange, 0))

  return Array.from(totals).reduce((sum, [total, probability]) => {
    return Math.abs(total) >= observedDistance ? sum + probability : sum
  }, 0)
}

/** What decides whether two results may be compared. */
type ResultOrigin = Pick<
  CaseResult,
  "configuration" | "inputs" | "engineTree" | "caseId" | "caseHash"
>

const assertSameCases = (origins: readonly ResultOrigin[]): void => {
  const hashByCaseId = new Map<string, string>()
  for (const result of origins) {
    const knownHash = hashByCaseId.get(result.caseId)

    if (knownHash && knownHash !== result.caseHash) {
      throw new Error(
        `the results of ${result.caseId} come from different versions of the case, so they cannot be compared`,
      )
    }
    hashByCaseId.set(result.caseId, result.caseHash)
  }
}

/** Runs of one name are pooled as repeats, so a run of other code or inputs
 *  under that name would be compared with the wrong side. */
const assertSameConfigurations = (origins: readonly ResultOrigin[]): void => {
  const settingsByName = new Map<string, string>()
  for (const result of origins) {
    const sortedInputs = Object.entries(result.inputs).toSorted(([leftName], [rightName]) => {
      return leftName.localeCompare(rightName)
    })
    const settings = JSON.stringify([result.engineTree, sortedInputs])
    const knownSettings = settingsByName.get(result.configuration)

    if (knownSettings && knownSettings !== settings) {
      throw new Error(
        `the runs named "${result.configuration}" used different engine code or inputs; give each configuration its own name`,
      )
    }
    settingsByName.set(result.configuration, settings)
  }
}

/** Throws when the results cannot be compared. A replay checks this before it
 *  calls a model, because by the time it reports, the run is paid for. */
export const assertComparable = (origins: readonly ResultOrigin[]): void => {
  assertSameCases(origins)
  assertSameConfigurations(origins)
}

/** The cases every run reviewed in full, so each side covers the same work. */
const findComparableCaseIds = (runs: readonly ReplayRun[]): string[] => {
  const reviewedCaseIds = runs.map((run) => {
    return new Set(
      run.results
        .filter((result) => result.outcome.status === "reviewed")
        .map((result) => result.caseId),
    )
  })
  const [firstRun, ...otherRuns] = reviewedCaseIds

  return Array.from(firstRun ?? [])
    .filter((caseId) => otherRuns.every((caseIds) => caseIds.has(caseId)))
    .toSorted()
}

const judgeRuns = ({
  runs,
  claims,
  caseIds,
}: {
  runs: readonly ReplayRun[]
  claims: readonly Claim[]
  caseIds: readonly string[]
}): JudgedRun[] => {
  return runs.map((run, runIndex) => {
    const runNumber = runs
      .slice(0, runIndex + 1)
      .filter((earlierRun) => earlierRun.configuration === run.configuration).length
    const cases = run.results
      .filter((result) => caseIds.includes(result.caseId))
      .map((result) => {
        const caseClaims = claims.filter((claim) => claim.caseId === result.caseId)
        return {
          caseId: result.caseId,
          result,
          findings: result.findings.map((finding) => ({
            finding,
            match: findMatchingClaim({ finding, claims: caseClaims }),
          })),
        }
      })
    return {
      runLabel: `${run.configuration} run ${runNumber}`,
      configuration: run.configuration,
      cases,
      run,
    }
  })
}

const isReproduced = (judgedCase: JudgedCase | undefined, claim: Claim): boolean => {
  return judgedCase?.findings.some(({ match }) => match?.claim === claim) ?? false
}

const countUnjudged = (judgedRun: JudgedRun): number => {
  return judgedRun.cases.flatMap((judgedCase) => judgedCase.findings).filter(({ match }) => !match)
    .length
}

/** The runs to set against each other. The first configuration is the "before"
 *  side of every other one, first run with first run and so on. A single
 *  configuration is compared with its own second run. */
const pairRuns = (judgedRuns: readonly JudgedRun[]): { before: JudgedRun; after: JudgedRun }[] => {
  const runsByConfiguration = Map.groupBy(judgedRuns, (judgedRun) => judgedRun.configuration)
  const [beforeRuns = [], ...afterRunLists] = runsByConfiguration.values()

  if (afterRunLists.length === 0) {
    const [before, after] = beforeRuns
    return before && after ? [{ before, after }] : []
  }

  return afterRunLists.flatMap((afterRuns) => {
    return beforeRuns.flatMap((before, runIndex) => {
      const after = afterRuns[runIndex]
      return after ? [{ before, after }] : []
    })
  })
}

type LabelComparison = {
  before: string
  after: string
  label: ClaimLabel
  pairCount: number
  /** Claims only one side reproduced, over every pair. */
  gained: number
  lost: number
  probability: number
  isChange: boolean
  /** Net change of each review that moved, largest first. */
  netChangeByCase: { caseId: string; netChange: number }[]
  /** True when claims a compared configuration contributed were left out,
   *  because one side still has unjudged findings. */
  leavesOutContributedClaims: boolean
}

const compareLabel = ({
  pairs,
  claims,
  label,
}: {
  pairs: readonly { before: JudgedRun; after: JudgedRun }[]
  claims: readonly Claim[]
  label: ClaimLabel
}): LabelComparison | undefined => {
  const [firstPair] = pairs

  if (!firstPair) return undefined

  // A claim taken from a run is always reproduced by that run. Until both sides
  // are judged, those claims would count as losses of the other side
  const comparedNames = [firstPair.before.configuration, firstPair.after.configuration]
  const hasUnjudgedFindings = pairs.some(({ before, after }) => {
    return countUnjudged(before) > 0 || countUnjudged(after) > 0
  })
  const isContributed = (claim: Claim): boolean => {
    return claim.foundIn.some((name) => comparedNames.includes(name))
  }
  const labelClaims = claims.filter((claim) => claim.label === label)
  const testedClaims = hasUnjudgedFindings
    ? labelClaims.filter((claim) => !isContributed(claim))
    : labelClaims

  const caseChanges = pairs.flatMap(({ before, after }) => {
    return before.cases.map((beforeCase) => {
      const afterCase = after.cases.find((judgedCase) => judgedCase.caseId === beforeCase.caseId)
      const caseClaims = testedClaims.filter((claim) => claim.caseId === beforeCase.caseId)
      const gained = caseClaims.filter((claim) => {
        return !isReproduced(beforeCase, claim) && isReproduced(afterCase, claim)
      }).length
      const lost = caseClaims.filter((claim) => {
        return isReproduced(beforeCase, claim) && !isReproduced(afterCase, claim)
      }).length
      return { caseId: beforeCase.caseId, gained, lost, netChange: gained - lost }
    })
  })
  const probability = computeSignFlipProbability(caseChanges.map((change) => change.netChange))

  return {
    before: firstPair.before.configuration,
    after: firstPair.after.configuration,
    label,
    pairCount: pairs.length,
    gained: caseChanges.reduce((sum, change) => sum + change.gained, 0),
    lost: caseChanges.reduce((sum, change) => sum + change.lost, 0),
    probability,
    isChange: probability < SIGNIFICANCE_LEVEL,
    netChangeByCase: caseChanges
      .filter((change) => change.netChange !== 0)
      .toSorted((left, right) => Math.abs(right.netChange) - Math.abs(left.netChange))
      .map(({ caseId, netChange }) => ({ caseId, netChange })),
    leavesOutContributedClaims: testedClaims.length < labelClaims.length,
  }
}

const compareLabels = (
  judgedRuns: readonly JudgedRun[],
  claims: readonly Claim[],
): LabelComparison[] => {
  const pairsByAfter = Map.groupBy(pairRuns(judgedRuns), ({ after }) => after.configuration)
  const testedLabels: ClaimLabel[] = ["valid", "rebutted"]

  return Array.from(pairsByAfter.values()).flatMap((pairs) => {
    return testedLabels.flatMap((label) => compareLabel({ pairs, claims, label }) ?? [])
  })
}

/** The middle value, or the mean of the middle two. */
const computeMedian = (values: readonly number[]): number => {
  if (values.length === 0) return 0

  const sorted = values.toSorted((left, right) => left - right)
  const upperMiddle = sorted[Math.floor(sorted.length / 2)] ?? 0
  const lowerMiddle = sorted[Math.ceil(sorted.length / 2) - 1] ?? 0
  return (lowerMiddle + upperMiddle) / 2
}

const renderTable = (header: string[], rows: string[][]): string => {
  return [header, header.map(() => "---"), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n")
}

const renderReproduced = (
  { judgedRun, claims }: { judgedRun: JudgedRun; claims: readonly Claim[] },
  label: ClaimLabel,
): string => {
  const caseIds = new Set(judgedRun.cases.map((judgedCase) => judgedCase.caseId))
  const labelClaims = claims.filter((claim) => claim.label === label && caseIds.has(claim.caseId))
  const reproduced = labelClaims.filter((claim) => {
    return judgedRun.cases.some((judgedCase) => isReproduced(judgedCase, claim))
  })
  return `${reproduced.length} of ${labelClaims.length}`
}

const renderRunRow = (judgedRun: JudgedRun, claims: readonly Claim[]): string[] => {
  const { run, runLabel, cases } = judgedRun
  const attempts = run.results.flatMap((result) => result.attempts)
  const recordedCosts = attempts.flatMap(({ costUsd }) => (costUsd === null ? [] : [costUsd]))
  const fallbackPhases = run.results.flatMap((result) => {
    return result.attempts.filter((attempt) => {
      return attempt.outcome === "accepted" && attempt.model !== result.inputs.model
    })
  })
  const countOutcomes = (status: CaseResult["outcome"]["status"]): string => {
    return String(run.results.filter((result) => result.outcome.status === status).length)
  }
  const medianSeconds = computeMedian(cases.map(({ result }) => result.durationMs)) / 1000

  return [
    runLabel,
    countOutcomes("reviewed"),
    countOutcomes("incomplete"),
    countOutcomes("skipped"),
    countOutcomes("failed"),
    ...(claims.length > 0
      ? [
          renderReproduced({ judgedRun, claims }, "valid"),
          renderReproduced({ judgedRun, claims }, "rebutted"),
        ]
      : []),
    String(countUnjudged(judgedRun)),
    `$${recordedCosts.reduce((sum, costUsd) => sum + costUsd, 0).toFixed(2)}`,
    String(attempts.length - recordedCosts.length),
    String(fallbackPhases.length),
    `${medianSeconds.toFixed(0)}s`,
  ]
}

const renderRunSettings = ({ runLabel, run }: JudgedRun): string => {
  const [result] = run.results

  if (!result) return `- ${runLabel}: no results`

  const { inputs, engineCommit } = result
  return `- ${runLabel}: \`${inputs.model}\`, ${inputs.phases}, engine at ${engineCommit.slice(0, 8)}`
}

const renderChange = (comparison: LabelComparison): string => {
  const { before, after, label, pairCount, gained, lost, probability, netChangeByCase } = comparison
  const heading = before === after ? `${before}, run 1 to run 2` : `${before} to ${after}`
  const pairText = pairCount === 1 ? "1 pair of runs" : `${pairCount} pairs of runs`
  const verdict = comparison.isChange ? "**change**" : "no change shown"
  const movedCases = netChangeByCase
    .map(({ caseId, netChange }) => `${caseId} ${netChange > 0 ? "+" : ""}${netChange}`)
    .join(", ")
  const leftOutNote = comparison.leavesOutContributedClaims
    ? " Claims these configurations contributed are left out until every finding is judged."
    : ""

  return `- ${heading}, ${label} claims: ${verdict} (${gained} gained, ${lost} lost over ${pairText}, p = ${probability.toFixed(3)}). Net change per review: ${movedCases || "none"}.${leftOutNote}`
}

const renderFindingGroups = (
  judgedRuns: readonly JudgedRun[],
  {
    groupName,
    hasClaims,
    getGroup,
  }: { groupName: string; hasClaims: boolean; getGroup: (finding: ReplayedFinding) => string },
): string => {
  const rows = judgedRuns.flatMap((judgedRun) => {
    const findings = judgedRun.cases.flatMap((judgedCase) => judgedCase.findings)
    const findingsByGroup = Map.groupBy(findings, ({ finding }) => getGroup(finding))
    return Array.from(findingsByGroup)
      .toSorted(([leftGroup], [rightGroup]) => leftGroup.localeCompare(rightGroup))
      .map(([group, groupFindings]) => {
        const countLabel = (label: ClaimLabel | undefined): string => {
          return String(groupFindings.filter(({ match }) => match?.claim.label === label).length)
        }
        return [
          judgedRun.runLabel,
          group,
          ...(hasClaims ? [countLabel("valid"), countLabel("rebutted"), countLabel("other")] : []),
          countLabel(undefined),
        ]
      })
  })
  const countHeaders = hasClaims ? ["valid", "rebutted", "other", "unjudged"] : ["findings"]
  return renderTable(["run", groupName, ...countHeaders], rows)
}

const renderFindingLine = ({ finding, match }: JudgedFinding): string => {
  const location = `\`${finding.file}:${finding.line}\``
  const verdict = match
    ? `${match.claim.label}${match.ambiguous ? ", ambiguous" : ""}: ${match.claim.title}`
    : "unjudged"
  return `- ${location} ${finding.title} (${finding.phase}, ${finding.severity}) → ${verdict}`
}

const renderCaseDetails = (judgedRuns: readonly JudgedRun[], claims: readonly Claim[]): string => {
  const caseIds = judgedRuns[0]?.cases.map((judgedCase) => judgedCase.caseId) ?? []

  return caseIds
    .map((caseId) => {
      const caseRuns = judgedRuns.flatMap(({ runLabel, cases }) => {
        const judgedCase = cases.find((candidate) => candidate.caseId === caseId)
        return judgedCase ? [{ runLabel, judgedCase }] : []
      })
      const runSections = caseRuns.map(({ runLabel, judgedCase }) => {
        const findingLines = judgedCase.findings.map(renderFindingLine)
        return `${runLabel}:\n\n${findingLines.join("\n") || "- no findings"}`
      })
      const missedClaims = claims.filter((claim) => {
        return (
          claim.caseId === caseId &&
          !caseRuns.some(({ judgedCase }) => isReproduced(judgedCase, claim))
        )
      })
      const missedLines = missedClaims.map((claim) => `- ${claim.label}: ${claim.title}`)
      const missedSection = missedLines.length
        ? [`Claims no run reproduced:\n\n${missedLines.join("\n")}`]
        : []
      return [`### ${caseId}`, ...runSections, ...missedSection].join("\n\n")
    })
    .join("\n\n")
}

const describeOutcome = (result: CaseResult): string => {
  const { outcome } = result
  switch (outcome.status) {
    case "reviewed":
      return "reviewed"
    case "incomplete":
      return `incomplete, without ${outcome.failedPhases.join(", ")}`
    case "skipped":
      return `skipped: ${outcome.reason}`
    case "failed":
      return `failed: ${outcome.error}`
  }
}

/** The whole comparison as Markdown. Claims may be empty, which leaves only the
 *  counts a run produces by itself. */
export const renderComparison = ({
  runs,
  claims,
}: {
  runs: readonly ReplayRun[]
  claims: readonly Claim[]
}): string => {
  assertComparable(runs.flatMap((run) => run.results))

  const caseIds = findComparableCaseIds(runs)
  const judgedRuns = judgeRuns({ runs, claims, caseIds })
  const allCaseIds = new Set(runs.flatMap((run) => run.results.map(({ caseId }) => caseId)))
  const leftOutLines = judgedRuns.flatMap(({ runLabel, run }) => {
    return Array.from(allCaseIds).flatMap((caseId) => {
      const result = run.results.find((candidate) => candidate.caseId === caseId)

      if (result?.outcome.status === "reviewed") return []
      return [`- ${runLabel}, ${caseId}: ${result ? describeOutcome(result) : "no result"}`]
    })
  })
  const unidentifiedCount = runs
    .flatMap((run) => run.results)
    .reduce((sum, result) => sum + result.unidentifiedCommentCount, 0)
  // The claims file is edited by hand, and a mistyped case id would otherwise
  // drop a claim from every count unseen
  const strayClaims = claims.filter((claim) => !allCaseIds.has(claim.caseId))
  const runHeader = [
    "run",
    "reviewed",
    "incomplete",
    "skipped",
    "failed",
    ...(claims.length > 0 ? ["valid claims", "rebutted claims"] : []),
    claims.length > 0 ? "unjudged findings" : "findings",
    "cost",
    "unpriced attempts",
    "fallback phases",
    "median time",
  ]

  return [
    "# Replay comparison",
    `Claims, findings and times cover the ${caseIds.length} case(s) every run reviewed in full. The other columns cover every case.`,
    renderTable(
      runHeader,
      judgedRuns.map((judgedRun) => renderRunRow(judgedRun, claims)),
    ),
    judgedRuns.map(renderRunSettings).join("\n"),
    ...(unidentifiedCount > 0
      ? [`${unidentifiedCount} posted comment(s) matched no structured finding.`]
      : []),
    ...(strayClaims.length > 0
      ? [
          `${strayClaims.length} claim(s) name a case no run has: ${[...new Set(strayClaims.map(({ caseId }) => caseId))].join(", ")}.`,
        ]
      : []),
    ...(claims.length > 0
      ? [
          "## Changes",
          caseIds.length > 0
            ? compareLabels(judgedRuns, claims).map(renderChange).join("\n") || "One run."
            : "Nothing to compare: no case was reviewed in full by every run.",
        ]
      : []),
    "## Findings by phase",
    renderFindingGroups(judgedRuns, {
      groupName: "phase",
      hasClaims: claims.length > 0,
      getGroup: ({ phase }) => phase,
    }),
    "## Findings by severity",
    renderFindingGroups(judgedRuns, {
      groupName: "severity",
      hasClaims: claims.length > 0,
      getGroup: ({ severity }) => severity,
    }),
    ...(leftOutLines.length > 0 ? ["## Left out", leftOutLines.join("\n")] : []),
    "## Cases",
    renderCaseDetails(judgedRuns, claims),
  ].join("\n\n")
}
