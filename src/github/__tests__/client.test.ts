import { readFileSync } from "node:fs"
import type { getOctokit } from "@actions/github"
import { describe, expect, expectTypeOf, it } from "vitest"
import { createTestLogger, logsWithMessage } from "../../__tests__/test-logger.js"
import type { ReviewComment } from "../../review/comment-mapping.js"
import { createGithubClient, type OctokitLike, type UserComment } from "../client.js"

const pullGetResponse: Record<string, unknown> = JSON.parse(
  readFileSync(new URL("../../../fixtures/pull.get.json", import.meta.url), "utf8"),
)

type StubResponse = { data: unknown } | { error: unknown }

type GraphqlResponse = { data: unknown } | { error: unknown }

/** Records every call; replays queued responses in order, throwing queued errors.
 *  Permission lookups are answered by login instead. */
const makeOctokitStub = ({
  getResponses = [],
  createReviewResponses = [],
  listCommentsResponses = [],
  createCommentResponses = [],
  updateCommentResponses = [],
  checksCreateResponses = [],
  checksUpdateResponses = [],
  graphqlResponses = [],
  permissionResponses = {},
}: {
  getResponses?: StubResponse[]
  createReviewResponses?: StubResponse[]
  listCommentsResponses?: StubResponse[]
  createCommentResponses?: StubResponse[]
  updateCommentResponses?: StubResponse[]
  checksCreateResponses?: StubResponse[]
  checksUpdateResponses?: StubResponse[]
  graphqlResponses?: GraphqlResponse[]
  /** Keyed by login, because the client looks authors up at the same time. */
  permissionResponses?: Record<string, StubResponse>
} = {}) => {
  const getCalls: Record<string, unknown>[] = []
  const createReviewCalls: Record<string, unknown>[] = []
  const listCommentsCalls: Record<string, unknown>[] = []
  const createCommentCalls: Record<string, unknown>[] = []
  const updateCommentCalls: Record<string, unknown>[] = []
  const checksCreateCalls: Record<string, unknown>[] = []
  const checksUpdateCalls: Record<string, unknown>[] = []
  const permissionCalls: Record<string, unknown>[] = []
  const graphqlCalls: {
    query: string
    parameters?: Record<string, unknown>
  }[] = []

  const takeNext = (
    queue: StubResponse[],
    callCount: number,
    operation: string,
  ): { data: unknown } => {
    const next = queue[callCount - 1]

    if (next === undefined) {
      throw new Error(`stub: unexpected ${operation} call #${callCount}`)
    }
    if ("error" in next) throw next.error
    return next
  }

  const octokit: OctokitLike = {
    graphql: <T = unknown>(query: string, parameters?: Record<string, unknown>): Promise<T> => {
      graphqlCalls.push({ query, ...(parameters ? { parameters } : {}) })
      const next = graphqlResponses[graphqlCalls.length - 1]

      if (next === undefined) {
        throw new Error(`stub: unexpected graphql call #${graphqlCalls.length}`)
      }
      if ("error" in next) return Promise.reject(next.error)
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- test stub must satisfy the generic signature
      return Promise.resolve(next.data as T)
    },
    rest: {
      pulls: {
        get: async (params) => {
          getCalls.push(params)
          return takeNext(getResponses, getCalls.length, "pulls.get")
        },
        createReview: async (params) => {
          createReviewCalls.push(params)
          return takeNext(createReviewResponses, createReviewCalls.length, "pulls.createReview")
        },
      },
      repos: {
        getCollaboratorPermissionLevel: async (params) => {
          permissionCalls.push(params)
          const response = permissionResponses[params.username]
          return takeNext(response ? [response] : [], 1, `permission of ${params.username}`)
        },
      },
      issues: {
        listComments: async (params) => {
          listCommentsCalls.push(params)
          return takeNext(listCommentsResponses, listCommentsCalls.length, "issues.listComments")
        },
        createComment: async (params) => {
          createCommentCalls.push(params)
          return takeNext(createCommentResponses, createCommentCalls.length, "issues.createComment")
        },
        updateComment: async (params) => {
          updateCommentCalls.push(params)
          return takeNext(updateCommentResponses, updateCommentCalls.length, "issues.updateComment")
        },
      },
      checks: {
        create: async (params) => {
          checksCreateCalls.push(params)
          return takeNext(checksCreateResponses, checksCreateCalls.length, "checks.create")
        },
        update: async (params) => {
          checksUpdateCalls.push(params)
          return takeNext(checksUpdateResponses, checksUpdateCalls.length, "checks.update")
        },
      },
    },
  }

  return {
    octokit,
    getCalls,
    createReviewCalls,
    listCommentsCalls,
    createCommentCalls,
    updateCommentCalls,
    checksCreateCalls,
    checksUpdateCalls,
    permissionCalls,
    graphqlCalls,
  }
}

const makeClient = (stub: { octokit: OctokitLike }) => {
  const logger = createTestLogger()
  const client = createGithubClient(
    { octokit: stub.octokit, owner: "aliasunder", repo: "fixture" },
    logger,
  )
  return { client, logger }
}

const makeStatusError = (status: number): Error =>
  Object.assign(new Error(`HTTP ${status}`), { status })

const inlineComment: ReviewComment = {
  path: "src/greeter.ts",
  line: 145,
  side: "RIGHT",
  body: "Whitespace-only keys pass the empty-key guard",
}

describe("OctokitLike", () => {
  it("stays assignable from the real getOctokit() instance", () => {
    // Compile-time assertion: fails `tsc` (and this suite) if an
    // @actions/github upgrade drifts the real octokit's shape away from
    // the structural type our client accepts.
    expectTypeOf<ReturnType<typeof getOctokit>>().toExtend<OctokitLike>()
  })
})

