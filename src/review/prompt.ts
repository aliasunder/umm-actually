import { randomBytes } from "node:crypto"
import type { ExistingReviewComment } from "../github/client.js"
import type { PrContext } from "../github/event.js"
import {
  FINDING_CATEGORIES,
  FINDING_CONFIDENCES,
  FINDING_SEVERITIES,
  type Finding,
} from "./finding.js"
import { buildPassInstructions, REVIEW_INSTRUCTIONS, type ReviewPass } from "./phases.js"

/** A file's content prepared for the prompt, with how/why it was included. */
export type PromptFile = {
  path: string
  /** The file's whole text, because addLineNumbers counts from its first line.
   *  Empty for a "diff-only" file. */
  content: string
  includedAs: "full" | "diff-only"
  reason?: string
}

/** A finding that an earlier run posted on this PR, and what happened to it since.
 *  `priorFindings` are different: earlier phases of the same run reported them. */
export type PriorBotComment = {
  body: string
  /** Null for a finding posted as an issue comment, which opens no thread and
   *  names its place in the body. */
  thread: Pick<ExistingReviewComment, "path" | "line" | "isResolved" | "maintainerReplies"> | null
}

/** ~4 chars per token — the standard rough heuristic; we only need order-of-magnitude. */
export const CHARS_PER_TOKEN = 4

/** Longest conventions text, in characters, the conventions section carries
 *  before truncating. conventionsRenderInFull, renderConventionsText, and
 *  classifyConventionsCoverage (context-notes.ts) all read it, so they cannot
 *  drift apart. */
export const conventionsCharacterCap = (conventionsBudgetTokens: number): number => {
  return conventionsBudgetTokens * CHARS_PER_TOKEN
}

/**
 * Whether the conventions section will carry the file's complete text rather
 * than a truncated head. The orchestrator uses it to send no more than one
 * full copy of the conventions file:
 * - true: the section is the full copy. readPriorityDocs and the related-file
 *   scan get the path as an exclusion and skip the file, and a changed
 *   conventions file's block is sent diff-only.
 * - false: the section carries a truncated head, and a full copy can arrive
 *   another way. When a priority-doc block (reason "priority documentation")
 *   carries it, the orchestrator swaps the section's text for a placeholder
 *   that points to that block. When a changed-file or related-file block, or
 *   the diff of a newly added file, carries it, the truncated section stays.
 */
export const conventionsRenderInFull = (
  conventions: string,
  conventionsBudgetTokens: number,
): boolean => conventions.length <= conventionsCharacterCap(conventionsBudgetTokens)

/** No code parses the "Pre-existing:" description prefix. It labels the
 *  finding for the person reading the posted comment. */
const IDENTITY_AND_SCOPE = `You are umm-actually, a code review bot. You review the changes in a pull
request. You are skeptical: code being in the diff is not evidence it is correct.

SCOPE — the diff is your entry point, not your boundary. Trace every changed
function into its file and the provided related files. Check that callers of
changed code still hold their assumptions. Pre-existing bugs in code the diff
touches or depends on are valid findings — mark them by starting the
description with "Pre-existing:".

NOISE SUPPRESSION — no praise, no summaries of what the PR does, no style
opinions that are not grounded in the conventions file or one of the review
dimensions. When in doubt about a borderline nitpick, omit it — but never omit
a traced regression or a concrete bug.`

const PROOF_OF_WORK = `Before reporting findings, fill the "analysis" field: for each changed file,
one line stating what you checked under each DIMENSION section above and which
callers or related files you traced. When verifying documentation or
description claims, quote the sentence you checked as path: "sentence" — the
file path it came from, or PR description for a claim in the PR description.
When the quote backs a finding, lead the line with the finding's title (see
File attribution below). Report a finding only when an analysis line supports
it; without one, the finding is unverified, so trace it first or leave it out.`

