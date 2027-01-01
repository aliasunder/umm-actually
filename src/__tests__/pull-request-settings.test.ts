import { describe, expect, it } from "vitest"
import { ACTION_INPUT_NAMES, parseConfig, type RawInputs } from "../config.js"
import type { GithubClient, UserComment } from "../github/client.js"
import type { PrContext, ResolvedEvent } from "../github/event.js"
import {
  renderPullRequestSettingsNote,
  resolvePullRequestSettings,
  suggestReviewComment,
  type PullRequestSettings,
} from "../pull-request-settings.js"
import { createTestLogger, logsWithMessage } from "./test-logger.js"

const makeWorkflowInputs = (overrides: Partial<RawInputs> = {}): RawInputs => ({
  githubToken: "ghs_testtoken",
  openrouterApiKey: "sk-or-testkey",
  model: "anthropic/claude-sonnet-4.6",
  fallbackModel: "",
  requestTimeoutSeconds: "",
  reviewTimeoutSeconds: "",
  maxFindings: "",
  severityThreshold: "",
  conventionsFile: "",
  conventionsBudgetTokens: "",
  phases: "",
  contextBudgetTokens: "400000",
  traceRelatedFiles: undefined,
  maxScanFiles: "",
  maxScanBytes: "",
  maxRelatedFiles: "",
  maxRelatedDocs: "",
  priorityDocs: "README.md",
  excludePaths: "",
  diffExcludePaths: "",
  respectLinguistGenerated: undefined,
  costSummary: undefined,
  prNumberOverride: "",
  ...overrides,
})

const prContext: PrContext = {
  prNumber: 7,
  title: "A large change",
  body: null,
  headSha: "abc123",
  headRef: "feat/large",
  baseRef: "main",
}

const COMMENT_URL = "https://github.com/aliasunder/fixture/pull/7#issuecomment-"

/** The comment's number is part of its link, so a test can tell which comment
 *  a result names. */
const makeComment = (
  commentNumber: number,
  body: string,
  authorLogin = "maintainer",
): UserComment => ({ authorLogin, body, url: `${COMMENT_URL}${commentNumber}` })

/** Resolves against stubbed comments, newest first as the client returns them.
 *  Only the named writers can write to the repository. */
const resolveWithComments = async ({
  comments,
  writers = ["maintainer"],
  workflowInputs = makeWorkflowInputs(),
  resolvedEvent = { kind: "complete", context: prContext },
  isComplete = true,
  fetchUserComments,
}: {
  comments: UserComment[]
  writers?: string[]
  workflowInputs?: RawInputs
  resolvedEvent?: ResolvedEvent
  isComplete?: boolean
  fetchUserComments?: GithubClient["fetchUserComments"]
}) => {
  const fetchCalls: { prNumber: number }[] = []
  const permissionLookups: string[] = []
  const logger = createTestLogger()

  const resolved = await resolvePullRequestSettings(
    {
      workflowInputs,
      resolvedEvent,
      githubClient: {
        fetchUserComments:
          fetchUserComments ??
          (async (params) => {
            fetchCalls.push(params)
            return { comments, isComplete }
          }),
        canWriteToRepository: async (login) => {
          permissionLookups.push(login)
          return writers.includes(login)
        },
      },
    },
    logger,
  )
  return { ...resolved, fetchCalls, permissionLookups, logger }
}

const none: PullRequestSettings = { status: "none", unusedCommentUrl: null }