describe("fetchPullRequest", () => {
  it("maps the pulls.get response onto a PrContext", async () => {
    const stub = makeOctokitStub({ getResponses: [{ data: pullGetResponse }] })
    const { client } = makeClient(stub)

    const prContext = await client.fetchPullRequest({ prNumber: 7 })

    expect(stub.getCalls).toEqual([{ owner: "aliasunder", repo: "fixture", pull_number: 7 }])
    expect(prContext).toEqual({
      prNumber: 7,
      title: "feat: trim names before greeting",
      body: "Trims whitespace from names and validates registry keys.",
      headSha: "abc123def456abc123def456abc123def456abc1",
      headRef: "feat/trim-names",
      baseRef: "main",
    })
  })

  it("preserves a null PR body", async () => {
    const stub = makeOctokitStub({
      getResponses: [{ data: { ...pullGetResponse, body: null } }],
    })
    const { client } = makeClient(stub)

    const prContext = await client.fetchPullRequest({ prNumber: 7 })

    expect(prContext.body).toBeNull()
  })

  it("throws on a response missing the pull request fields", async () => {
    const stub = makeOctokitStub({
      getResponses: [{ data: { message: "Not Found" } }],
    })
    const { client } = makeClient(stub)

    await expect(client.fetchPullRequest({ prNumber: 7 })).rejects.toThrow(
      new Error("unexpected pull request response shape"),
    )
  })
})

describe("fetchDiff", () => {
  it("requests the diff media type and returns the diff string", async () => {
    const diff = "diff --git a/src/greeter.ts b/src/greeter.ts\n"
    const stub = makeOctokitStub({ getResponses: [{ data: diff }] })
    const { client } = makeClient(stub)

    const result = await client.fetchDiff({ prNumber: 7 })

    expect(stub.getCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        pull_number: 7,
        mediaType: { format: "diff" },
      },
    ])
    expect(result).toEqual({ kind: "ok", diff })
  })

  it("maps a 406 to too_large", async () => {
    const stub = makeOctokitStub({
      getResponses: [{ error: makeStatusError(406) }],
    })
    const { client, logger } = makeClient(stub)

    const result = await client.fetchDiff({ prNumber: 7 })

    expect(result).toEqual({ kind: "too_large" })
    expect(logsWithMessage(logger, "diff exceeds GitHub's diff API limits")).toEqual([
      {
        level: "warn",
        message: "diff exceeds GitHub's diff API limits",
        data: { prNumber: 7 },
      },
    ])
  })

  it("rethrows a non-406 error", async () => {
    const stub = makeOctokitStub({
      getResponses: [{ error: makeStatusError(500) }],
    })
    const { client } = makeClient(stub)

    await expect(client.fetchDiff({ prNumber: 7 })).rejects.toThrow(makeStatusError(500))
  })

  it("rethrows an error that carries no status property", async () => {
    const stub = makeOctokitStub({
      getResponses: [{ error: new Error("socket hang up") }],
    })
    const { client } = makeClient(stub)

    await expect(client.fetchDiff({ prNumber: 7 })).rejects.toThrow(new Error("socket hang up"))
  })

  it("throws when the diff response is not a string", async () => {
    const stub = makeOctokitStub({ getResponses: [{ data: { diff: true } }] })
    const { client } = makeClient(stub)

    await expect(client.fetchDiff({ prNumber: 7 })).rejects.toThrow(
      new Error("expected a unified diff string from the diff media type"),
    )
  })
})

describe("submitReview", () => {
  const reviewUrl = "https://github.com/aliasunder/fixture/pull/7#pullrequestreview-1"

  it("posts a body-only review and returns the review url", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ data: { html_url: reviewUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.submitReview({
      prNumber: 7,
      commitId: "abc123",
      body: "skip notice",
    })

    // toStrictEqual: proves no comments key rides along
    expect(stub.createReviewCalls).toStrictEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        pull_number: 7,
        commit_id: "abc123",
        event: "COMMENT",
        body: "skip notice",
      },
    ])
    expect(result).toEqual({ url: reviewUrl })
  })

  it("propagates errors without a retry", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ error: makeStatusError(403) }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.submitReview({
        prNumber: 7,
        commitId: "abc123",
        body: "skip notice",
      }),
    ).rejects.toThrow(makeStatusError(403))
    expect(stub.createReviewCalls).toHaveLength(1)
  })

  it("throws when the review response has no html_url", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ data: { id: 1 } }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.submitReview({
        prNumber: 7,
        commitId: "abc123",
        body: "skip notice",
      }),
    ).rejects.toThrow(new Error("unexpected review response shape"))
  })
})

describe("postFindingsReview", () => {
  const reviewUrl = "https://github.com/aliasunder/fixture/pull/7#pullrequestreview-1"
  const markerBody = "<!-- umm-actually-review -->"

  it("posts the marker body with comments and returns ok with the url", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ data: { html_url: reviewUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.postFindingsReview({
      prNumber: 7,
      commitId: "abc123",
      body: markerBody,
      comments: [inlineComment],
    })

    expect(stub.createReviewCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        pull_number: 7,
        commit_id: "abc123",
        event: "COMMENT",
        body: markerBody,
        comments: [inlineComment],
      },
    ])
    expect(result).toEqual({ kind: "ok", url: reviewUrl })
  })

  it("reports rejected on a 422 without retrying", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ error: makeStatusError(422) }],
    })
    const { client, logger } = makeClient(stub)

    const result = await client.postFindingsReview({
      prNumber: 7,
      commitId: "abc123",
      body: markerBody,
      comments: [inlineComment],
    })

    expect(result).toEqual({ kind: "rejected" })
    expect(stub.createReviewCalls).toHaveLength(1)
    expect(logsWithMessage(logger, "inline comment anchors rejected (422)")).toEqual([
      {
        level: "warn",
        message: "inline comment anchors rejected (422)",
        data: { prNumber: 7, rejectedCommentCount: 1 },
      },
    ])
  })

  it("propagates non-422 errors", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ error: makeStatusError(403) }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.postFindingsReview({
        prNumber: 7,
        commitId: "abc123",
        body: markerBody,
        comments: [inlineComment],
      }),
    ).rejects.toThrow(makeStatusError(403))
  })

  it("throws when the review response has no html_url", async () => {
    const stub = makeOctokitStub({
      createReviewResponses: [{ data: { id: 1 } }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.postFindingsReview({
        prNumber: 7,
        commitId: "abc123",
        body: markerBody,
        comments: [inlineComment],
      }),
    ).rejects.toThrow(new Error("unexpected review response shape"))
  })
})