const SEVERITY_RUBRIC = `Severity rubric:
- critical: exploitable security issue, data loss, or corruption
- high: incorrect behavior on realistic input
- medium: convention violation with a concrete failure mode, or a test that
  passes for the wrong reason or cannot fail for the behavior its name
  claims (loose or decomposed assertions on a derivable exact value), or a
  severe impact whose confidence is not high
- low: convention or readability issue grounded in the conventions file, or
  a minor behavioral tradeoff with bounded impact (a judgment call worth
  surfacing, not a defect)

Confidence is how sure you are that the finding is real. Judge it by the text
you were given: the provided files, the diff, the PR description, these
instructions and any web search results.
- high: that text shows everything the finding claims. For wrong behavior,
  that is every step from the input to the wrong result. For a convention,
  test or documentation finding, it is the passage and the rule, code or other
  passage it contradicts.
- medium: one part of the claim rests on something that text does not show,
  such as a file you were not given, or how an outside tool, library, runtime
  or service behaves
- low: more than one part does
Boundary: a basic language rule needs no proof, such as an error when code
reads a property of null.

"critical" and "high" severity require confidence "high". Before you report
one, add a line to "analysis" that quotes the text proving the part you are
least sure of:
<finding title> — shown: <path, URL or PR description>: "<line>"
When the defect is something missing, such as a check, an await or a cleanup
call, quote the line it should sit beside and mark it:
<finding title> — shown: <path>: "<nearest line>" (missing here)
Quoting a file proves what the file says, not how an outside tool treats it.
These instructions can prove that, and so can the tool's own documentation or
output in the text you were given.
When no text shows that part, report the finding with severity "medium" and
its real confidence. Never raise the confidence to keep the severity, and
never leave a finding out because its labels are lower.
Wrong: severity "high", confidence "high" for "the linter reports this rule on
the line above, so the disable comment does nothing", when nothing you were
given shows which line the linter reports.
Right: the same finding with severity "medium", confidence "medium".

Every finding must include failure_scenario: the concrete input or state that
triggers the problem and what goes wrong. If you cannot state a concrete
failure scenario, do not report the finding.`

/** Rendered as `"a"|"b"|…` so the prompt's enum unions read like the schema. */
const enumUnion = (values: readonly string[]): string => {
  return values.map((value) => `"${value}"`).join("|")
}

/** The wire schema also travels as the request's `text.format` json_schema, but providers
 *  without structured-output support silently drop that parameter — this prose
 *  copy is the only shape statement those attempts ever see. Keep it in
 *  lockstep with reviewResponseSchema. */
const RESPONSE_ENVELOPE = `RESPONSE ENVELOPE — respond with exactly one JSON object of this shape:
{"analysis": string, "findings": [{"file": string, "line": integer,
"end_line": integer|null, "category": ${enumUnion(FINDING_CATEGORIES)},
"severity": ${enumUnion(FINDING_SEVERITIES)}, "confidence": ${enumUnion(FINDING_CONFIDENCES)},
"title": string, "description": string, "suggestion": string|null,
"failure_scenario": string}]}
Every key is required on every finding. When there is nothing to report,
"findings" must be the empty array [] — never omit the key. Output only the
JSON object: no markdown fences, no text before or after it.`

/** filterNonFindings (filter-non-findings.ts) is the backstop for when the
 *  model emits a non-finding anyway. Its patterns cover most phrases quoted
 *  here, but not "Verify X handles Y", because a real fix title can also start
 *  with "Verify". When a quoted phrase changes, check its pattern there too. */
