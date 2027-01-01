import { z } from "zod"
import { describeError, type Logger } from "../logger.js"
import type { ReviewComment } from "../review/comment-mapping.js"
import type { PrContext } from "./event.js"

/**
 * Minimal structural type for injection — the real getOctokit() instance is
 * structurally compatible (compiler-enforced by an expectTypeOf test in
 * client.test.ts); test stubs are plain objects. `data: unknown` is
 * deliberate: it forces Zod parsing and makes the diff media type (which
 * returns a string, not JSON) legal without a cast. Method syntax keeps the
 * real octokit assignable under strictFunctionTypes.
 */
export type OctokitLike = {
  graphql<T = unknown>(query: string, parameters?: Record<string, unknown>): Promise<T>
  rest: {
    pulls: {
      get(params: {
        owner: string
        repo: string
        pull_number: number
        mediaType?: { format: string }
      }): Promise<{ data: unknown }>
      createReview(params: {
        owner: string
        repo: string
        pull_number: number
        commit_id: string
        event: "COMMENT"
        body: string
        comments?: ReviewComment[]
      }): Promise<{ data: unknown }>
    }
    repos: {
      getCollaboratorPermissionLevel(params: {
        owner: string
        repo: string
        username: string
      }): Promise<{ data: unknown }>
    }
    issues: {
      listComments(params: {
        owner: string
        repo: string
        issue_number: number
        per_page?: number
        page?: number
      }): Promise<{ data: unknown }>
      createComment(params: {
        owner: string
        repo: string
        issue_number: number
        body: string
      }): Promise<{ data: unknown }>
      updateComment(params: {
        owner: string
        repo: string
        comment_id: number
        body: string
      }): Promise<{ data: unknown }>
    }
    checks: {
      create(params: {
        owner: string
        repo: string
        name: string
        head_sha: string
        status: "in_progress"
      }): Promise<{ data: unknown }>
      update(params: {
        owner: string
        repo: string
        check_run_id: number
        status: "completed"
        conclusion: CheckRunConclusion
        output: CheckRunOutput
      }): Promise<{ data: unknown }>
    }
  }
}

/** The conclusion grades the run, not the code: a completed review is
 *  `success` regardless of findings, a skip is `neutral`, `failure` is
 *  reserved for the pipeline itself erroring, and `cancelled` closes the
 *  check when the workflow run is cancelled mid-review. */
export type CheckRunConclusion = "success" | "neutral" | "failure" | "cancelled"

export type CheckRunOutput = { title: string; summary: string }

type DiffFetchResult = { kind: "ok"; diff: string } | { kind: "too_large" }

type SubmitReviewResult = { url: string }

type UpsertCommentResult = { url: string; created: boolean }

/** An existing inline review comment, with both positions GitHub tracks.
 *  - `line` is its place on the latest diff, and null when GitHub can't place it
 *    there, as for most outdated comments. `originalLine` is where it sat when
 *    posted.
 *  - For a multi-line comment both hold the START of the range, where GitHub's
 *    own `line` is the END. The check for already posted findings compares them
 *    with a new finding's line, which is its start line. */
export type ExistingReviewComment = {
  path: string
  body: string
  line: number | null
  originalLine: number | null
  /** GitHub writes this as ISO 8601, in UTC. */
  createdAt: string
  isResolved: boolean
  /** Replies from people who can write to the repository, oldest first. */
  maintainerReplies: string[]
}

type ExistingIssueComment = {
  body: string
  /** GitHub writes this as ISO 8601, in UTC. */
  createdAt: string
}

/** A comment a person wrote in the PR's conversation. */
export type UserComment = {
  authorLogin: string
  body: string
  url: string
}

/** Newest first. `isComplete` is false when older comments were not read. */
export type UserCommentListing = { comments: UserComment[]; isComplete: boolean }

/** Outcome of posting the inline-findings review: `rejected` is GitHub's
 *  422 on the comment anchors — the caller falls back to issue comments. */
type FindingsReviewResult = { kind: "ok"; url: string } | { kind: "rejected" }