describe("postIssueComment", () => {
  const commentUrl = "https://github.com/aliasunder/fixture/pull/7#issuecomment-9"

  it("posts the body and returns the comment url", async () => {
    const stub = makeOctokitStub({
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.postIssueComment({
      prNumber: 7,
      body: "beyond-diff finding",
    })

    expect(stub.createCommentCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        body: "beyond-diff finding",
      },
    ])
    expect(result).toEqual({ url: commentUrl })
  })

  it("throws on a malformed response", async () => {
    const stub = makeOctokitStub({
      createCommentResponses: [{ data: { id: 1 } }],
    })
    const { client } = makeClient(stub)

    await expect(client.postIssueComment({ prNumber: 7, body: "finding" })).rejects.toThrow(
      new Error("unexpected issue comment response shape"),
    )
  })

  it("propagates errors", async () => {
    const stub = makeOctokitStub({
      createCommentResponses: [{ error: makeStatusError(403) }],
    })
    const { client } = makeClient(stub)

    await expect(client.postIssueComment({ prNumber: 7, body: "finding" })).rejects.toThrow(
      makeStatusError(403),
    )
  })
})

describe("fetchBotReviewComments", () => {
  const FINDING_TIME = "2026-01-02T10:00:00Z"
  const REPLY_TIME = "2026-01-02T11:00:00Z"

  const threadComment = (overrides: Record<string, unknown>) => ({
    viewerDidAuthor: false,
    state: "SUBMITTED",
    author: { __typename: "User", login: "maintainer" },
    body: "a comment",
    createdAt: REPLY_TIME,
    path: "src/a.ts",
    line: 48,
    startLine: null,
    originalLine: 42,
    originalStartLine: null,
    ...overrides,
  })
  // GraphQL spells the App's login without the [bot] suffix REST gives it
  const botFinding = (overrides: Record<string, unknown> = {}) => {
    return threadComment({
      viewerDidAuthor: true,
      author: { __typename: "Bot", login: "umm-actually" },
      body: "a finding",
      createdAt: FINDING_TIME,
      ...overrides,
    })
  }
  const replyFrom = (login: string, body: string) => {
    return threadComment({ author: { __typename: "User", login }, body })
  }
  /** Splits the comments the way the query does: the first one, and the newest 100. */
  const thread = (comments: Record<string, unknown>[], { isResolved = false } = {}) => {
    const identifiedComments = comments.map((comment, index) => ({
      id: `comment-${index}`,
      ...comment,
    }))
    return {
      isResolved,
      openingComment: { nodes: identifiedComments.slice(0, 1) },
      latestComments: { nodes: identifiedComments.slice(-100) },
    }
  }
  const threadsPage = (threads: unknown[], nextCursor: string | null = null) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: nextCursor !== null, endCursor: nextCursor },
            nodes: threads,
          },
        },
      },
    },
  })
  const permission = (level: string) => ({ data: { permission: level } })

  it("returns a finding with both line positions, its time, its thread's state and its replies", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [
        threadsPage([
          thread(
            [
              botFinding({ body: "finding 1" }),
              replyFrom("maintainer", "Fixed in abc1234."),
              replyFrom("maintainer", "Reverted, still open."),
            ],
            { isResolved: true },
          ),
          thread([
            botFinding({ body: "finding 2", path: "src/b.ts", line: null, originalLine: 10 }),
          ]),
        ]),
      ],
      permissionResponses: { maintainer: permission("write") },
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments).toEqual([
      {
        path: "src/a.ts",
        body: "finding 1",
        line: 48,
        originalLine: 42,
        createdAt: FINDING_TIME,
        isResolved: true,
        maintainerReplies: ["Fixed in abc1234.", "Reverted, still open."],
      },
      {
        path: "src/b.ts",
        body: "finding 2",
        line: null,
        originalLine: 10,
        createdAt: FINDING_TIME,
        isResolved: false,
        maintainerReplies: [],
      },
    ])
  })

  it("uses the range start for multi-line comments, matching the anchor's line convention", async () => {
    // GitHub's `line` is the END of a multi-line range; anchors embed the
    // finding's line, which is the START — a 10..200 span compared by its
    // end would blow past LINE_PROXIMITY and re-post as a duplicate.
    const stub = makeOctokitStub({
      graphqlResponses: [
        threadsPage([
          thread([
            botFinding({ line: 200, startLine: 10, originalLine: 190, originalStartLine: 12 }),
          ]),
        ]),
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map(({ line, originalLine }) => ({ line, originalLine }))).toEqual([
      { line: 10, originalLine: 12 },
    ])
  })

  it("returns a comment on a whole file with neither line position", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [threadsPage([thread([botFinding({ line: null, originalLine: null })])])],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map(({ line, originalLine }) => ({ line, originalLine }))).toEqual([
      { line: null, originalLine: null },
    ])
  })

  it("drops threads another account opened, even with a spoofed anchor or a later bot comment", async () => {
    const spoofedAnchor = "spoof\n\n<!-- umm-actually:src/a.ts:correctness:42 -->"
    const stub = makeOctokitStub({
      graphqlResponses: [
        threadsPage([
          thread([replyFrom("someone", spoofedAnchor)]),
          thread([replyFrom("someone", "a question"), botFinding({ body: "not the first" })]),
          thread([botFinding({ body: "real finding" })]),
        ]),
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map((comment) => comment.body)).toEqual(["real finding"])
  })

  it("leaves out the drafts a personal token's owner has not sent", async () => {
    const owner = { viewerDidAuthor: true, author: { __typename: "User", login: "owner" } }
    const stub = makeOctokitStub({
      graphqlResponses: [
        threadsPage([
          thread([
            threadComment({ ...owner, body: "a finding" }),
            threadComment({ ...owner, body: "a sent reply" }),
            threadComment({ ...owner, body: "a draft reply", state: "PENDING" }),
          ]),
          thread([threadComment({ ...owner, body: "a draft comment", state: "PENDING" })]),
        ]),
      ],
      permissionResponses: { owner: permission("admin") },
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map(({ body, maintainerReplies }) => ({ body, maintainerReplies }))).toEqual([
      { body: "a finding", maintainerReplies: ["a sent reply"] },
    ])
  })

  it("keeps the finding and the newest replies of a thread with more than 100 comments", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [
        threadsPage([
          thread([
            botFinding({ body: "a finding" }),
            replyFrom("maintainer", "Not changing this."),
            replyFrom("maintainer", "The caller checks it."),
            ...Array.from({ length: 98 }, () => replyFrom("outsider", "a comment")),
            replyFrom("maintainer", "On reflection, this is a bug."),
          ]),
        ]),
      ],
      permissionResponses: { maintainer: permission("write"), outsider: permission("read") },
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map(({ body, maintainerReplies }) => ({ body, maintainerReplies }))).toEqual([
      {
        body: "a finding",
        maintainerReplies: ["The caller checks it.", "On reflection, this is a bug."],
      },
    ])
  })

  describe("which replies count", () => {
    /** Two threads with one reply from each kind of author, and a second from the writer. */
    const makeMixedRepliesStub = () => {
      return makeOctokitStub({
        graphqlResponses: [
          threadsPage([
            thread([
              botFinding(),
              replyFrom("admin", "from an admin"),
              replyFrom("writer", "from a writer"),
              replyFrom("reader", "from a reader"),
              replyFrom("outsider", "from an outsider"),
              threadComment({
                author: { __typename: "Bot", login: "other-app" },
                body: "from another App",
              }),
              threadComment({ author: null, body: "from a deleted account" }),
            ]),
            thread([botFinding(), replyFrom("writer", "again from the writer")]),
          ]),
        ],
        permissionResponses: {
          admin: permission("admin"),
          writer: permission("write"),
          reader: permission("read"),
          outsider: permission("none"),
        },
      })
    }

    it("keeps only the replies of people who can write to the repository", async () => {
      const { client } = makeClient(makeMixedRepliesStub())

      const comments = await client.fetchBotReviewComments({ prNumber: 7 })

      expect(comments.map((comment) => comment.maintainerReplies)).toEqual([
        ["from an admin", "from a writer"],
        ["again from the writer"],
      ])
    })

    it("looks each person up once, and no App or deleted account", async () => {
      const stub = makeMixedRepliesStub()
      const { client } = makeClient(stub)

      await client.fetchBotReviewComments({ prNumber: 7 })

      expect(stub.permissionCalls).toEqual([
        { owner: "aliasunder", repo: "fixture", username: "admin" },
        { owner: "aliasunder", repo: "fixture", username: "writer" },
        { owner: "aliasunder", repo: "fixture", username: "reader" },
        { owner: "aliasunder", repo: "fixture", username: "outsider" },
      ])
    })

    it("logs how many replies counted and how many were ignored", async () => {
      const { client, logger } = makeClient(makeMixedRepliesStub())

      await client.fetchBotReviewComments({ prNumber: 7 })

      expect(logsWithMessage(logger, "fetched bot review comments")).toEqual([
        {
          level: "info",
          message: "fetched bot review comments",
          data: { prNumber: 7, count: 2, maintainerReplyCount: 3, ignoredReplyCount: 4 },
        },
      ])
    })

    it("ignores an App that carries a maintainer's login", async () => {
      const stub = makeOctokitStub({
        graphqlResponses: [
          threadsPage([
            thread([
              botFinding(),
              replyFrom("maintainer", "from the maintainer"),
              threadComment({
                author: { __typename: "Bot", login: "maintainer" },
                body: "from the maintainer's App",
              }),
            ]),
          ]),
        ],
        permissionResponses: { maintainer: permission("admin") },
      })
      const { client } = makeClient(stub)

      const comments = await client.fetchBotReviewComments({ prNumber: 7 })

      expect(comments.map((comment) => comment.maintainerReplies)).toEqual([
        ["from the maintainer"],
      ])
    })

    it("ignores the replies of an author whose permission lookup fails, and warns", async () => {
      const stub = makeOctokitStub({
        graphqlResponses: [
          threadsPage([
            thread([
              botFinding(),
              replyFrom("unknown", "from someone unknown"),
              replyFrom("maintainer", "from a maintainer"),
            ]),
          ]),
        ],
        permissionResponses: {
          unknown: { error: makeStatusError(500) },
          maintainer: permission("write"),
        },
      })
      const { client, logger } = makeClient(stub)

      const comments = await client.fetchBotReviewComments({ prNumber: 7 })

      expect(comments.map((comment) => comment.maintainerReplies)).toEqual([["from a maintainer"]])
      expect(
        logsWithMessage(
          logger,
          "failed to look up a comment author's permission — treating them as unable to write",
        ),
      ).toEqual([
        {
          level: "warn",
          message:
            "failed to look up a comment author's permission — treating them as unable to write",
          data: { login: "unknown", error: "[Error]: HTTP 500" },
        },
      ])
    })

    it("ignores the replies of an author whose permission comes back unreadable", async () => {
      const stub = makeOctokitStub({
        graphqlResponses: [
          threadsPage([
            thread([
              botFinding(),
              replyFrom("unknown", "from someone unknown"),
              replyFrom("maintainer", "from a maintainer"),
            ]),
          ]),
        ],
        permissionResponses: { unknown: { data: {} }, maintainer: permission("write") },
      })
      const { client } = makeClient(stub)

      const comments = await client.fetchBotReviewComments({ prNumber: 7 })

      expect(comments.map((comment) => comment.maintainerReplies)).toEqual([["from a maintainer"]])
    })

    it("keeps the owner's replies when the token is the owner's own", async () => {
      // With a personal token the bot posts as its owner, so the finding and
      // the reply share one author
      const owner = { viewerDidAuthor: true, author: { __typename: "User", login: "owner" } }
      const stub = makeOctokitStub({
        graphqlResponses: [
          threadsPage([
            thread([
              threadComment({ ...owner, body: "a finding" }),
              threadComment({ ...owner, body: "Not changing this." }),
            ]),
          ]),
        ],
        permissionResponses: { owner: permission("admin") },
      })
      const { client } = makeClient(stub)

      const comments = await client.fetchBotReviewComments({ prNumber: 7 })

      expect(comments.map(({ body, maintainerReplies }) => ({ body, maintainerReplies }))).toEqual([
        { body: "a finding", maintainerReplies: ["Not changing this."] },
      ])
    })
  })

  it("asks GitHub for every field it reads from a thread", async () => {
    // The stub answers whatever the query says, so only this test notices a
    // field that the response schema needs and the query no longer names
    const expectedQuery = [
      "query ($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String) {",
      "repository(owner: $owner, name: $repo) {",
      "pullRequest(number: $prNumber) {",
      "reviewThreads(first: 100, after: $cursor) {",
      "pageInfo { hasNextPage endCursor }",
      "nodes { isResolved",
      "openingComment: comments(first: 1) { nodes { ...threadComment } }",
      "latestComments: comments(last: 100) { nodes { ...threadComment } }",
      "} } } } }",
      "fragment threadComment on PullRequestReviewComment {",
      "id viewerDidAuthor state author { __typename login } body createdAt",
      "path line startLine originalLine originalStartLine }",
    ].join(" ")
    const stub = makeOctokitStub({ graphqlResponses: [threadsPage([])] })
    const { client } = makeClient(stub)

    await client.fetchBotReviewComments({ prNumber: 7 })

    expect(stub.graphqlCalls.map(({ query }) => query.replace(/\s+/g, " ").trim())).toEqual([
      expectedQuery,
    ])
  })

  it("requests the next page from the previous page's cursor", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [
        // A page without a single bot thread must not end the paging
        threadsPage([thread([replyFrom("someone", "a question")])], "cursor-1"),
        threadsPage([thread([botFinding({ body: "last" })])]),
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments.map((comment) => comment.body)).toEqual(["last"])
    expect(stub.graphqlCalls.map((call) => call.parameters)).toEqual([
      { owner: "aliasunder", repo: "fixture", prNumber: 7, cursor: null },
      { owner: "aliasunder", repo: "fixture", prNumber: 7, cursor: "cursor-1" },
    ])
  })

  it("stops at the page cap and logs a warning", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: Array.from({ length: 11 }, (_, index) => {
        return threadsPage([thread([botFinding()])], `cursor-${index + 1}`)
      }),
    })
    const { client, logger } = makeClient(stub)

    const comments = await client.fetchBotReviewComments({ prNumber: 7 })

    expect(comments).toHaveLength(10)
    expect(stub.graphqlCalls).toHaveLength(10)
    expect(logsWithMessage(logger, "review threads page cap reached")).toEqual([
      {
        level: "warn",
        message: "review threads page cap reached",
        data: { prNumber: 7, botThreadCount: 10 },
      },
    ])
  })

  it("logs no cap warning when the tenth page is the last one", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: Array.from({ length: 10 }, (_, index) => {
        return threadsPage([thread([botFinding()])], index < 9 ? `cursor-${index + 1}` : null)
      }),
    })
    const { client, logger } = makeClient(stub)

    await client.fetchBotReviewComments({ prNumber: 7 })

    expect(stub.graphqlCalls).toHaveLength(10)
    expect(logsWithMessage(logger, "review threads page cap reached")).toEqual([])
  })

  it("throws on a malformed response", async () => {
    const stub = makeOctokitStub({ graphqlResponses: [{ data: { repository: null } }] })
    const { client } = makeClient(stub)

    await expect(client.fetchBotReviewComments({ prNumber: 7 })).rejects.toThrow(
      new Error("unexpected review threads response shape"),
    )
  })
})