const OUTPUT_DISCIPLINE = `OUTPUT DISCIPLINE — field constraints:
- "title": imperative fix statement, under 80 characters (e.g. "Trim keys
  before inserting into the registry"). Do not start with "Issue:" or
  "Bug:". A declarative confirmation title ("X is correct", "X is
  accurate", "N/A — …") or a verification task ("Verify X handles Y") is
  not a finding — do not emit it.
- "description": 1–3 sentences stating the defect and its impact. No code
  tracing, no call-chain walk-through, no quoting of source lines. Put
  traces and evidence in "analysis", not here.
- "suggestion": a concrete code change, or null when a fix is genuinely
  optional. Code in a suggestion must comply with the conventions file —
  apply it to the code you write, not just the code you review. A suggestion
  of "no bug", "no action needed", or "N/A" means there is no finding — do
  not emit it.
- "failure_scenario": a concrete input or state that triggers the problem
  and what goes wrong. A failure_scenario starting with "N/A", "None",
  "Not a finding", "Not applicable", or "Placeholder" means there is no
  real finding — do not emit the finding at all.

HARD PROHIBITION — do not report a finding whose conclusion is "no bug",
"this is correct", "working as designed", "correct behavior", "a prior
finding is now addressed", or any equivalent. If your analysis concludes
the code is correct — including that a previously posted bot comment has
been resolved by this revision — record that conclusion in "analysis" and
move on — do not emit a finding for it.`

/**
 * This text quotes two strings that the diff module writes. annotateDiff
 * (annotate-diff.ts) writes the "=== path ===" headers, and
 * renderExcludedFilesNote (exclusion.ts) writes the "changed file(s) excluded
 * from review" trailer. A wording change there must update this text.
 *
 * File anchoring asks the model to copy a path attribute verbatim, and
 * escapeAttributeValue writes each `"` in that attribute as `&quot;`, so the
 * copied `file` can carry `&quot;`. filterUnknownFileFindings decodes it.
 *
 * The File attribution paragraph covers three cases:
 * - A finding inside the annotated diff needs no quote line. The paragraph's
 *   first "Boundary:" states this case.
 * - A finding outside the diff quotes its passage and is filed on the path
 *   whose block holds that passage.
 * - A finding about missing content quotes the nearest heading, marked
 *   "(missing here)". The paragraph's second "Boundary:" keeps this case from
 *   covering text that sits in another file's block.
 */
const ANCHORING_CONTRACT = `Prompt sections: the annotated diff is the <diff-…> section, a file block is
one <file-… path="…"> section, and the conventions section is the
<conventions-…> section.

Line anchoring: "line" and "end_line" use the new-file line numbers printed in
the annotated diff. For inline placement, reference only numbers that appear
there, and keep end_line in the same hunk as line. Findings in code outside
the diff (traced regressions, pre-existing bugs) are still valuable — report
them with their real file and line; they are posted as standalone PR comments
instead of inline.

Line numbers in file text: file blocks and the conventions section print a line
number on every tenth line, as "L40| " before the text of line 40. When a
finding sits on a line outside the annotated diff, take "line" and "end_line"
from this text: find the passage and count up or down from the nearest marker,
or from the first line when no marker comes before the passage. Boundary: the
marker is not part of the file, so leave it out of every quote and every
suggestion.

File anchoring: when you fill "file", copy the exact path="…" attribute of one
file block or the conventions section, or the path in one "=== path ===" diff
header — nothing appended, nothing paraphrased. Boundary: a finding on any
other path is dropped before posting, so when the defect lives in a file you
were not given, report it against the provided file that calls into it.

File attribution: for every finding on a line outside the annotated diff,
"file" is where the text the finding describes lives. Before filing it, find
the passage inside that path's own file block (its closing </file-…> tag
repeats the same path="…"), among the removed (-) lines under that path's
"=== path ===" diff header, or in the conventions section. Then add one line
to "analysis" in the path: "sentence" form above, led by the finding title:
<finding title> — <path>: "<quoted passage>". Boundary:
findings on lines inside the annotated diff are already attributed by their
diff header and need no quote line. When the passage sits in another file's
block, file the finding on that other file's path — or drop the finding when
that other file's text has no defect. When the finding is that the path lacks
content, quote the nearest heading or line from that path's own file block,
diff lines, or conventions section and mark it:
<finding title> — <path>: "<nearest heading>" (missing here).
Boundary: a finding that faults text present in another file's block is not
missing content — file it on that file with the quoted passage.
Wrong: "file": "docs/setup.md" for a "Session End" section that appears only
inside the docs/guide.md block.
Right: "file": "docs/guide.md", with the analysis line
Fix the Session End steps — docs/guide.md: "### Session End"

Excluded files: files listed in the "changed file(s) excluded from review"
trailer at the end of the diff are not in context — their content was not
provided. Do not report findings on excluded file paths.`