describe("resolvePullRequestSettings", () => {
  describe("which comments carry settings", () => {
    it.each([
      { label: "a bare command", body: "@umm review" },
      { label: "prose after the command", body: "@umm review the last run timed out" },
      {
        label: "prose with an equals sign",
        body: "@umm review timed out with status=504",
      },
      {
        label: "a link with an equals sign",
        body: "@umm review https://github.com/aliasunder/fixture/pull/7?w=1",
      },
      {
        label: "prose that begins with an input's name",
        body: "@umm review model choice looked wrong",
      },
      {
        label: "prose that names an input further on",
        body: "@umm review after the workflow gained diff_exclude_paths: see the last run",
      },
      {
        label: "a setting below the first line",
        body: "@umm review\ncontext_budget_tokens=600000",
      },
      {
        label: "another word that starts like the command",
        body: "@umm reviewer context_budget_tokens=600000",
      },
      {
        label: "a comment that does not begin with the command",
        body: "Try @umm review context_budget_tokens=600000",
      },
      { label: "an empty comment", body: "" },
    ])("reads $label as no settings, and looks nobody up", async ({ body }) => {
      const workflowInputs = makeWorkflowInputs()

      const resolved = await resolveWithComments({
        comments: [makeComment(1, body)],
        workflowInputs,
      })

      expect(resolved.pullRequestSettings).toEqual(none)
      expect(resolved.config).toEqual(parseConfig(workflowInputs))
      expect(resolved.permissionLookups).toEqual([])
    })

    it.each([
      {
        label: "one setting",
        body: "@umm review context_budget_tokens=600000",
        settings: [{ name: "context_budget_tokens", value: "600000" }],
      },
      {
        label: "several settings, as the README writes them",
        body: "@umm review phases=parallel diff_exclude_paths=docs/**, evals",
        settings: [
          { name: "phases", value: "parallel" },
          { name: "diff_exclude_paths", value: "docs/**,evals" },
        ],
      },
      {
        label: "a list with spaces around its commas, before another setting",
        body: "@umm review diff_exclude_paths=docs/**, evals , fixtures phases=parallel",
        settings: [
          { name: "diff_exclude_paths", value: "docs/**,evals,fixtures" },
          { name: "phases", value: "parallel" },
        ],
      },
      {
        label: "an empty value",
        body: "@umm review max_findings=",
        settings: [{ name: "max_findings", value: "" }],
      },
      {
        label: "a value with an equals sign of its own",
        body: "@umm review exclude_paths=a=b",
        settings: [{ name: "exclude_paths", value: "a=b" }],
      },
      {
        label: "a later list entry that is a path with an equals sign",
        body: "@umm review exclude_paths=fixtures, data/date=2026",
        settings: [{ name: "exclude_paths", value: "fixtures,data/date=2026" }],
      },
      {
        label: "a Windows line end and a note below",
        body: "@umm review phases=parallel\r\nThe diff is large.",
        settings: [{ name: "phases", value: "parallel" }],
      },
      {
        label: "the command in another letter case",
        body: "@UMM Review phases=parallel",
        settings: [{ name: "phases", value: "parallel" }],
      },
      {
        label: "settings separated by tabs and repeated spaces",
        body: "@umm review \tphases=parallel \t  max_findings=3",
        settings: [
          { name: "phases", value: "parallel" },
          { name: "max_findings", value: "3" },
        ],
      },
      {
        label: "a name with a capital letter",
        body: "@umm review Phases=parallel",
        settings: [{ name: "phases", value: "parallel" }],
      },
      {
        label: "code formatting around a setting",
        body: "@umm review `phases=parallel`",
        settings: [{ name: "phases", value: "parallel" }],
      },
    ])("reads $label", async ({ body, settings }) => {
      const { pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(1, body)],
      })

      expect(pullRequestSettings).toEqual({
        status: "applied",
        settings,
        commentUrl: `${COMMENT_URL}1`,
        unusedCommentUrl: null,
      })
    })
  })

  describe("settings that cannot be used", () => {
    it.each([
      {
        label: "an unknown name",
        body: "@umm review context_budget=600000",
        problems: ["context_budget: not a setting that a comment can change"],
      },
      {
        label: "an input's name mistyped with hyphens",
        body: "@umm review context-budget-tokens=600000",
        problems: ["context-budget-tokens: not a setting that a comment can change"],
      },
      {
        label: "a secret input, without its value",
        body: "@umm review openrouter_api_key=sk-or-secret",
        problems: ["openrouter_api_key: not a setting that a comment can change"],
      },
      {
        label: "a word that is no setting",
        body: "@umm review please use context_budget_tokens=600000",
        problems: ["write every setting as name=value, and notes on the lines below"],
      },
      {
        label: "a setting after prose and a comma",
        body: "@umm review the diff is large, context_budget_tokens=600000",
        problems: ["write every setting as name=value, and notes on the lines below"],
      },
      {
        label: "a key after a space, without repeating it",
        body: "@umm review openrouter_api_key= sk-or-secret",
        problems: [
          "openrouter_api_key: not a setting that a comment can change",
          "write every setting as name=value, and notes on the lines below",
        ],
      },
      {
        label: "a setting written with a colon, as in a workflow",
        body: "@umm review context_budget_tokens: 600000",
        problems: ["write every setting as name=value, and notes on the lines below"],
      },
      {
        label: "a capitalized name with a colon",
        body: "@umm review Phases: parallel",
        problems: ["write every setting as name=value, and notes on the lines below"],
      },
      {
        label: "a setting with spaces around its equals sign",
        body: "@umm review context_budget_tokens = 600000",
        problems: ["write every setting as name=value, and notes on the lines below"],
      },
      {
        label: "a name given twice in different letter case",
        body: "@umm review phases=parallel Phases=combined",
        problems: ["phases: given more than once"],
      },
      {
        label: "a name given three times, with one message",
        body: "@umm review phases=parallel phases=combined phases=sequential",
        problems: ["phases: given more than once"],
      },
      {
        label: "a value in quotes",
        body: '@umm review model="openai/gpt-5"',
        problems: ["model: write the value without quotes"],
      },
      {
        label: "a value in the quotes a phone inserts",
        body: "@umm review model=“openai/gpt-5”",
        problems: ["model: write the value without quotes"],
      },
      {
        label: "a comma between two settings",
        body: "@umm review diff_exclude_paths=docs/**, context_budget_tokens=600000",
        problems: ["diff_exclude_paths: put a space, not a comma, before the next setting"],
      },
      {
        label: "a comma before a mistyped name",
        body: "@umm review model=openai/gpt-5, pahses=parallel",
        problems: ["model: put a space, not a comma, before the next setting"],
      },
      {
        label: "a comma before a secret input, without its value",
        body: "@umm review model=openai/gpt-5, openrouter_api_key=sk-or-secret",
        problems: ["model: put a space, not a comma, before the next setting"],
      },
      {
        label: "a value the input refuses",
        body: "@umm review context_budget_tokens=600k phases=paralel",
        problems: [
          'phases: "paralel" is not one of combined | parallel | sequential',
          'context_budget_tokens: "600k" is not a positive integer',
        ],
      },
    ])("refuses $label", async ({ body, problems }) => {
      const workflowInputs = makeWorkflowInputs()

      const resolved = await resolveWithComments({
        comments: [makeComment(1, body)],
        workflowInputs,
      })

      expect(resolved.pullRequestSettings).toEqual({
        status: "invalid",
        problems,
        commentUrl: `${COMMENT_URL}1`,
        unusedCommentUrl: null,
      })
      expect(resolved.config).toEqual(parseConfig(workflowInputs))
    })

    it("does not fall back to an older comment that is right", async () => {
      const { pullRequestSettings } = await resolveWithComments({
        comments: [
          makeComment(2, "@umm review phases=paralel"),
          makeComment(1, "@umm review phases=parallel"),
        ],
      })

      expect(pullRequestSettings).toEqual({
        status: "invalid",
        problems: ['phases: "paralel" is not one of combined | parallel | sequential'],
        commentUrl: `${COMMENT_URL}2`,
        unusedCommentUrl: null,
      })
    })

    it("names an outsider's newer correction as unused", async () => {
      const { pullRequestSettings } = await resolveWithComments({
        comments: [
          makeComment(2, "@umm review phases=parallel", "outsider"),
          makeComment(1, "@umm review phases=paralel"),
        ],
      })

      expect(pullRequestSettings).toEqual({
        status: "invalid",
        problems: ['phases: "paralel" is not one of combined | parallel | sequential'],
        commentUrl: `${COMMENT_URL}1`,
        unusedCommentUrl: `${COMMENT_URL}2`,
      })
    })
  })

  describe("whose comment counts", () => {
    it("uses the newest comment whole and merges nothing from an older one", async () => {
      const { config, pullRequestSettings } = await resolveWithComments({
        comments: [
          makeComment(3, "@umm review"),
          makeComment(2, "@umm review phases=parallel"),
          makeComment(1, "@umm review context_budget_tokens=600000"),
        ],
      })

      expect(pullRequestSettings).toEqual({
        status: "applied",
        settings: [{ name: "phases", value: "parallel" }],
        commentUrl: `${COMMENT_URL}2`,
        unusedCommentUrl: null,
      })
      expect(config.contextBudgetTokens).toBe(400_000)
    })

    it.each([
      { label: "well-formed", body: "@umm review context_budget_tokens=900000" },
      { label: "malformed", body: "@umm review context_budget_tokens=x nonsense" },
    ])(
      "keeps a maintainer's settings under an outsider's newer, $label comment",
      async ({ body }) => {
        const { config, pullRequestSettings } = await resolveWithComments({
          comments: [
            makeComment(2, body, "outsider"),
            makeComment(1, "@umm review context_budget_tokens=600000"),
          ],
        })

        expect(pullRequestSettings).toEqual({
          status: "applied",
          settings: [{ name: "context_budget_tokens", value: "600000" }],
          commentUrl: `${COMMENT_URL}1`,
          unusedCommentUrl: `${COMMENT_URL}2`,
        })
        expect(config.contextBudgetTokens).toBe(600_000)
      },
    )

    const commentsByPeopleWhoCannotWrite = [
      makeComment(3, "@umm review context_budget_tokens=900000", "fork-author"),
      makeComment(2, "@umm review context_budget_tokens=800000", "fork-author"),
      makeComment(1, "@umm review context_budget_tokens=700000", "outsider"),
    ]

    it("uses nothing from people who cannot write, and names the newest comment", async () => {
      const workflowInputs = makeWorkflowInputs()

      const resolved = await resolveWithComments({
        comments: commentsByPeopleWhoCannotWrite,
        workflowInputs,
      })

      expect(resolved.pullRequestSettings).toEqual({
        status: "none",
        unusedCommentUrl: `${COMMENT_URL}3`,
      })
      expect(resolved.config).toEqual(parseConfig(workflowInputs))
    })

    it("looks up an author of several comments once", async () => {
      const { permissionLookups } = await resolveWithComments({
        comments: commentsByPeopleWhoCannotWrite,
      })

      expect(permissionLookups).toEqual(["fork-author", "outsider"])
    })

    it("warns about each comment that is not used", async () => {
      const { logger } = await resolveWithComments({ comments: commentsByPeopleWhoCannotWrite })

      expect(
        logsWithMessage(
          logger,
          "settings comment not used — its author could not be confirmed as able to write",
        ),
      ).toEqual(
        [
          { commentUrl: `${COMMENT_URL}3`, authorLogin: "fork-author" },
          { commentUrl: `${COMMENT_URL}2`, authorLogin: "fork-author" },
          { commentUrl: `${COMMENT_URL}1`, authorLogin: "outsider" },
        ].map((data) => ({
          level: "warn",
          message: "settings comment not used — its author could not be confirmed as able to write",
          data,
        })),
      )
    })

    it("looks nobody up beyond the first person who can write", async () => {
      const { permissionLookups } = await resolveWithComments({
        comments: [
          makeComment(2, "@umm review phases=parallel"),
          makeComment(1, "@umm review phases=combined", "outsider"),
        ],
      })

      expect(permissionLookups).toEqual(["maintainer"])
    })
  })

  describe("where the comments come from", () => {
    it("reads the comments of a pull request the event only names", async () => {
      const { fetchCalls } = await resolveWithComments({
        comments: [],
        resolvedEvent: { kind: "needs_fetch", prNumber: 42 },
      })

      expect(fetchCalls).toEqual([{ prNumber: 42 }])
    })

    it("reads nothing when the event is not about a pull request", async () => {
      const { fetchCalls, pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(1, "@umm review phases=parallel")],
        resolvedEvent: { kind: "not_a_pr", reason: "unsupported event: push" },
      })

      expect(fetchCalls).toEqual([])
      expect(pullRequestSettings).toEqual(none)
    })

    it("uses the workflow's settings when the comments cannot be read, and warns", async () => {
      const workflowInputs = makeWorkflowInputs()

      const { config, pullRequestSettings, logger } = await resolveWithComments({
        comments: [],
        workflowInputs,
        fetchUserComments: async () => {
          throw new Error("HTTP 502")
        },
      })

      expect(pullRequestSettings).toEqual({ status: "unreadable", unusedCommentUrl: null })
      expect(config).toEqual(parseConfig(workflowInputs))
      expect(
        logsWithMessage(
          logger,
          "failed to read the pull request's comments — reviewing with the workflow's settings",
        ),
      ).toEqual([
        {
          level: "warn",
          message:
            "failed to read the pull request's comments — reviewing with the workflow's settings",
          data: { prNumber: 7, error: "[Error]: HTTP 502" },
        },
      ])
    })

    it("says that comments were left unread when none of the others has settings", async () => {
      const workflowInputs = makeWorkflowInputs()

      const { config, pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(2, "@umm review"), makeComment(1, "Looks good.")],
        isComplete: false,
        workflowInputs,
      })

      expect(pullRequestSettings).toEqual({ status: "unreadable", unusedCommentUrl: null })
      expect(config).toEqual(parseConfig(workflowInputs))
    })

    it("also names an outsider's settings when comments were left unread", async () => {
      const { pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(1, "@umm review phases=parallel", "outsider")],
        isComplete: false,
      })

      expect(pullRequestSettings).toEqual({
        status: "unreadable",
        unusedCommentUrl: `${COMMENT_URL}1`,
      })
    })

    it("uses settings it found although older comments were left unread", async () => {
      const { pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(1, "@umm review phases=parallel")],
        isComplete: false,
      })

      expect(pullRequestSettings).toEqual({
        status: "applied",
        settings: [{ name: "phases", value: "parallel" }],
        commentUrl: `${COMMENT_URL}1`,
        unusedCommentUrl: null,
      })
    })

    it("still throws for a wrong workflow input", async () => {
      await expect(
        resolveWithComments({
          comments: [makeComment(1, "@umm review phases=parallel")],
          workflowInputs: makeWorkflowInputs({ maxFindings: "abc" }),
        }),
      ).rejects.toThrow(
        new Error('invalid action inputs — max_findings: "abc" is not a positive integer'),
      )
    })
  })

  describe("how settings combine with the workflow's inputs", () => {
    const resolveConfig = async (body: string, workflowInputs: Partial<RawInputs> = {}) => {
      const { config } = await resolveWithComments({
        comments: [makeComment(1, body)],
        workflowInputs: makeWorkflowInputs(workflowInputs),
      })
      return config
    }

    it("replaces the named value and keeps every other one", async () => {
      const config = await resolveConfig("@umm review context_budget_tokens=600000", {
        phases: "parallel",
      })

      expect(config).toEqual(
        parseConfig(makeWorkflowInputs({ contextBudgetTokens: "600000", phases: "parallel" })),
      )
    })

    it.each([
      {
        label: "adds to the workflow's diff_exclude_paths",
        workflowValue: "snapshots/",
        commentValue: "docs/**,evals",
        mergedValue: "snapshots/,docs/**,evals",
      },
      {
        label: "adds to an empty diff_exclude_paths",
        workflowValue: "",
        commentValue: "docs/**",
        mergedValue: "docs/**",
      },
      {
        label: "keeps the built-in list off when the workflow turned it off",
        workflowValue: "none,snapshots/",
        commentValue: "docs/**",
        mergedValue: "none,snapshots/,docs/**",
      },
      {
        label: "replaces diff_exclude_paths after a leading none",
        workflowValue: "snapshots/",
        commentValue: "none,docs/**",
        mergedValue: "none,docs/**",
      },
      {
        label: "replaces diff_exclude_paths with nothing for none alone",
        workflowValue: "snapshots/",
        commentValue: "none",
        mergedValue: "none",
      },
    ])("$label", async ({ workflowValue, commentValue, mergedValue }) => {
      const config = await resolveConfig(`@umm review diff_exclude_paths=${commentValue}`, {
        diffExcludePaths: workflowValue,
      })

      expect(config).toEqual(parseConfig(makeWorkflowInputs({ diffExcludePaths: mergedValue })))
    })

    it("adds nothing to diff_exclude_paths with an empty value", async () => {
      const workflowInputs = makeWorkflowInputs({ diffExcludePaths: "snapshots/" })

      const { config, pullRequestSettings } = await resolveWithComments({
        comments: [makeComment(1, "@umm review diff_exclude_paths=")],
        workflowInputs,
      })

      expect(pullRequestSettings).toEqual({
        status: "applied",
        settings: [{ name: "diff_exclude_paths", value: "" }],
        commentUrl: `${COMMENT_URL}1`,
        unusedCommentUrl: null,
      })
      expect(config).toEqual(parseConfig(workflowInputs))
    })

    it("turns a boolean off with false", async () => {
      const config = await resolveConfig("@umm review trace_related_files=false", {
        traceRelatedFiles: true,
      })

      expect(config.traceRelatedFiles).toBe(false)
    })

    it("returns an input to its default with an empty value", async () => {
      const config = await resolveConfig("@umm review max_findings= cost_summary=", {
        maxFindings: "5",
        costSummary: false,
      })

      expect(config.maxFindings).toBeUndefined()
      expect(config.costSummary).toBe(true)
    })

    it("chooses the default fallback by the comment's model when the workflow names none", async () => {
      const config = await resolveConfig("@umm review model=z-ai/glm-5.3-flash")

      expect(config.model).toBe("z-ai/glm-5.3-flash")
      expect(config.fallbackModel).toBe("deepseek/deepseek-v4.1-flash-1214")
    })

    /** A value each input accepts and the workflow inputs above do not use. */
    const settableValues: Record<string, string> = {
      model: "test/other-model",
      fallback_model: "test/other-fallback",
      request_timeout_seconds: "61",
      review_timeout_seconds: "62",
      max_findings: "3",
      severity_threshold: "high",
      conventions_file: "CONVENTIONS.md",
      conventions_budget_tokens: "63",
      phases: "sequential",
      context_budget_tokens: "64",
      trace_related_files: "false",
      max_scan_files: "65",
      max_scan_bytes: "66",
      max_related_files: "67",
      max_related_docs: "68",
      priority_docs: "docs/guide.md",
      exclude_paths: "fixtures",
      diff_exclude_paths: "docs/**",
      respect_linguist_generated: "false",
      cost_summary: "false",
    }

    // Derived from the table of all inputs, so an input added later fails here
    // until it has a value above and a comment can set it
    const settableInputs = Object.entries(ACTION_INPUT_NAMES)
      .filter(([, inputName]) => {
        return !["github_token", "openrouter_api_key", "pr_number"].includes(inputName)
      })
      .map(([configKey, inputName]) => ({
        configKey,
        inputName,
        value: settableValues[inputName] ?? "",
      }))

    it.each(settableInputs)("sets $inputName", async ({ configKey, inputName, value }) => {
      const config = await resolveConfig(`@umm review ${inputName}=${value}`)

      expect(config).toEqual(parseConfig({ ...makeWorkflowInputs(), [configKey]: value }))
      expect(config).not.toEqual(parseConfig(makeWorkflowInputs()))
    })
  })

  it("logs the settings in force with their comment", async () => {
    const { logger } = await resolveWithComments({
      comments: [makeComment(1, "@umm review context_budget_tokens=600000 phases=parallel")],
    })

    expect(logsWithMessage(logger, "settings from a pull request comment applied")).toEqual([
      {
        level: "info",
        message: "settings from a pull request comment applied",
        data: {
          commentUrl: `${COMMENT_URL}1`,
          authorLogin: "maintainer",
          settings: "context_budget_tokens=600000 phases=parallel",
        },
      },
    ])
  })

  it("logs why a comment's settings are refused", async () => {
    const { logger } = await resolveWithComments({
      comments: [makeComment(1, "@umm review phases=paralel")],
    })

    expect(logsWithMessage(logger, "settings from a pull request comment refused")).toEqual([
      {
        level: "warn",
        message: "settings from a pull request comment refused",
        data: {
          commentUrl: `${COMMENT_URL}1`,
          authorLogin: "maintainer",
          problems: ['phases: "paralel" is not one of combined | parallel | sequential'],
        },
      },
    ])
  })
})