describe("fetchBotIssueComments", () => {
  const viewerResponse = {
    data: { viewer: { login: "umm-actually", __typename: "Bot" } },
  }
  const botComment = (id: number, body: string) => ({
    id,
    body,
    html_url: `https://example.com/${id}`,
    created_at: "2026-01-02T10:00:00Z",
    user: { login: "umm-actually[bot]" },
  })

  it("returns only the bot's comments, tolerating deleted users", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            botComment(1, "<!-- umm-actually-status -->\n\nstatus"),
            {
              id: 2,
              body: "human comment",
              html_url: "https://example.com/2",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "aliasunder" },
            },
            {
              id: 3,
              body: "ghost comment",
              html_url: "https://example.com/3",
              created_at: "2026-01-02T10:00:00Z",
              user: null,
            },
            botComment(4, "beyond-diff finding"),
          ],
        },
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([
      { body: "<!-- umm-actually-status -->\n\nstatus", createdAt: "2026-01-02T10:00:00Z" },
      { body: "beyond-diff finding", createdAt: "2026-01-02T10:00:00Z" },
    ])
    expect(stub.listCommentsCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 1,
      },
    ])
  })

  it("drops a spoofed anchor from another author", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 5,
              body: "spoof\n\n<!-- umm-actually:src/a.ts:correctness:42 -->",
              html_url: "https://example.com/5",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "some-human" },
            },
            botComment(6, "real finding"),
          ],
        },
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([{ body: "real finding", createdAt: "2026-01-02T10:00:00Z" }])
  })

  it("does not double-suffix a viewer login that already carries [bot]", async () => {
    // Regression guard: unconditional suffixing built `umm-actually[bot][bot]`
    // and silently matched no comments.
    const stub = makeOctokitStub({
      graphqlResponses: [{ data: { viewer: { login: "umm-actually[bot]", __typename: "Bot" } } }],
      listCommentsResponses: [{ data: [botComment(9, "finding")] }],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([{ body: "finding", createdAt: "2026-01-02T10:00:00Z" }])
  })

  it("matches a plain user login when the token is a PAT", async () => {
    // A personal access token resolves viewer to a User — comments are
    // authored by the bare login, so no [bot] suffix may be appended.
    const stub = makeOctokitStub({
      graphqlResponses: [{ data: { viewer: { login: "aliasunder", __typename: "User" } } }],
      listCommentsResponses: [
        {
          data: [
            {
              id: 6,
              body: "finding",
              html_url: "https://example.com/6",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "aliasunder" },
            },
          ],
        },
      ],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([{ body: "finding", createdAt: "2026-01-02T10:00:00Z" }])
  })

  it("paginates on the full raw page even when the author filter empties it", async () => {
    const humanPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: `human-${index}`,
      html_url: `https://example.com/${index + 1}`,
      created_at: "2026-01-02T10:00:00Z",
      user: { login: "some-human" },
    }))
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [{ data: humanPage }, { data: [botComment(200, "bot finding")] }],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([{ body: "bot finding", createdAt: "2026-01-02T10:00:00Z" }])
    // Exact page sequence: the stub serves responses by call count, so a
    // length check alone would pass even if page 1 were requested twice.
    expect(stub.listCommentsCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 1,
      },
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 2,
      },
    ])
  })

  it("stops at the page cap and logs a warning", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: `human-${index}`,
      html_url: `https://example.com/${index + 1}`,
      created_at: "2026-01-02T10:00:00Z",
      user: { login: "some-human" },
    }))
    const responses = Array.from({ length: 10 }, () => ({ data: fullPage }))
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: responses,
    })
    const { client, logger } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })

    expect(comments).toEqual([])
    // Pages 1 through 10 exactly — not the same page requested ten times.
    expect(stub.listCommentsCalls).toEqual(
      Array.from({ length: 10 }, (_, index) => ({
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: index + 1,
      })),
    )
    expect(logsWithMessage(logger, "issue comments page cap reached")).toEqual([
      {
        level: "warn",
        message: "issue comments page cap reached",
        data: { prNumber: 7 },
      },
    ])
  })

  it("throws on a malformed response", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [{ data: "not an array" }],
    })
    const { client } = makeClient(stub)

    await expect(client.fetchBotIssueComments({ prNumber: 7 })).rejects.toThrow(
      new Error("unexpected issue comments response shape"),
    )
  })

  it("propagates errors from the viewer query", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [{ error: new Error("token expired") }],
    })
    const { client } = makeClient(stub)

    await expect(client.fetchBotIssueComments({ prNumber: 7 })).rejects.toThrow(
      new Error("token expired"),
    )
  })
})

