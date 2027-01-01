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

/** What the comments on a PR say about its review settings. */
export type PullRequestSettings = {
  /** The newest comment with settings when it does not count, because its author
   *  could not be confirmed as someone who can write to the repository. */
  unusedCommentUrl: string | null
} & (
  | { status: "none" }
  | { status: "applied"; settings: PullRequestSetting[]; commentUrl: string }
  | { status: "invalid"; problems: string[]; commentUrl: string }
  /** The comments could not be read, so nobody knows whether the PR has settings. */
  | { status: "unreadable" }
)

const REVIEW_COMMAND = "@umm review"

/** Ends a notice whose reader has to write a comment with settings. */
export const SETTINGS_HELP_LINE =
  "See [Settings for one PR](https://github.com/aliasunder/umm-actually#settings-for-one-pr)."

/** The review command at the start of a comment. The workflow, not this action,
 *  starts a review on it. GitHub's `startsWith` in the workflow's condition
 *  ignores letter case, so this pattern does too. */
const REVIEW_COMMAND_PATTERN = new RegExp(String.raw`^${REVIEW_COMMAND}(?=\s|$)`, "i")

/** The GitHub token and the OpenRouter key are secrets, and the PR number says
 *  which PR the comment is on. */
const INPUTS_A_COMMENT_CANNOT_SET: ReadonlySet<keyof ActionConfig> = new Set([
  "githubToken",
  "openrouterApiKey",
  "prNumberOverride",
])

/** Includes the inputs a comment cannot set, so a line with `github_token=…` is
 *  refused instead of read as plain text. */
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

  // Repeated spaces become one first. A single pattern with `\s*` on both sides of
  // the comma takes quadratic time on a long run of spaces
  const singleSpacedText = firstLine
    .replace(REVIEW_COMMAND_PATTERN, "")
    .replaceAll("`", "")
    .replaceAll(/\s+/g, " ")
  const textWithJoinedLists = singleSpacedText.replaceAll(/ ?, ?/g, ",")

  return textWithJoinedLists.split(" ").filter(Boolean)
}

/** The settings as a comment holds them, so a reader can paste them into one. */
const formatSettings = (settings: ReadonlyArray<PullRequestSetting>): string => {
  return settings.map(({ name, value }) => `${name}=${value}`).join(" ")
}

/** A setting as `name=value`.
 *  - The name is any run of letters, digits, `_` and `-`, whether or not an input
 *    has it. So a word with a mistyped name still counts as a setting, and a link
 *    with an equals sign does not.
 *  - The value may be empty. */
const SETTING_PATTERN = /^(?<name>[\w-]+)=(?<value>.*)$/

/** Returns the setting with its name in lowercase, as the inputs are written,
 *  because a phone keyboard may capitalize it. Returns null for a word that is not
 *  a setting. */
const parseSetting = (word: string): PullRequestSetting | null => {
  const { name, value } = SETTING_PATTERN.exec(word)?.groups ?? {}

  if (!name || value === undefined) return null
  return { name: name.toLowerCase(), value }
}

const setsInputByName = (word: string): boolean => {
  const setting = parseSetting(word)

  if (!setting) return false
  return allInputNames.has(setting.name)
}

/** The wrong forms `name: value`, `name : value`, `name = value` and
 *  `"name=value"`. */
