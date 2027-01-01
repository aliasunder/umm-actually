import {
  ACTION_INPUT_NAMES,
  isConfigKey,
  parseConfig,
  validateInputs,
  type ActionConfig,
  type RawInputs,
} from "./config.js"
import type { GithubClient, UserComment } from "./github/client.js"
import type { ResolvedEvent } from "./github/event.js"
import { describeError, type Logger } from "./logger.js"
import { renderCodeSpan } from "./review/markdown.js"

/** One setting as the comment writes it, under the name of a workflow input. */
export type PullRequestSetting = { name: string; value: string }

/** What the comments on a PR say about its review settings.
 *  - `unusedCommentUrl` names a comment with settings that is newer than the one
 *    in force but does not count, because its author could not be confirmed as
 *    someone who can write to the repository. */
export type PullRequestSettings =
  | { status: "none"; unusedCommentUrl: string | null }
  | {
      status: "applied"
      settings: PullRequestSetting[]
      commentUrl: string
      unusedCommentUrl: string | null
    }
  | { status: "invalid"; problems: string[]; commentUrl: string }
  /** The comments could not be read, so nobody knows whether one has settings. */
  | { status: "unreadable" }

const REVIEW_COMMAND = "@umm review"

/** Ends a notice whose reader has to write a comment with settings. */
export const SETTINGS_HELP_LINE =
  "See [Settings for one PR](https://github.com/aliasunder/umm-actually#settings-for-one-pr)."

/** The review command at the start of a comment. GitHub's `startsWith`, which
 *  workflows use to start a review, ignores letter case too. */
const REVIEW_COMMAND_PATTERN = new RegExp(String.raw`^${REVIEW_COMMAND}(?=\s|$)`, "i")

/** The two keys are secrets, and the PR number says which PR the comment is on. */
const INPUTS_A_COMMENT_CANNOT_SET: ReadonlySet<keyof ActionConfig> = new Set([
  "githubToken",
  "openrouterApiKey",
  "prNumberOverride",
])

const allInputNames: ReadonlySet<string> = new Set(Object.values(ACTION_INPUT_NAMES))

/** The config key of every input a comment can set, by the input's name. */
const settableConfigKeys: ReadonlyMap<string, keyof ActionConfig> = new Map(
  Object.keys(ACTION_INPUT_NAMES)
    .filter(isConfigKey)
    .filter((configKey) => !INPUTS_A_COMMENT_CANNOT_SET.has(configKey))
    .map((configKey) => [ACTION_INPUT_NAMES[configKey], configKey]),
)

/** The words after the review command on a comment's first line, or null when
 *  the line does not begin with the command.
 *  - A list may have spaces around its commas, as in a workflow, so those spaces
 *    do not separate words.
 *  - Backticks are dropped, because people format settings as code. */
const readCommandWords = (commentBody: string): string[] | null => {
  const [firstLine = ""] = commentBody.split(/\r?\n/, 1)

  if (!REVIEW_COMMAND_PATTERN.test(firstLine)) return null

  const singleSpacedText = firstLine
    .replace(REVIEW_COMMAND_PATTERN, "")
    .replaceAll("`", "")
    .replaceAll(/\s+/g, " ")
  const textWithJoinedLists = singleSpacedText.replaceAll(/ ?, ?/g, ",")

  return textWithJoinedLists.split(" ").filter(Boolean)
}

/** The settings as a comment holds them, so a reader can paste them into one. */
const writeSettings = (settings: ReadonlyArray<PullRequestSetting>): string => {
  return settings.map(({ name, value }) => `${name}=${value}`).join(" ")
}

/** A setting as `name=value`. The name ends at the first equals sign, and the
 *  value may be empty. */
const SETTING_PATTERN = /^(?<name>[^=]+)=(?<value>.*)$/