describe("renderPullRequestSettingsNote", () => {
  const unusedSentence =
    "The settings in [this comment](https://example.com/2) were not used, because its author could not be confirmed as someone who can write to this repository."

  it.each<{ label: string; settings: PullRequestSettings; note: string | null }>([
    { label: "nothing without settings", settings: none, note: null },
    {
      label: "nothing for wrong settings, which the skip explains",
      settings: {
        status: "invalid",
        problems: ["x"],
        commentUrl: "https://example.com/1",
        unusedCommentUrl: null,
      },
      note: null,
    },
    {
      label: "a newer comment that does not count beside the wrong one",
      settings: {
        status: "invalid",
        problems: ["x"],
        commentUrl: "https://example.com/1",
        unusedCommentUrl: "https://example.com/2",
      },
      note: unusedSentence,
    },
    {
      label: "the settings in force and their comment",
      settings: {
        status: "applied",
        settings: [
          { name: "context_budget_tokens", value: "600000" },
          { name: "diff_exclude_paths", value: "docs/**,evals" },
        ],
        commentUrl: "https://example.com/1",
        unusedCommentUrl: null,
      },
      note: "This PR's own settings, from [this comment](https://example.com/1): `context_budget_tokens=600000 diff_exclude_paths=docs/**,evals`.",
    },
    {
      label: "a newer comment that does not count beside the one in force",
      settings: {
        status: "applied",
        settings: [{ name: "phases", value: "parallel" }],
        commentUrl: "https://example.com/1",
        unusedCommentUrl: "https://example.com/2",
      },
      note: `This PR's own settings, from [this comment](https://example.com/1): \`phases=parallel\`. ${unusedSentence}`,
    },
    {
      label: "a comment that does not count",
      settings: { status: "none", unusedCommentUrl: "https://example.com/2" },
      note: unusedSentence,
    },
    {
      label: "comments that could not be read",
      settings: { status: "unreadable", unusedCommentUrl: null },
      note: "Not all of this PR's comments could be read, so only the workflow's settings were used.",
    },
    {
      label: "comments left unread beside one that does not count",
      settings: { status: "unreadable", unusedCommentUrl: "https://example.com/2" },
      note: `Not all of this PR's comments could be read, so only the workflow's settings were used. ${unusedSentence}`,
    },
  ])("renders $label", ({ settings, note }) => {
    expect(renderPullRequestSettingsNote(settings)).toBe(note)
  })
})