export type GithubClient = {
  fetchPullRequest: (params: { prNumber: number }) => Promise<PrContext>
  fetchDiff: (params: { prNumber: number }) => Promise<DiffFetchResult>
  submitReview: (params: {
    prNumber: number
    commitId: string
    body: string
  }) => Promise<SubmitReviewResult>
  postFindingsReview: (params: {
    prNumber: number
    commitId: string
    body: string
    comments: ReviewComment[]
  }) => Promise<FindingsReviewResult>
  postIssueComment: (params: { prNumber: number; body: string }) => Promise<{ url: string }>
  fetchBotReviewComments: (params: { prNumber: number }) => Promise<ExistingReviewComment[]>
  fetchBotIssueComments: (params: { prNumber: number }) => Promise<ExistingIssueComment[]>
  fetchUserComments: (params: { prNumber: number }) => Promise<UserCommentListing>
  canWriteToRepository: (login: string) => Promise<boolean>
  upsertSummaryComment: (params: {
    prNumber: number
    body: string
    anchor: string
  }) => Promise<UpsertCommentResult>
  createCheckRun: (params: { headSha: string; name: string }) => Promise<{ checkRunId: number }>
  updateCheckRun: (params: {
    checkRunId: number
    conclusion: CheckRunConclusion
    output: CheckRunOutput
  }) => Promise<void>
}

/** The pullRequestEventSchema fields minus the event wrapper — what the REST
 *  pulls.get response must provide to build a PrContext. */
const prResponseSchema = z.object({
  number: z.int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string() }),
})

const urlResponseSchema = z.object({ html_url: z.string() })

/** One page of review threads. `viewerDidAuthor` marks what the token's own
 *  identity wrote. Logins can't: GraphQL spells an App's login without the
 *  `[bot]` suffix that REST and `viewer` give it. The query reads a thread's
 *  opening comment and its newest 100 comments, the most GitHub returns at once.
 *  The newest are read because the last reply decides what happens to the finding. */
const REVIEW_THREADS_QUERY = `
query ($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          openingComment: comments(first: 1) { nodes { ...threadComment } }
          latestComments: comments(last: 100) { nodes { ...threadComment } }
        }
      }
    }
  }
}
fragment threadComment on PullRequestReviewComment {
  id
  viewerDidAuthor
  state
  author { __typename login }
  body
  createdAt
  path
  line
  startLine
  originalLine
  originalStartLine
}`

const threadCommentSchema = z.object({
  id: z.string(),
  viewerDidAuthor: z.boolean(),
  /** `SUBMITTED`, or `PENDING` for a draft. */
  state: z.string(),
  /** Null once the author's account is deleted. */
  author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
  body: z.string(),
  createdAt: z.string(),
  path: z.string(),
  line: z.int().positive().nullable(),
  startLine: z.int().positive().nullable(),
  originalLine: z.int().positive().nullable(),
  originalStartLine: z.int().positive().nullable(),
})

type ThreadComment = z.infer<typeof threadCommentSchema>

/** A review thread the bot opened: its finding, then the posted replies among the
 *  thread's newest 100 comments. */
type BotThread = {
  finding: ThreadComment
  replies: ThreadComment[]
  isResolved: boolean
}

const reviewThreadsResponseSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      reviewThreads: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        nodes: z.array(
          z.object({
            isResolved: z.boolean(),
            openingComment: z.object({ nodes: z.array(threadCommentSchema) }),
            latestComments: z.object({ nodes: z.array(threadCommentSchema) }),
          }),
        ),
      }),
    }),
  }),
})

/** One page of the PR's conversation, asked for from the newest comment back.
 *  Within a page, GitHub still returns the oldest comment first. */
const PULL_REQUEST_COMMENTS_QUERY = `
query ($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      comments(last: 100, before: $cursor) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          author { __typename login }
          body
          url
        }
      }
    }
  }
}`

const pullRequestCommentsResponseSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      comments: z.object({
        pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: z.string().nullable() }),
        nodes: z.array(
          z.object({
            /** Null once the author's account is deleted. */
            author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
            body: z.string(),
            url: z.string(),
          }),
        ),
      }),
    }),
  }),
})