const WRONG_SETTING_PATTERN = /^["'“”‘’]?(?<name>\w+) ?[:=]/

/** Also true for an input's name in a wrong form. The comment is then refused with
 *  a reason. As plain text it would be ignored without one. */
const beginsWithSetting = ([firstWord = "", secondWord = ""]: ReadonlyArray<string>): boolean => {
  if (parseSetting(firstWord)) return true

  const { name = "" } = WRONG_SETTING_PATTERN.exec(`${firstWord} ${secondWord}`)?.groups ?? {}
  return allInputNames.has(name.toLowerCase())
}

/** The words of a comment that carries settings, or null for any other comment.
 *  - A line carries settings when it begins with a setting or sets an input by its
 *    name. Any other line is prose, even with an equals sign in it.
 *  - On a line with settings, findSettingProblem refuses every word that is not a
 *    setting. */
const readSettingsWords = (commentBody: string): string[] | null => {
  const words = readCommandWords(commentBody)

  if (!words) return null

  // readCommandWords joins the words around a comma, so a setting can be part of
  // a longer word, as in `please, phases=parallel`
  const entries = words.flatMap((word) => word.split(","))

  const carriesSettings = beginsWithSetting(words) || entries.some(setsInputByName)
  return carriesSettings ? words : null
}

/** A straight or a curly quotation mark at the start or the end of a value or of a
 *  list entry. Phone keyboards insert the curly ones. An apostrophe inside a path
 *  is no quote. */
const QUOTED_ENTRY = /(?:^|,)["'“”‘’]|["'“”‘’](?:,|$)/

/** What is wrong with one word of a settings line, or null. The message repeats
 *  no value and no word that is not a setting, because someone may have pasted a
 *  key. */
const findSettingProblem = (word: string): string | null => {
  const setting = parseSetting(word)

  if (!setting) return "write every setting as name=value, and notes on the lines below"

  if (!settableConfigKeys.has(setting.name)) {
    return `${setting.name}: not a setting that a comment can change`
  }

  // A comma continues a list, so the next setting would become part of this
  // value, and inputs that take any text would accept it
  const [, ...laterEntries] = setting.value.split(",")

  if (laterEntries.some((entry) => Boolean(parseSetting(entry)))) {
    return `${setting.name}: put a space, not a comma, before the next setting`
  }

  if (QUOTED_ENTRY.test(setting.value)) return `${setting.name}: write the value without quotes`
  return null
}

const findRepeatedNames = (settings: ReadonlyArray<PullRequestSetting>): string[] => {
  const names = settings.map((setting) => setting.name)
  return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
}

/** `diff_exclude_paths` adds to the workflow's list, because the usual reason to
 *  set it on one PR is to leave out more. A leading `none` drops the workflow's
 *  list as well as the built-in one. An empty value adds nothing. */
const mergeDiffExcludePaths = ({
  workflowValue,
  commentValue,
}: {
  workflowValue: string
  commentValue: string
}): string => {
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

    // validateSettings refuses an unknown name first, so this never throws
    if (!configKey) throw new Error(`no config key for the setting ${name}`)

    const mergedValue =
      configKey === "diffExcludePaths"
        ? mergeDiffExcludePaths({
            workflowValue: mergedInputs.diffExcludePaths,
            commentValue: value,
          })
        : value
    return { ...mergedInputs, [configKey]: mergedValue }
  }, workflowInputs)
}

type SettingsValidation =
  | { status: "valid"; settings: PullRequestSetting[]; config: ActionConfig }
  | { status: "invalid"; problems: string[] }

/** resolvePullRequestSettings has already passed the workflow's inputs through
 *  parseConfig, so every problem found after merging belongs to the comment. */