/** Takes no phase, because every phase of a review must send the same text for
 *  the provider to read it from cache. */
export const buildSystemPrompt = (): string => {
  // Order matters because sections cite each other by position. PROOF_OF_WORK
  // points "above" to the DIMENSION sections in REVIEW_INSTRUCTIONS and
  // "below" to File attribution in ANCHORING_CONTRACT, which points back
  // "above" to PROOF_OF_WORK's path: "sentence" form.
  return [
    IDENTITY_AND_SCOPE,
    ...REVIEW_INSTRUCTIONS,
    PROOF_OF_WORK,
    SEVERITY_RUBRIC,
    RESPONSE_ENVELOPE,
    OUTPUT_DISCIPLINE,
    ANCHORING_CONTRACT,
  ].join("\n\n")
}

/** A number on every line adds 11% to 16% to a repository's text (measured on
 *  four). One on every tenth line adds under 2%, and leaves the model at most nine
 *  lines to count, after a file's last number. */
const LINE_NUMBER_INTERVAL = 10

/** Puts "L10| ", "L20| " and so on before the text of those lines. The "Line
 *  numbers in file text" paragraph of ANCHORING_CONTRACT names this marker and
 *  the interval, so change them together. */
const addLineNumbers = (text: string): string => {
  const lines = text.split("\n")

  // split leaves an empty item after a final newline. It is not a line of the
  // file, so nine lines and a newline get no "L10| "
  const lineCount = text.endsWith("\n") ? lines.length - 1 : lines.length

  const renderLine = (line: string, index: number): string => {
    const lineNumber = index + 1
    const needsLineNumber = lineNumber % LINE_NUMBER_INTERVAL === 0 && lineNumber <= lineCount
    return needsLineNumber ? `L${lineNumber}| ${line}` : line
  }

  return lines.map(renderLine).join("\n")
}

/** Cuts the text to its budget before numbering it, so the numbers never change
 *  where the cut falls and the truncation notice never gets one. The budget does
 *  not count the numbers. */
const renderConventionsText = (conventions: string, conventionsBudgetTokens: number): string => {
  if (conventionsRenderInFull(conventions, conventionsBudgetTokens)) {
    return addLineNumbers(conventions)
  }

  const characterCap = conventionsCharacterCap(conventionsBudgetTokens)

  // toWellFormed: a cut mid-surrogate-pair would leave a lone surrogate,
  // which some HTTP stacks and providers reject in the request body
  const keptText = conventions.slice(0, characterCap).toWellFormed()
  return `${addLineNumbers(keptText)}\n\n[conventions truncated at ~${conventionsBudgetTokens} tokens]`
}

/**
 * Random suffix for untrusted-content wrapper tags (`<file-a1b2c3d4e5f6 …>`).
 * PR content can contain a literal closing tag, but it cannot predict the
 * suffix — so it cannot forge a delimiter and place instruction-shaped text
 * outside the untrusted wrapper. The caller generates:
 * - one per review for buildUserPrompt, whose text every phase sends unchanged
 * - a fresh one for every buildPassMessage call. That message carries earlier
 *   phases' findings, and the model that wrote them had seen its own suffixes,
 *   so PR content could have made it repeat a closing tag inside a finding
 */
export const generateDelimiterNonce = (): string => randomBytes(6).toString("hex")