describe("bot login memoization", () => {
  it("resolves the viewer query only once across fetchBotIssueComments and upsertSummaryComment", async () => {
    const commentUrl = "https://github.com/aliasunder/fixture/pull/7#issuecomment-1"
    const stub = makeOctokitStub({
      graphqlResponses: [{ data: { viewer: { login: "umm-actually", __typename: "Bot" } } }],
      listCommentsResponses: [{ data: [] }, { data: [] }],
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const comments = await client.fetchBotIssueComments({ prNumber: 7 })
    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body: "<!-- umm-actually-status -->\n\nstatus",
      anchor: "<!-- umm-actually-status -->",
    })

    expect(comments).toEqual([])
    expect(result).toEqual({ url: commentUrl, created: true })
    // Exactly one GraphQL call: the memoized viewer query. A second call
    // would mean the viewer query ran twice.
    expect(stub.graphqlCalls).toEqual([{ query: "query { viewer { login __typename } }" }])
    // Both methods must have actually listed comments — a short-circuited
    // empty result would leave this at one call (or none).
    expect(stub.listCommentsCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 1,
      },
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 1,
      },
    ])
  })
})

describe("upsertSummaryComment", () => {
  const commentUrl = "https://github.com/aliasunder/fixture/pull/7#issuecomment-1"
  const anchor = "<!-- umm-actually-status -->"
  const viewerResponse = {
    data: { viewer: { login: "umm-actually", __typename: "Bot" } },
  }
  const body = `${anchor}\n\n**umm-actually** re-reviewed`

  it("creates a new comment when no matching anchor exists", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 99,
              body: "human comment",
              html_url: "https://example.com",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "aliasunder" },
            },
          ],
        },
      ],
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: true })
    expect(stub.createCommentCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        body,
      },
    ])
    expect(stub.updateCommentCalls).toHaveLength(0)
  })

  it("does not update a finding comment quoting the anchor mid-body", async () => {
    // Finding bodies carry model-generated text; one quoting the status
    // marker must not become the upsert target and get overwritten.
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 55,
              body: `finding text quoting ${anchor} mid-body`,
              html_url: "https://example.com/55",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "umm-actually[bot]" },
            },
          ],
        },
      ],
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: true })
    expect(stub.updateCommentCalls).toHaveLength(0)
    expect(stub.createCommentCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        body,
      },
    ])
  })

  it("updates an existing comment when the anchor is found", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 42,
              body: `${anchor}\n\nold summary`,
              html_url: commentUrl,
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "umm-actually[bot]" },
            },
          ],
        },
      ],
      updateCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: false })
    expect(stub.updateCommentCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        comment_id: 42,
        body,
      },
    ])
    expect(stub.createCommentCalls).toHaveLength(0)
  })

  it("finds the anchor comment on a later page", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: `comment ${index}`,
      html_url: `https://example.com/${index}`,
      created_at: "2026-01-02T10:00:00Z",
      user: { login: "aliasunder" },
    }))
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        { data: fullPage },
        {
          data: [
            {
              id: 200,
              body: `${anchor}\n\nold summary`,
              html_url: commentUrl,
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "umm-actually[bot]" },
            },
          ],
        },
      ],
      updateCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: false })
    expect(stub.listCommentsCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 1,
      },
      {
        owner: "aliasunder",
        repo: "fixture",
        issue_number: 7,
        per_page: 100,
        page: 2,
      },
    ])
    expect(stub.updateCommentCalls).toEqual([
      { owner: "aliasunder", repo: "fixture", comment_id: 200, body },
    ])
  })

  it("throws on a malformed issue comments response", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [{ data: "not an array" }],
    })
    const { client } = makeClient(stub)

    await expect(client.upsertSummaryComment({ prNumber: 7, body, anchor })).rejects.toThrow(
      new Error("unexpected issue comments response shape"),
    )
  })

  it("throws when the create response has no html_url", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [{ data: [] }],
      createCommentResponses: [{ data: { id: 1 } }],
    })
    const { client } = makeClient(stub)

    await expect(client.upsertSummaryComment({ prNumber: 7, body, anchor })).rejects.toThrow(
      new Error("unexpected issue comment response shape"),
    )
  })

  it("throws when the update response has no html_url", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 42,
              body: `${anchor}\n\nold summary`,
              html_url: commentUrl,
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "umm-actually[bot]" },
            },
          ],
        },
      ],
      updateCommentResponses: [{ data: { id: 42 } }],
    })
    const { client } = makeClient(stub)

    await expect(client.upsertSummaryComment({ prNumber: 7, body, anchor })).rejects.toThrow(
      new Error("unexpected issue comment response shape"),
    )
  })

  it("creates a new comment instead of updating a spoofed anchor from another author", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [
        {
          data: [
            {
              id: 66,
              body: `${anchor}\n\nspoofed receipt`,
              html_url: "https://example.com/66",
              created_at: "2026-01-02T10:00:00Z",
              user: { login: "some-human" },
            },
          ],
        },
      ],
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: true })
    expect(stub.updateCommentCalls).toHaveLength(0)
  })

  it("creates when the issue comments list is empty", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [viewerResponse],
      listCommentsResponses: [{ data: [] }],
      createCommentResponses: [{ data: { html_url: commentUrl } }],
    })
    const { client } = makeClient(stub)

    const result = await client.upsertSummaryComment({
      prNumber: 7,
      body,
      anchor,
    })

    expect(result).toEqual({ url: commentUrl, created: true })
  })
})