const splitSetting = (word: string): PullRequestSetting | null => {
  const { name, value } = SETTING_PATTERN.exec(word)?.groups ?? {}

  if (!name || value === undefined) return null
  return { name, value }
}

const setsInputByName = (word: string): boolean => {
  const setting = splitSetting(word)

  if (!setting) return false
  return allInputNames.has(setting.name)
}

/** Also true for the slips `name: value` and `name = value`. The comment is then
 *  refused with the reason, where plain text would be passed over in silence. */
const beginsWithSetting = ([firstWord = "", secondWord = ""]: ReadonlyArray<string>): boolean => {
  if (firstWord.includes("=")) return true

  const [name = ""] = firstWord.split(":", 1)
  const isFollowedByValue = firstWord.includes(":") || secondWord.startsWith("=")
  return isFollowedByValue && allInputNames.has(name)
}

/** The words of a comment that carries settings, or null for any other comment.
 *  Prose can follow the command, also prose with an equals sign. So a line
 *  carries settings only when it begins with one or sets an input by its name. */
const readSettingsWords = (commentBody: string): string[] | null => {
  const words = readCommandWords(commentBody)

  if (!words) return null

  return beginsWithSetting(words) || words.some(setsInputByName) ? words : null
}

/** A straight or a curly quotation mark. Phone keyboards insert the curly ones. */
const QUOTATION_MARK = /["'“”‘’]/

/** A problem that needs no value to be understood leaves it out, and a word that
 *  is no setting is not repeated, because someone may have pasted a key. */
const findSettingProblem = (word: string): string | null => {
  const setting = splitSetting(word)

  if (!setting) return "write every setting as name=value, and notes on the lines below"

  if (!settableConfigKeys.has(setting.name)) {
    return `${setting.name}: not a setting that a comment can change`
  }

  // A comma continues a list, so the next setting would become part of this
  // value, and inputs that take any text would accept it
  const [, ...laterEntries] = setting.value.split(",")

  if (laterEntries.some(setsInputByName)) {
    return `${setting.name}: put a space, not a comma, before the next setting`
  }

  if (QUOTATION_MARK.test(setting.value)) return `${setting.name}: write the value without quotes`
  return null
}

const findRepeatedNames = (settings: ReadonlyArray<PullRequestSetting>): string[] => {
  const names = settings.map((setting) => setting.name)
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
}

/** `diff_exclude_paths` adds to the workflow's list, because the usual reason to
 *  set it on one PR is to leave out more. A leading `none` starts a new list, as
 *  it does in the input. */
const mergeDiffExcludePaths = (workflowValue: string, commentValue: string): string => {
  const [firstEntry] = commentValue.split(",", 1)

  if (firstEntry === "none" || !workflowValue) return commentValue
  return `${workflowValue},${commentValue}`
}

const mergeSettings = (
  workflowInputs: RawInputs,
  settings: ReadonlyArray<PullRequestSetting>,
): RawInputs => {
  return settings.reduce((mergedInputs, { name, value }) => {
    const configKey = settableConfigKeys.get(name)

    if (!configKey) throw new Error(`no config key for the setting ${name}`)

    const mergedValue =
      configKey === "diffExcludePaths"
        ? mergeDiffExcludePaths(mergedInputs.diffExcludePaths, value)
        : value
    return { ...mergedInputs, [configKey]: mergedValue }
  }, workflowInputs)
}

type CheckedSettings =
  | { status: "valid"; settings: PullRequestSetting[]; config: ActionConfig }
  | { status: "invalid"; problems: string[] }

/** The caller has already checked the workflow's inputs on their own, so every
 *  problem found after merging belongs to the comment. */
const checkSettings = (
  settingsWords: ReadonlyArray<string>,
  workflowInputs: RawInputs,
): CheckedSettings => {
  const wordProblems = settingsWords.flatMap((word) => findSettingProblem(word) ?? [])
  const settings = settingsWords.flatMap((word) => splitSetting(word) ?? [])
  const problems = [
    // Several stray words have the same problem
    ...new Set(wordProblems),
    ...findRepeatedNames(settings).map((name) => `${name}: given more than once`),
  ]

  if (problems.length > 0) return { status: "invalid", problems }

  const validation = validateInputs(mergeSettings(workflowInputs, settings))

  if (validation.status === "invalid") return validation
  return { status: "valid", settings, config: validation.config }
}

type SettingsComment = { comment: UserComment; settingsWords: string[] }

/** Finds the newest comment with settings by someone who can write to the
 *  repository. Settings decide what a review costs and which model gets the
 *  code, so nobody else's count.
 *  - The author is checked before the settings are, so a stranger's malformed
 *    comment cannot stop a review.
 *  - Authors are looked up one at a time, and the search ends at the first who
 *    can write. */
const findSettingsInForce = async (
  {
    userComments,
    canWriteToRepository,
  }: {
    /** Newest first. */
    userComments: ReadonlyArray<UserComment>
    canWriteToRepository: GithubClient["canWriteToRepository"]
  },
  logger: Logger,
): Promise<{ inForce: SettingsComment | null; unusedCommentUrl: string | null }> => {
  const settingsComments = userComments.flatMap((comment): SettingsComment[] => {
    const settingsWords = readSettingsWords(comment.body)
    return settingsWords ? [{ comment, settingsWords }] : []
  })

  const newestSettingsUrl = settingsComments[0]?.comment.url ?? null

  // Filled as the search goes back, so an author of several comments costs one
  // lookup
  const canWriteByLogin = new Map<string, boolean>()

  for (const settingsComment of settingsComments) {
    const { authorLogin, url } = settingsComment.comment
    const canWrite = canWriteByLogin.get(authorLogin) ?? (await canWriteToRepository(authorLogin))
    canWriteByLogin.set(authorLogin, canWrite)

    if (canWrite) {
      return {
        inForce: settingsComment,
        unusedCommentUrl: url === newestSettingsUrl ? null : newestSettingsUrl,
      }
    }

    logger.warn("settings comment not used — its author could not be confirmed as able to write", {
      commentUrl: url,
      authorLogin,
    })
  }

  return { inForce: null, unusedCommentUrl: newestSettingsUrl }
}

const findPrNumber = (resolvedEvent: ResolvedEvent): number | null => {
  switch (resolvedEvent.kind) {
    case "complete":
      return resolvedEvent.context.prNumber
    case "needs_fetch":
      return resolvedEvent.prNumber
    case "not_a_pr":
      return null
  }
}

/** A failed read does not stop the review. The caller goes on with the workflow's
 *  settings and the review says so. */
const fetchUserCommentsSafely = async (
  {
    prNumber,
    fetchUserComments,
  }: { prNumber: number; fetchUserComments: GithubClient["fetchUserComments"] },
  logger: Logger,
): Promise<UserComment[] | null> => {
  try {
    return await fetchUserComments({ prNumber })
  } catch (fetchError) {
    logger.warn(
      "failed to read the pull request's comments — reviewing with the workflow's settings",
      { prNumber, error: describeError(fetchError) },
    )
    return null
  }
}

/** The configuration for this PR's review: the workflow's inputs, with the
 *  settings of a comment on the PR put over them. Without usable settings it is
 *  the workflow's alone. Throws for a wrong workflow input, as parseConfig does. */
export const resolvePullRequestSettings = async (
  {
    workflowInputs,
    resolvedEvent,
    githubClient,
  }: {
    workflowInputs: RawInputs
    resolvedEvent: ResolvedEvent
    githubClient: Pick<GithubClient, "fetchUserComments" | "canWriteToRepository">
  },
  logger: Logger,
): Promise<{ config: ActionConfig; pullRequestSettings: PullRequestSettings }> => {
  const workflowConfig = parseConfig(workflowInputs)
  const prNumber = findPrNumber(resolvedEvent)

  if (!prNumber) {
    return {
      config: workflowConfig,
      pullRequestSettings: { status: "none", unusedCommentUrl: null },
    }
  }

  const userComments = await fetchUserCommentsSafely(
    { prNumber, fetchUserComments: githubClient.fetchUserComments },
    logger,
  )

  if (!userComments) {
    return { config: workflowConfig, pullRequestSettings: { status: "unreadable" } }
  }

  const { inForce, unusedCommentUrl } = await findSettingsInForce(
    { userComments, canWriteToRepository: githubClient.canWriteToRepository },
    logger,
  )

  if (!inForce) {
    return { config: workflowConfig, pullRequestSettings: { status: "none", unusedCommentUrl } }
  }

  const { url: commentUrl, authorLogin } = inForce.comment
  const checked = checkSettings(inForce.settingsWords, workflowInputs)

  if (checked.status === "invalid") {
    const { problems } = checked
    logger.warn("settings from a pull request comment refused", {
      commentUrl,
      authorLogin,
      problems,
    })
    return {
      config: workflowConfig,
      pullRequestSettings: { status: "invalid", problems, commentUrl },
    }
  }

  const { settings, config } = checked
  logger.info("settings from a pull request comment applied", {
    commentUrl,
    authorLogin,
    settings: writeSettings(settings),
  })
  return {
    config,
    pullRequestSettings: { status: "applied", settings, commentUrl, unusedCommentUrl },
  }
}

const renderUnusedCommentNote = (unusedCommentUrl: string | null): string | null => {
  if (!unusedCommentUrl) return null
  return `The settings in [this comment](${unusedCommentUrl}) were not used, because its author could not be confirmed as someone who can write to this repository.`
}

/** The line a review shows about the PR's own settings, or null when there is
 *  nothing to say. A review skipped for wrong settings explains them itself. */
export const renderPullRequestSettingsNote = (
  pullRequestSettings: PullRequestSettings,
): string | null => {
  switch (pullRequestSettings.status) {
    case "none":
      return renderUnusedCommentNote(pullRequestSettings.unusedCommentUrl)
    case "applied": {
      const { settings, commentUrl, unusedCommentUrl } = pullRequestSettings
      const settingsNote = `This PR's own settings, from [this comment](${commentUrl}): ${renderCodeSpan(writeSettings(settings))}.`
      return [settingsNote, renderUnusedCommentNote(unusedCommentUrl)].filter(Boolean).join(" ")
    }
    case "invalid":
      return null
    case "unreadable":
      return "This PR's comments could not be read, so only the workflow's settings were used."
  }
}

/** What a review skipped for wrong settings says: the problems, and the two ways
 *  to go on. */
export const renderInvalidSettingsDetail = ({
  problems,
  commentUrl,
}: {
  problems: ReadonlyArray<string>
  commentUrl: string
}): string => {
  return [
    `What is wrong in [the comment](${commentUrl}):`,
    problems.map((problem) => `- ${renderCodeSpan(problem)}`).join("\n"),
    "Every review of this PR is skipped until you post a corrected comment or delete this one. After a deletion, an older comment with settings counts again, if there is one.",
    SETTINGS_HELP_LINE,
  ].join("\n\n")
}

/** The comment that gives the PR one more setting. It repeats the settings in
 *  force, because the newest comment with settings counts whole. */
export const suggestReviewComment = ({
  pullRequestSettings,
  newSetting,
}: {
  pullRequestSettings: PullRequestSettings
  newSetting: PullRequestSetting
}): string => {
  const settingsInForce =
    pullRequestSettings.status === "applied" ? pullRequestSettings.settings : []
  const settings = [
    ...settingsInForce.filter((setting) => setting.name !== newSetting.name),
    newSetting,
  ]
  return `${REVIEW_COMMAND} ${writeSettings(settings)}`
}