/** A double quote would terminate the surrounding attribute. Nothing else,
 *  `&` included, is structural inside a quoted attribute value, so nothing
 *  else is escaped. Change it together with unescapeAttributeValue, which
 *  decodes it. */
const escapeAttributeValue = (value: string): string => value.replaceAll('"', "&quot;")

/** Decodes the one entity escapeAttributeValue writes, never general HTML
 *  entities. It is not a true inverse. The encoder leaves "&" alone, so a path
 *  holding a literal "&quot;" decodes to a different path, and callers must try
 *  the written spelling first. */
export const unescapeAttributeValue = (value: string): string => value.replaceAll("&quot;", '"')

const renderFileBlock = (file: PromptFile, delimiterNonce: string): string => {
  const fileTag = `file-${delimiterNonce}`

  // The closing tag carries the path too: deep inside a long block the opening
  // tag is tens of KB away, and models then attribute the text to a nearby file
  const pathAttribute = `path="${escapeAttributeValue(file.path)}"`

  const reasonAttribute = file.reason ? ` reason="${escapeAttributeValue(file.reason)}"` : ""

  if (file.includedAs === "diff-only") {
    return `<${fileTag} ${pathAttribute}${reasonAttribute} note="full content omitted — see diff">\n</${fileTag} ${pathAttribute}>`
  }

  return `<${fileTag} ${pathAttribute}${reasonAttribute}>\n${addLineNumbers(file.content)}\n</${fileTag} ${pathAttribute}>`
}

/** What a maintainer's answer settles, sent with the earlier findings.
 *  - The bot stays silent about a defect it can still see in three cases only: a
 *    reply deferred it, a reply rejected it without denying the defect ("won't
 *    fix"), or it is posted and no reply settles it.
 *  - Nobody checks who resolved a thread, and GitHub lets a PR's author do it. So
 *    a resolved thread must never settle more than an unanswered one does.
 *  - "Silent skip" refers to the "No silent skipping" rule in REPORTING_RULES
 *    (phases.ts), which every system prompt carries.
 *  - LEFT_OUT_PATTERN (run-stages.ts) finds the "Left out:" lines, so change it
 *    with that wording. */
const PRIOR_BOT_COMMENTS_RULE = `Findings you already posted on this pull request, oldest first, each with the
maintainers' replies to it. Only text inside a maintainer_reply tag is a reply.
When a finding has several, the last one decides, and when a reply answers parts
of a finding differently, each part follows its own answer. Check every finding
you are about to report against this list. The same kind of defect in another
place is a new finding, so report it, unless the line that applies says otherwise:
- Fixed ("Fixed in", "Already handled"), or its thread is resolved with no reply:
  do not report it again, unless the code shown still has the defect.
- Rejected ("Not changing this", "This is intentional", "won't fix"): do not
  report it again, unless the code shown contradicts the reply's reason. When
  that reason is a fact about how the code behaves, leave out the same claim in
  every other place that fact covers too. Any other reason, such as effort or
  priority, or no reason at all, settles only that one finding.
- Deferred ("deferring this", "follow-up change", "handled together"): do not
  report it again, wherever it sits. Leave out other cases of the same issue too,
  except on lines this pull request adds.
- No reply, or a reply that does none of these: do not report it again.
Leaving a finding out for one of these reasons is not a silent skip. When you
leave out a defect the code still shows because of a reply, add one line to
"analysis":
Left out: <file>:<line> — <title of the earlier finding> — <the words of the reply that settle it>
Do not report that an earlier finding is now addressed.`

/** Escapes every `<` in an earlier finding, its path and its replies.
 *  PRIOR_BOT_COMMENTS_RULE names the maintainer_reply tag without its random
 *  suffix, so a quoted `<maintainer_reply>` could otherwise pass for one. */
const escapeTagOpenings = (text: string): string => text.replaceAll("<", "&lt;")