describe("suggestReviewComment", () => {
  it("writes a comment with the new setting", () => {
    expect(
      suggestReviewComment({
        pullRequestSettings: none,
        newSetting: { name: "context_budget_tokens", value: "600000" },
      }),
    ).toBe("@umm review context_budget_tokens=600000")
  })

  it("writes a comment that is read back as the same settings", async () => {
    const suggestedComment = suggestReviewComment({
      pullRequestSettings: {
        status: "applied",
        settings: [
          { name: "diff_exclude_paths", value: "docs/**,evals" },
          { name: "max_findings", value: "" },
        ],
        commentUrl: "https://example.com/1",
        unusedCommentUrl: null,
      },
      newSetting: { name: "context_budget_tokens", value: "600000" },
    })

    const { pullRequestSettings } = await resolveWithComments({
      comments: [makeComment(1, suggestedComment)],
    })

    expect(pullRequestSettings).toEqual({
      status: "applied",
      settings: [
        { name: "diff_exclude_paths", value: "docs/**,evals" },
        { name: "max_findings", value: "" },
        { name: "context_budget_tokens", value: "600000" },
      ],
      commentUrl: `${COMMENT_URL}1`,
      unusedCommentUrl: null,
    })
  })

  it("repeats the settings in force and replaces the one it changes", () => {
    expect(
      suggestReviewComment({
        pullRequestSettings: {
          status: "applied",
          settings: [
            { name: "context_budget_tokens", value: "500000" },
            { name: "phases", value: "parallel" },
          ],
          commentUrl: "https://example.com/1",
          unusedCommentUrl: null,
        },
        newSetting: { name: "context_budget_tokens", value: "600000" },
      }),
    ).toBe("@umm review phases=parallel context_budget_tokens=600000")
  })
})