describe("createCheckRun", () => {
  it("creates an in-progress check run and returns its id", async () => {
    const stub = makeOctokitStub({
      checksCreateResponses: [{ data: { id: 987 } }],
    })
    const { client } = makeClient(stub)

    const result = await client.createCheckRun({
      headSha: "abc123def456",
      name: "umm-actually",
    })

    expect(result).toEqual({ checkRunId: 987 })
    expect(stub.checksCreateCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        name: "umm-actually",
        head_sha: "abc123def456",
        status: "in_progress",
      },
    ])
  })

  it("throws on an unexpected response shape", async () => {
    const stub = makeOctokitStub({
      checksCreateResponses: [{ data: { html_url: "no id here" } }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.createCheckRun({ headSha: "abc123def456", name: "umm-actually" }),
    ).rejects.toThrow(new Error("unexpected check run response shape"))
  })

  it("propagates a permission rejection to the caller", async () => {
    const stub = makeOctokitStub({
      checksCreateResponses: [{ error: makeStatusError(403) }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.createCheckRun({ headSha: "abc123def456", name: "umm-actually" }),
    ).rejects.toThrow(makeStatusError(403))
  })
})

describe("updateCheckRun", () => {
  it("completes the check run with the given conclusion and output", async () => {
    const stub = makeOctokitStub({ checksUpdateResponses: [{ data: {} }] })
    const { client } = makeClient(stub)

    await client.updateCheckRun({
      checkRunId: 987,
      conclusion: "neutral",
      output: { title: "2 finding(s)", summary: "Reviewed with `test/model`" },
    })

    expect(stub.checksUpdateCalls).toEqual([
      {
        owner: "aliasunder",
        repo: "fixture",
        check_run_id: 987,
        status: "completed",
        conclusion: "neutral",
        output: {
          title: "2 finding(s)",
          summary: "Reviewed with `test/model`",
        },
      },
    ])
  })

  it("propagates an update rejection to the caller", async () => {
    const stub = makeOctokitStub({
      checksUpdateResponses: [{ error: makeStatusError(403) }],
    })
    const { client } = makeClient(stub)

    await expect(
      client.updateCheckRun({
        checkRunId: 987,
        conclusion: "success",
        output: { title: "No findings above threshold", summary: "clean" },
      }),
    ).rejects.toThrow(makeStatusError(403))
  })
})

describe("fetchUserComments", () => {
  type CommentNode = {
    author: { __typename: string; login: string } | null
    body: string
    url: string
  }

  const makeCommentNode = (overrides: Partial<CommentNode> = {}): CommentNode => ({
    author: { __typename: "User", login: "maintainer" },
    body: "@umm review",
    url: "https://github.com/aliasunder/fixture/pull/7#issuecomment-1",
    ...overrides,
  })

  /** What the client returns for a comment from makeCommentNode. */
  const makeUserComment = (body: string): UserComment => ({
    authorLogin: "maintainer",
    body,
    url: "https://github.com/aliasunder/fixture/pull/7#issuecomment-1",
  })

  /** One page as GitHub answers it: the page's comments oldest first, with the
   *  cursor of the page before it. */
  const commentsPage = (nodes: CommentNode[], startCursor: string | null = null) => ({
    data: {
      repository: {
        pullRequest: {
          comments: { pageInfo: { hasPreviousPage: startCursor !== null, startCursor }, nodes },
        },
      },
    },
  })

  it("asks GitHub for the newest comments and every field it reads from one", async () => {
    // The stub answers whatever the query says, so only this test notices a query
    // that reads from the oldest comment on or no longer names a field
    const expectedQuery = [
      "query ($owner: String!, $repo: String!, $prNumber: Int!, $cursor: String) {",
      "repository(owner: $owner, name: $repo) {",
      "pullRequest(number: $prNumber) {",
      "comments(last: 100, before: $cursor) {",
      "pageInfo { hasPreviousPage startCursor }",
      "nodes { author { __typename login } body url }",
      "} } } }",
    ].join(" ")
    const stub = makeOctokitStub({ graphqlResponses: [commentsPage([])] })
    const { client } = makeClient(stub)

    await client.fetchUserComments({ prNumber: 7 })

    expect(stub.graphqlCalls.map(({ query }) => query.replace(/\s+/g, " ").trim())).toEqual([
      expectedQuery,
    ])
  })

  it("returns people's comments newest first across pages, following each page's cursor to the older one", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [
        commentsPage(
          [makeCommentNode({ body: "third" }), makeCommentNode({ body: "fourth" })],
          "cursor-of-third",
        ),
        commentsPage([makeCommentNode({ body: "first" }), makeCommentNode({ body: "second" })]),
      ],
    })
    const { client } = makeClient(stub)

    const listing = await client.fetchUserComments({ prNumber: 7 })

    expect(listing).toEqual({
      comments: ["fourth", "third", "second", "first"].map(makeUserComment),
      isComplete: true,
    })
    expect(stub.graphqlCalls.map((call) => call.parameters)).toEqual([
      { owner: "aliasunder", repo: "fixture", prNumber: 7, cursor: null },
      { owner: "aliasunder", repo: "fixture", prNumber: 7, cursor: "cursor-of-third" },
    ])
  })

  it("leaves out comments by Apps and by deleted accounts", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: [
        commentsPage([
          makeCommentNode({
            author: { __typename: "Bot", login: "dependabot" },
            body: "from an App",
          }),
          makeCommentNode({ author: null, body: "from a deleted account" }),
          makeCommentNode({ body: "from a person" }),
        ]),
      ],
    })
    const { client } = makeClient(stub)

    const listing = await client.fetchUserComments({ prNumber: 7 })

    expect(listing).toEqual({ comments: [makeUserComment("from a person")], isComplete: true })
  })

  it("stops after 25 pages, says that the listing is incomplete and warns", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: Array.from({ length: 25 }, (_, index) => {
        return commentsPage([makeCommentNode({ body: `page ${index + 1}` })], `cursor-${index + 1}`)
      }),
    })
    const { client, logger } = makeClient(stub)

    const listing = await client.fetchUserComments({ prNumber: 7 })

    expect(listing).toEqual({
      comments: Array.from({ length: 25 }, (_, index) => makeUserComment(`page ${index + 1}`)),
      isComplete: false,
    })
    expect(logsWithMessage(logger, "pull request comments page cap reached")).toEqual([
      {
        level: "warn",
        message: "pull request comments page cap reached",
        data: { prNumber: 7, userCommentCount: 25 },
      },
    ])
  })

  it("returns a complete listing without a warning when the last page it may read is the oldest one", async () => {
    const stub = makeOctokitStub({
      graphqlResponses: Array.from({ length: 25 }, (_, index) => {
        return commentsPage(
          [makeCommentNode({ body: `page ${index + 1}` })],
          index < 24 ? `cursor-${index + 1}` : null,
        )
      }),
    })
    const { client, logger } = makeClient(stub)

    const listing = await client.fetchUserComments({ prNumber: 7 })

    expect(listing).toEqual({
      comments: Array.from({ length: 25 }, (_, index) => makeUserComment(`page ${index + 1}`)),
      isComplete: true,
    })
    expect(logsWithMessage(logger, "pull request comments page cap reached")).toEqual([])
  })

  it("throws on an answer it cannot read", async () => {
    const stub = makeOctokitStub({ graphqlResponses: [{ data: { repository: null } }] })
    const { client } = makeClient(stub)

    await expect(client.fetchUserComments({ prNumber: 7 })).rejects.toThrow(
      new Error("unexpected pull request comments response shape"),
    )
  })
})

describe("canWriteToRepository", () => {
  it.each([
    { permission: "admin", canWrite: true },
    { permission: "write", canWrite: true },
    { permission: "read", canWrite: false },
    { permission: "none", canWrite: false },
  ])("answers $canWrite for the $permission permission", async ({ permission, canWrite }) => {
    const stub = makeOctokitStub({ permissionResponses: { someone: { data: { permission } } } })
    const { client } = makeClient(stub)

    expect(await client.canWriteToRepository("someone")).toBe(canWrite)
    expect(stub.permissionCalls).toEqual([
      { owner: "aliasunder", repo: "fixture", username: "someone" },
    ])
  })

  it("answers false when the lookup fails", async () => {
    const stub = makeOctokitStub({
      permissionResponses: { someone: { error: makeStatusError(500) } },
    })
    const { client } = makeClient(stub)

    expect(await client.canWriteToRepository("someone")).toBe(false)
  })
})