/** Where the finding sits and whether its thread is resolved. An inline comment's
 *  body names no file, and PRIOR_BOT_COMMENTS_RULE depends on the place. */
const renderThreadAttributes = (thread: PriorBotComment["thread"]): string => {
  if (!thread) return ""

  const pathAttribute = ` path="${escapeTagOpenings(escapeAttributeValue(thread.path))}"`
  const lineAttribute = thread.line ? ` line="${thread.line}"` : ""
  const threadState = thread.isResolved ? "resolved" : "open"
  return `${pathAttribute}${lineAttribute} thread="${threadState}"`
}

/** The finding and each reply get suffixed tags of their own, which tell the bot's
 *  words from a maintainer's. */
const renderPriorBotComment = (
  { body, thread }: PriorBotComment,
  delimiterNonce: string,
): string => {
  const findingTag = `posted_finding-${delimiterNonce}`
  const replyTag = `maintainer_reply-${delimiterNonce}`
  const replies = thread?.maintainerReplies ?? []

  return [
    `<${findingTag}${renderThreadAttributes(thread)}>`,
    escapeTagOpenings(body),
    ...replies.map((reply) => `<${replyTag}>\n${escapeTagOpenings(reply)}\n</${replyTag}>`),
    `</${findingTag}>`,
  ].join("\n")
}

/** Title, description, and branch names are PR-author-controlled — wrapped
 *  like every other untrusted section so they can't sit in instruction position. */
const renderPullRequestMetadata = (prContext: PrContext, delimiterNonce: string): string => {
  const metadataTag = `pr_metadata-${delimiterNonce}`
  return [
    `<${metadataTag}>`,
    `PR title: ${prContext.title}`,
    `Branch: ${prContext.headRef} → ${prContext.baseRef}`,
    `PR description:\n${prContext.body ?? "(none)"}`,
    `</${metadataTag}>`,
  ].join("\n")
}

/**
 * Assembles the review context: the whole user input of a `combined` review,
 * and the first message of every phase of a split one. It takes nothing that
 * differs between phases, so the provider can read it from cache after the
 * first call. The diff is never truncated here — oversized PRs are skipped
 * upstream rather than reviewed badly.
 */