const permissionResponseSchema = z.object({ permission: z.string() })

/** The two levels of GitHub's permission lookup that can push. It reports the
 *  maintain role as `write` and the triage role as `read`. */
const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(["admin", "write"])

const checkRunResponseSchema = z.object({ id: z.int().positive() })

const issueCommentListSchema = z.array(
  z.object({
    id: z.int().positive(),
    body: z.string(),
    html_url: z.string(),
    created_at: z.string(),
    user: z.object({ login: z.string() }).nullable(),
  }),
)

/** Octokit request errors carry a numeric `status` — duck-typed so stubs and
 *  future octokit versions need no instanceof on octokit internals. */
const errorStatus = (error: unknown): number | undefined => {
  if (typeof error !== "object" || error === null) return undefined
  if (!("status" in error) || typeof error.status !== "number") return undefined
  return error.status
}

export const createGithubClient = (
  { octokit, owner, repo }: { octokit: OctokitLike; owner: string; repo: string },
  logger: Logger,
): GithubClient => {
  /** Stops a listing at 1,000 comments or threads. The rest is not read, and a
   *  warning says so. */
  const MAX_PAGES = 10
  const PER_PAGE = 100

  const parseReviewUrl = (data: unknown): string => {
    const parsed = urlResponseSchema.safeParse(data)

    if (!parsed.success) throw new Error("unexpected review response shape")
    return parsed.data.html_url
  }

  const fetchPullRequest = async ({ prNumber }: { prNumber: number }): Promise<PrContext> => {
    const response = await octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
    })
    const parsed = prResponseSchema.safeParse(response.data)

    if (!parsed.success) {
      throw new Error("unexpected pull request response shape")
    }
    const pullRequest = parsed.data
    return {
      prNumber: pullRequest.number,
      title: pullRequest.title,
      body: pullRequest.body,
      headSha: pullRequest.head.sha,
      headRef: pullRequest.head.ref,
      baseRef: pullRequest.base.ref,
    }
  }

  const fetchDiff = async ({ prNumber }: { prNumber: number }): Promise<DiffFetchResult> => {
    try {
      const response = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
        mediaType: { format: "diff" },
      })

      if (typeof response.data !== "string") {
        throw new Error("expected a unified diff string from the diff media type")
      }
      return { kind: "ok", diff: response.data }
    } catch (fetchError) {
      // GitHub answers 406 when the diff exceeds its API limits (>300 files or >20k lines)
      if (errorStatus(fetchError) === 406) {
        logger.warn("diff exceeds GitHub's diff API limits", { prNumber })
        return { kind: "too_large" }
      }
      throw fetchError
    }
  }

  /** The token identity's login — the author of everything this client
   *  posts. Memoized: the login never changes within a run, and both methods
   *  that read issue comments compare authors with it. App installation tokens
   *  resolve `viewer` to a Bot whose login usually already carries the
   *  `[bot]` suffix — append it only when absent, or the lookup targets a
   *  nonexistent `<slug>[bot][bot]` user. User tokens (PATs) post as the
   *  user, so their login gets no suffix at all. */
  let botLoginCache: string | undefined
  const resolveBotLogin = async (): Promise<string> => {
    if (botLoginCache) return botLoginCache
    const viewer = await octokit.graphql<{
      viewer: { login: string; __typename: string }
    }>("query { viewer { login __typename } }")
    const { login, __typename } = viewer.viewer
    botLoginCache = __typename === "Bot" && !login.endsWith("[bot]") ? `${login}[bot]` : login
    return botLoginCache
  }

  /** Body-only review — the vehicle for skip notices. */
  const submitReview = async ({
    prNumber,
    commitId,
    body,
  }: {
    prNumber: number
    commitId: string
    body: string
  }): Promise<SubmitReviewResult> => {
    const response = await octokit.rest.pulls.createReview({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: commitId,
      event: "COMMENT",
      body,
    })
    return { url: parseReviewUrl(response.data) }
  }

  /** The inline-findings batch: one review carrying every anchorable
   *  finding, body kept to the caller's invisible marker so the timeline
   *  shows a bare "reviewed" event. GitHub answers 422 when an anchor is
   *  not part of the diff — e.g. a force-push racing the run — reported as
   *  `rejected` so the caller can re-route the findings to issue comments. */
  const postFindingsReview = async ({
    prNumber,
    commitId,
    body,
    comments,
  }: {
    prNumber: number
    commitId: string
    body: string
    comments: ReviewComment[]
  }): Promise<FindingsReviewResult> => {
    try {
      const response = await octokit.rest.pulls.createReview({
        owner,
        repo,
        pull_number: prNumber,
        commit_id: commitId,
        event: "COMMENT",
        body,
        comments,
      })
      return { kind: "ok", url: parseReviewUrl(response.data) }
    } catch (submitError) {
      if (errorStatus(submitError) !== 422) throw submitError
      logger.warn("inline comment anchors rejected (422)", {
        prNumber,
        rejectedCommentCount: comments.length,
      })
      return { kind: "rejected" }
    }
  }

  const postIssueComment = async ({
    prNumber,
    body,
  }: {
    prNumber: number
    body: string
  }): Promise<{ url: string }> => {
    const response = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    })
    const parsed = urlResponseSchema.safeParse(response.data)

    if (!parsed.success) {
      throw new Error("unexpected issue comment response shape")
    }
    return { url: parsed.data.html_url }
  }

  /** GitHub returns a draft comment only to the person who wrote it, so a run with
   *  that person's own token gets their unsent drafts. A draft must not reach the
   *  model or settle a finding. */
  const isPosted = ({ state }: ThreadComment): boolean => state === "SUBMITTED"

  /** The threads whose first comment this token's identity wrote. Only those
   *  count: anchors drive dedup, and anyone can paste an
   *  `<!-- umm-actually:... -->` marker into a comment — without this check that
   *  would silently suppress a real future finding. */
  const fetchBotThreads = async (prNumber: number): Promise<BotThread[]> => {
    // Each page adds its threads here and names the cursor of the next one
    const botThreads: BotThread[] = []
    let cursor: string | null = null

    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await octokit.graphql(REVIEW_THREADS_QUERY, {
        owner,
        repo,
        prNumber,
        cursor,
      })
      const parsed = reviewThreadsResponseSchema.safeParse(response)

      if (!parsed.success) {
        throw new Error("unexpected review threads response shape")
      }
      const { pageInfo, nodes: threads } = parsed.data.repository.pullRequest.reviewThreads

      for (const { isResolved, openingComment, latestComments } of threads) {
        const finding = openingComment.nodes.find(isPosted)

        if (!finding?.viewerDidAuthor) continue

        // A thread of 100 comments or fewer has its opening comment in both lists
        const replies = latestComments.nodes.filter((comment) => {
          return isPosted(comment) && comment.id !== finding.id
        })
        botThreads.push({ finding, replies, isResolved })
      }

      if (!pageInfo.hasNextPage) break
      cursor = pageInfo.endCursor

      if (page === MAX_PAGES) {
        logger.warn("review threads page cap reached", {
          prNumber,
          botThreadCount: botThreads.length,
        })
      }
    }

    return botThreads
  }

  /** Fails closed, so an author whose permission is unknown counts as one who
   *  can't write. A reply can make the bot leave a finding out, and a comment
   *  with settings decides what a review costs. */
  const canWriteToRepository = async (login: string): Promise<boolean> => {
    try {
      const response = await octokit.rest.repos.getCollaboratorPermissionLevel({
        owner,
        repo,
        username: login,
      })
      return WRITE_PERMISSIONS.has(permissionResponseSchema.parse(response.data).permission)
    } catch (lookupError) {
      logger.warn(
        "failed to look up a comment author's permission — treating them as unable to write",
        { login, error: describeError(lookupError) },
      )
      return false
    }
  }

  /** The people among the replies' authors who can write to the repository.
   *  Apps are left out, because another bot's reply is no maintainer's decision. */
  const findMaintainerLogins = async (
    replies: ReadonlyArray<ThreadComment>,
  ): Promise<ReadonlySet<string>> => {
    const replyAuthorLogins = new Set(
      replies.flatMap(({ author }) => (author?.__typename === "User" ? [author.login] : [])),
    )
    const lookups = await Promise.all(
      Array.from(replyAuthorLogins, async (login) => ({
        login,
        canWrite: await canWriteToRepository(login),
      })),
    )
    return new Set(lookups.filter(({ canWrite }) => canWrite).map(({ login }) => login))
  }

  /** The bot's inline findings with what happened to them since: whether the
   *  thread is resolved, and what people who can write to the repository
   *  replied. */
  const fetchBotReviewComments = async ({
    prNumber,
  }: {
    prNumber: number
  }): Promise<ExistingReviewComment[]> => {
    const botThreads = await fetchBotThreads(prNumber)
    const allReplies = botThreads.flatMap(({ replies }) => replies)
    const maintainerLogins = await findMaintainerLogins(allReplies)

    // The type is checked again because GraphQL leaves out an App's `[bot]`
    // suffix, so an App can carry the same login as its owner
    const isMaintainerReply = ({ author }: ThreadComment): boolean => {
      return author?.__typename === "User" && maintainerLogins.has(author.login)
    }

    const maintainerReplyCount = allReplies.filter(isMaintainerReply).length
    logger.info("fetched bot review comments", {
      prNumber,
      count: botThreads.length,
      maintainerReplyCount,
      ignoredReplyCount: allReplies.length - maintainerReplyCount,
    })

    return botThreads.map(({ finding, replies, isResolved }) => ({
      path: finding.path,
      body: finding.body,
      line: finding.startLine ?? finding.line,
      originalLine: finding.originalStartLine ?? finding.originalLine,
      createdAt: finding.createdAt,
      isResolved,
      maintainerReplies: replies.filter(isMaintainerReply).map((reply) => reply.body),
    }))
  }

  /** The bot's own issue comments on the PR: the status comment, which shows that
   *  the bot ran here before, and the findings posted as issue comments. Filtered
   *  by author for the same reason as fetchBotThreads: anyone can paste an anchor
   *  marker. */
  const fetchBotIssueComments = async ({
    prNumber,
  }: {
    prNumber: number
  }): Promise<ExistingIssueComment[]> => {
    const botLogin = await resolveBotLogin()
    const allComments: ExistingIssueComment[] = []

    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: PER_PAGE,
        page,
      })
      const parsed = issueCommentListSchema.safeParse(response.data)

      if (!parsed.success) {
        throw new Error("unexpected issue comments response shape")
      }
      allComments.push(
        ...parsed.data
          .filter((comment) => comment.user?.login === botLogin)
          .map((comment) => ({ body: comment.body, createdAt: comment.created_at })),
      )
      if (parsed.data.length < PER_PAGE) break
      if (page === MAX_PAGES) {
        logger.warn("issue comments page cap reached", { prNumber })
      }
    }

    return allComments
  }

  /** What people wrote in the PR's conversation, newest first. Review comments,
   *  Apps and deleted accounts are left out. */
  const fetchUserComments = async ({
    prNumber,
  }: {
    prNumber: number
  }): Promise<UserCommentListing> => {
    /** Reaches every comment of a PR, because GitHub takes no more than 2,500
     *  (measured, its documentation names no limit). A maintainer's settings then
     *  count however many comments follow them. */
    const MAX_CONVERSATION_PAGES = 25

    // Each page adds its comments here and names the cursor of the next older one
    const userComments: UserComment[] = []
    let cursor: string | null = null

    for (let page = 1; page <= MAX_CONVERSATION_PAGES; page++) {
      const response = await octokit.graphql(PULL_REQUEST_COMMENTS_QUERY, {
        owner,
        repo,
        prNumber,
        cursor,
      })
      const parsed = pullRequestCommentsResponseSchema.safeParse(response)

      if (!parsed.success) {
        throw new Error("unexpected pull request comments response shape")
      }
      const { pageInfo, nodes: commentsOldestFirst } = parsed.data.repository.pullRequest.comments

      for (const { author, body, url } of commentsOldestFirst.toReversed()) {
        if (author?.__typename === "User") {
          userComments.push({ authorLogin: author.login, body, url })
        }
      }

      if (!pageInfo.hasPreviousPage) return { comments: userComments, isComplete: true }
      cursor = pageInfo.startCursor
    }

    logger.warn("pull request comments page cap reached", {
      prNumber,
      userCommentCount: userComments.length,
    })
    return { comments: userComments, isComplete: false }
  }

  const upsertSummaryComment = async ({
    prNumber,
    body,
    anchor,
  }: {
    prNumber: number
    body: string
    anchor: string
  }): Promise<UpsertCommentResult> => {
    // Only the bot's own comment is an update target — a pasted anchor from
    // another author must not hijack the receipt (the edit would 403 anyway;
    // bots can't modify other users' comments). The anchor must open the
    // body: finding comments carry model-generated text that could quote the
    // marker mid-body, and matching one would overwrite the finding.
    const botLogin = await resolveBotLogin()
    let totalFetched = 0

    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: PER_PAGE,
        page,
      })
      const parsed = issueCommentListSchema.safeParse(response.data)

      if (!parsed.success) {
        throw new Error("unexpected issue comments response shape")
      }
      totalFetched += parsed.data.length

      const existingComment = parsed.data.find(
        (comment) => comment.user?.login === botLogin && comment.body.startsWith(anchor),
      )

      if (existingComment) {
        const updateResponse = await octokit.rest.issues.updateComment({
          owner,
          repo,
          comment_id: existingComment.id,
          body,
        })
        const updateParsed = urlResponseSchema.safeParse(updateResponse.data)

        if (!updateParsed.success) {
          throw new Error("unexpected issue comment response shape")
        }
        logger.info("updated summary comment", { prNumber })
        return { url: updateParsed.data.html_url, created: false }
      }

      if (parsed.data.length < PER_PAGE) break
      if (page === MAX_PAGES) {
        logger.warn("issue comments page cap reached", {
          prNumber,
          totalFetched,
        })
      }
    }

    const response = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    })
    const parsed = urlResponseSchema.safeParse(response.data)

    if (!parsed.success) {
      throw new Error("unexpected issue comment response shape")
    }
    logger.info("created summary comment", { prNumber })
    return { url: parsed.data.html_url, created: true }
  }

  /** Opens the check run under the token's App identity, which is what puts
   *  the app avatar on the checks list instead of the generic Actions logo.
   *  Requires `checks: write` on the token — callers treat a rejection as
   *  a degradation, not a review failure. */
  const createCheckRun = async ({
    headSha,
    name,
  }: {
    headSha: string
    name: string
  }): Promise<{ checkRunId: number }> => {
    const response = await octokit.rest.checks.create({
      owner,
      repo,
      name,
      head_sha: headSha,
      status: "in_progress",
    })
    const parsed = checkRunResponseSchema.safeParse(response.data)

    if (!parsed.success) {
      throw new Error("unexpected check run response shape")
    }
    return { checkRunId: parsed.data.id }
  }

  /** Marks the check run as completed with a conclusion and details page. */
  const updateCheckRun = async ({
    checkRunId,
    conclusion,
    output,
  }: {
    checkRunId: number
    conclusion: CheckRunConclusion
    output: CheckRunOutput
  }): Promise<void> => {
    await octokit.rest.checks.update({
      owner,
      repo,
      check_run_id: checkRunId,
      status: "completed",
      conclusion,
      output,
    })
  }

  return {
    fetchPullRequest,
    fetchDiff,
    submitReview,
    postFindingsReview,
    postIssueComment,
    fetchBotReviewComments,
    fetchBotIssueComments,
    fetchUserComments,
    canWriteToRepository,
    upsertSummaryComment,
    createCheckRun,
    updateCheckRun,
  }
}
