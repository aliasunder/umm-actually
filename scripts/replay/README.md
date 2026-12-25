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
  the "before" side. Run folders passed with `--results` count
  ahead of the list, in the order given.
- **To repeat a configuration,** list it twice under the same name.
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

## Reading the comparison

The `--out` folder holds `comparison.md` and one folder per run, named
`<configuration>-run-<number>`, which is what `--results` takes. `comparison.md`
has a table of the runs, a verdict under "Changes" when claims were passed, and
what each run found by phase, severity and case. Each run folder has one JSON
file per case with each finding's full text.

- **Judge the unjudged findings first,** on both sides, against the code at the
  reviewed commit, because the verdict counts judged claims only. Record each one
  in the claims file, then compare the run folders again with `--results`.
  - When a finding repeats a known claim in new words, add its title and
    description to that claim's `otherWordings`.
  - When a finding is new, add it as a claim, `foundIn` the configurations that
    reported it (`before`, not `before-run-1`).
- **Read the matches too** before a decision rests on them. The command decides
  that a finding repeats a claim from the words they share, which can mislead. A
  match marked "ambiguous" had a second candidate claim with another label.
- **"change"** means two identical configurations would differ this much in fewer
  than 1 comparison in 20. At least six reviews must have moved: the two sides
  reproduced a different number of their claims. A review that moved in two pairs
  of runs counts twice.
- **"no change shown"** can still hide a change. Two identical runs share only
  about half of their valid findings, so one pair of runs shows only a large
  effect. To see a smaller one, add more runs of each configuration.