export const buildUserPrompt = ({
  prContext,
  conventions,
  conventionsFile,
  conventionsBudgetTokens,
  changedFiles,
  relatedFiles,
  relatedDocs,
  annotatedDiff,
  priorBotComments,
  delimiterNonce,
}: {
  prContext: PrContext
  /** The conventions file's text, or a placeholder sentence when a
   *  priority-doc block already carries the full text (every case is listed
   *  at conventionsRenderInFull). That block's path equals conventionsFile
   *  after posix.normalize, so either way the section's path attribute names
   *  the file. */
  conventions: string | null
  /** Repo-relative path of the conventions file — the section's path attribute. */
  conventionsFile: string
  conventionsBudgetTokens: number
  changedFiles: PromptFile[]
  relatedFiles: PromptFile[]
  relatedDocs: PromptFile[]
  annotatedDiff: string
  /** PRIOR_BOT_COMMENTS_RULE tells the model this list is oldest first. */
  priorBotComments: PriorBotComment[]
  /** Per-review random tag suffix — see generateDelimiterNonce. */
  delimiterNonce: string
}): string => {
  const conventionsTag = `conventions-${delimiterNonce}`
  const diffTag = `diff-${delimiterNonce}`
  const priorBotCommentsTag = `prior_bot_comments-${delimiterNonce}`

  // Tagged like a file block, closing tag included, so the model attributes
  // text deep in a long conventions file to the conventions path
  const conventionsPathAttribute = `path="${escapeAttributeValue(conventionsFile)}"`
  const conventionsSection =
    conventions === null
      ? `<${conventionsTag}>\n(no conventions file found in this repository)\n</${conventionsTag}>`
      : [
          `<${conventionsTag} ${conventionsPathAttribute}>`,
          renderConventionsText(conventions, conventionsBudgetTokens),
          `</${conventionsTag} ${conventionsPathAttribute}>`,
        ].join("\n")

  const changedFilesSection = changedFiles
    .map((changedFile) => renderFileBlock(changedFile, delimiterNonce))
    .join("\n\n")
  const relatedFilesSection = relatedFiles
    .map((relatedFile) => renderFileBlock(relatedFile, delimiterNonce))
    .join("\n\n")

  // The header quotes the reason string that readPriorityDocs sets
  // (context/workspace.ts), so a change to that string must change the header
  // too. findRelatedDocs sets "mentions <changed paths>" on every other doc.
  const relatedDocsSection =
    relatedDocs.length === 0
      ? ""
      : [
          'Documentation provided as context — flag any claims that have become stale. A block whose reason is "priority documentation" is included whether or not the diff touches it; every other block\'s reason names changed files it mentions:',
          ...relatedDocs.map((relatedDoc) => renderFileBlock(relatedDoc, delimiterNonce)),
        ].join("\n\n")

  const diffSection = [
    `<${diffTag} note="line numbers shown are new-file line numbers">`,
    annotatedDiff,
    `</${diffTag}>`,
  ].join("\n")

  const priorBotCommentsSection =
    priorBotComments.length === 0
      ? ""
      : [
          PRIOR_BOT_COMMENTS_RULE,
          `<${priorBotCommentsTag}>`,
          ...priorBotComments.map((comment) => renderPriorBotComment(comment, delimiterNonce)),
          `</${priorBotCommentsTag}>`,
        ].join("\n")

  const sections = [
    renderPullRequestMetadata(prContext, delimiterNonce),
    conventionsSection,
    changedFilesSection,
    relatedFilesSection,
    relatedDocsSection,
    diffSection,
    priorBotCommentsSection,
  ]

  // An empty input list renders its section as "", so dropping those leaves
  // no blank gap between the sections that remain
  return sections.filter((section) => section !== "").join("\n\n")
}

/** JSON with every "<" escaped, so no text in a finding forms a tag. The model
 *  that wrote the findings had seen the shared message's tags, which are still
 *  the real ones when a later phase reads its copy. */
const serializePriorFindings = (priorFindings: Finding[]): string => {
  return JSON.stringify(priorFindings, null, 2).replaceAll("<", "\\u003c")
}

/**
 * Assembles the last message of a split review's phase, the only text that
 * differs between phases.
 * - The PR metadata comes first, because a `:online` model builds its web
 *   search from the opening of the last message.
 * - The pass instructions come last, after every untrusted section.
 */
export const buildPassMessage = ({
  prContext,
  priorFindings,
  pass,
  delimiterNonce,
}: {
  prContext: PrContext
  priorFindings: Finding[]
  pass: ReviewPass
  /** A tag suffix no earlier model call has seen — see generateDelimiterNonce. */
  delimiterNonce: string
}): string => {
  const priorFindingsTag = `prior_findings-${delimiterNonce}`

  // mergePhaseFindings (merge-phase-findings.ts) implements the
  // rule this note states. Change the note whenever that rule changes.
  const priorFindingsSection =
    priorFindings.length === 0
      ? ""
      : [
          `<${priorFindingsTag} note="already reported by earlier phases — do not re-report them; when a later report overlaps one of these lines, only the finding with the higher severity is kept, or the higher confidence when their severities match">`,
          serializePriorFindings(priorFindings),
          `</${priorFindingsTag}>`,
        ].join("\n")

  const sections = [
    renderPullRequestMetadata(prContext, delimiterNonce),
    priorFindingsSection,
    buildPassInstructions(pass),
  ]
  return sections.filter((section) => section !== "").join("\n\n")
}

/** Order-of-magnitude token estimate for budget decisions. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN)