const validateSettings = (
  settingsWords: ReadonlyArray<string>,
  workflowInputs: RawInputs,
): SettingsValidation => {
  const wordProblems = settingsWords.flatMap((word) => findSettingProblem(word) ?? [])
  const settings = settingsWords.flatMap((word) => parseSetting(word) ?? [])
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
    /** Newest first, as fetchUserComments returns them. */
    userComments: ReadonlyArray<UserComment>
    canWriteToRepository: GithubClient["canWriteToRepository"]
  },
  logger: Logger,
): Promise<{
  settingsCommentInForce: SettingsComment | null
  unusedCommentUrl: string | null
}> => {
  const newestSettingsUrl =
    userComments.find((comment) => readSettingsWords(comment.body))?.url ?? null

  // Filled as the search goes back, so an author of several comments costs one
  // lookup
  const canWriteByLogin = new Map<string, boolean>()

  // Each comment's words are dropped before the next one is read, because those of
  // many long comments would fill the memory
  for (const comment of userComments) {
    const settingsWords = readSettingsWords(comment.body)

    if (!settingsWords) continue

    const { authorLogin, url } = comment
    const canWrite = canWriteByLogin.get(authorLogin) ?? (await canWriteToRepository(authorLogin))
    canWriteByLogin.set(authorLogin, canWrite)

    if (canWrite) {
      return {
        settingsCommentInForce: { comment, settingsWords },
        unusedCommentUrl: url === newestSettingsUrl ? null : newestSettingsUrl,
      }
    }

    logger.warn("settings comment not used — its author could not be confirmed as able to write", {
      commentUrl: url,
      authorLogin,
    })
  }

  return { settingsCommentInForce: null, unusedCommentUrl: newestSettingsUrl }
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
 *  settings of a comment on the PR put over them.
 *  - Without settings in force, the configuration is the workflow's alone.
 *  - With wrong settings it is the workflow's too, but runReviewPipeline then skips
 *    the review.
 *  - A wrong workflow input throws, as in parseConfig. */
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
  // main.ts parses these inputs too, but keeps only the values a comment cannot
  // set, so that nothing there can use a workflow value that a comment replaced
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
    return {
      config: workflowConfig,
      pullRequestSettings: { status: "unreadable", unusedCommentUrl: null },
    }
  }

  const { settingsCommentInForce, unusedCommentUrl } = await findSettingsInForce(
    { userComments, canWriteToRepository: githubClient.canWriteToRepository },
    logger,
  )

  if (!settingsCommentInForce) {
    return { config: workflowConfig, pullRequestSettings: { status: "none", unusedCommentUrl } }
  }

  const { url: commentUrl, authorLogin } = settingsCommentInForce.comment
  const settingsValidation = validateSettings(settingsCommentInForce.settingsWords, workflowInputs)

  if (settingsValidation.status === "invalid") {
    const { problems } = settingsValidation
    logger.warn("settings from a pull request comment refused", {
      commentUrl,
      authorLogin,
      problems,
    })
    return {
      config: workflowConfig,
      pullRequestSettings: { status: "invalid", problems, commentUrl, unusedCommentUrl },
    }
  }

  const { settings, config } = settingsValidation
  logger.info("settings from a pull request comment applied", {
    commentUrl,
    authorLogin,
    settings: formatSettings(settings),
  })
  return {
    config,
    pullRequestSettings: { status: "applied", settings, commentUrl, unusedCommentUrl },
  }
}

const renderStatusNote = (pullRequestSettings: PullRequestSettings): string | null => {
  switch (pullRequestSettings.status) {
    case "none":
    case "invalid":
      return null
    case "applied": {
      const { settings, commentUrl } = pullRequestSettings
      return `This PR's own settings, from [this comment](${commentUrl}): ${renderCodeSpan(formatSettings(settings))}.`
    }
    case "unreadable":
      return "This PR's comments could not be read, so only the workflow's settings were used."
  }
}

/** The line a review shows about the PR's own settings, or null when there is
 *  nothing to say. For wrong settings, the skip shows renderInvalidSettingsDetail
 *  as well. */
export const renderPullRequestSettingsNote = (
  pullRequestSettings: PullRequestSettings,
): string | null => {
  const { unusedCommentUrl } = pullRequestSettings
  const unusedCommentNote = unusedCommentUrl
    ? `The settings in [this comment](${unusedCommentUrl}) were not used, because its author could not be confirmed as someone who can write to this repository.`
    : null
  const notes = [renderStatusNote(pullRequestSettings), unusedCommentNote].filter(Boolean)
  return notes.length > 0 ? notes.join(" ") : null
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
    // A problem can quote the comment, and the code span keeps a link or a mention
    // in it from working
    problems.map((problem) => `- ${renderCodeSpan(problem)}`).join("\n"),
    "Every review of this PR is skipped until you post a corrected comment or delete this one. After a deletion, an older comment with settings counts again, if there is one.",
    SETTINGS_HELP_LINE,
  ].join("\n\n")
}

/** The comment that gives the PR one more setting.
 *  - It repeats the settings in force, because the newest comment with settings
 *    replaces every older one.
 *  - The new setting goes first. The last one in force can end with a comma, and
 *    after a comma the next setting would count as part of its list. */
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
    newSetting,
    ...settingsInForce.filter((setting) => setting.name !== newSetting.name),
  ]
  return `${REVIEW_COMMAND} ${formatSettings(settings)}`
}
