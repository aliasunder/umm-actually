# Replaying past reviews

To see what a prompt or model change does to reviews before it ships, replay
past pull requests through the action's review pipeline. A replay posts nothing.
It calls real models, so it costs what the same number of reviews costs.

## The files

| File                                | Holds                                                                                                                                                                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cases (`--cases`)                   | `inputs` every configuration starts from, and `cases`: a public repository's URL, a reviewed commit, its merge base, and the pull request's title and description as they read at the time                                                      |
| Claims (`--claims`)                 | `claims`: findings already judged, each with its case, text, locations and a label: `valid` (it holds), `rebutted` (it is wrong) or `other` (neither, such as a deferral)                                                                       |
| Configurations (`--configurations`) | An array of `{ "name", "inputs" }`. Inputs use the names in `src/config.ts`, with numbers as strings (`"contextBudgetTokens": "200000"`). `model` and `phases` are required. Claims refer to the name, so give each prompt version its own name |

[`replay-files.ts`](./replay-files.ts) defines every field. Keep the files and
the results outside the repository, because they quote pull requests. The Replay
workflow reads the cases from the `REPLAY_CASES` secret, which holds the output
of `xz --stdout cases.json | base64`.

## Running a replay

```bash
OPENROUTER_API_KEY=... npm run replay -- \
  --cases ~/umm-replay/cases.json --claims ~/umm-replay/claims.json \
  --configurations ~/umm-replay/configurations.json --max-cost-usd 10 \
  --out ~/umm-replay/results
```

`--max-cost-usd` starts no new case once the recorded cost reaches it. The spend
can end higher, because a case that has started still runs under every
configuration and a call that timed out records no cost.

- **To compare two models or settings,** list two configurations. The first is
  the "before" side. Run folders passed with `--results` count ahead of the
  list, in the order given.
- **To repeat a configuration,** list it twice under the same name.
- **To replay some of the cases,** name them: `--case-ids case-02,case-05`, or the
  workflow's `case_ids` input.
- **To run it with the repository's key,** start the Replay workflow on the
  branch and download its `replay-results` artifact. The workflow has no claims,
  so compare its run folders on your machine.

To compare a prompt change, replay the same inputs on both versions:

1. On `main`, run the replay with a configuration named `before` and
   `--out ~/umm-replay/main`.
2. On the branch, commit the change. Then run the replay with a configuration
   named `after` and `--out ~/umm-replay/branch`.
3. Compare the two run folders, which calls no model:

   ```bash
   npm run replay -- --claims ~/umm-replay/claims.json --out ~/umm-replay/comparison \
     --results ~/umm-replay/main/before-run-1 --results ~/umm-replay/branch/after-run-1
   ```

Start steps 1 and 2 together, each in its own checkout or workflow run. The same
prompts can find more or less at another time, by as much as a real change does.

### A short replay

A few cases run several times cost less than the whole set, and can still show a
large loss.

1. Choose cases in which earlier runs found many known valid claims. The other
   cases cost as much and show little.
2. Decide how many runs each side gets before you start, at least three. With one
   run of five cases, no result can count as a change.
3. Read the report's counts before its verdict. A case that one run did not finish
   is left out of all of them, and a run without a partner on the other side is
   not compared.

A short replay can't show a small loss, or one in a kind of pull request that the
chosen cases don't cover.

## Reading the comparison

The `--out` folder holds one folder per run, named
`<configuration>-run-<number>`, with each finding's full text, and
`comparison.md`. That file has a table of the runs, a verdict under "Changes"
when claims were passed, and what each run found by phase, severity and case.

- **Judge the unjudged findings first,** on both sides, against the code at the
  reviewed commit. Record each, then compare the run folders again.
  - If it repeats a known claim, add its title and description to that claim's
    `otherWordings`.
  - If it is new, add a claim, `foundIn` the configurations that reported it
    (`before`, not `before-run-1`).
- **Read the matches too** before a decision rests on them. The command decides
  that a finding repeats a claim from the words they share, which can mislead. A
  match marked "ambiguous" had a second candidate claim with another label.
- **"change"** means two identical configurations would differ this much in
  fewer than 1 comparison in 20.
- **"no change shown"** can still hide a change. One pair of runs shows only a
  large effect. To see a smaller one, add more runs of each configuration.
