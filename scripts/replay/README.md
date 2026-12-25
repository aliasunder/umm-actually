# Replaying past reviews

To see what a prompt or model change does to reviews before it ships, replay
past pull requests through the engine. A replay posts nothing. It calls real
models, so it costs what the same number of reviews costs.

## The files

| File                                | Holds                                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cases (`--cases`)                   | `inputs` every configuration starts from, and `cases`: a public repository's URL, a reviewed commit, its merge base, and the pull request's title and description as they read at the time                                                 |
| Claims (`--claims`)                 | `claims`: findings already judged `valid`, `rebutted` or `other`, each with its case, text and locations                                                                                                                                   |
| Configurations (`--configurations`) | An array of `{ "name", "inputs" }`. Inputs use the names in `src/config.ts`, with numbers as strings (`"contextBudgetTokens": "200000"`). `model` and `phases` are required. Claims refer to the name, so give each prompt version its own |

[`replay-files.ts`](./replay-files.ts) defines every field. Keep the files and
the results outside the repository, because they quote pull requests.

## Running a replay

```bash
OPENROUTER_API_KEY=... npm run replay -- \
  --cases ~/umm-replay/cases.json --claims ~/umm-replay/claims.json \
  --configurations ~/umm-replay/configurations.json --max-cost-usd 10 \
  --out ~/umm-replay/results
```

`--max-cost-usd` stops new cases from starting. Cases already running still
finish, and a call that timed out reports no cost.

- **To compare two models or settings,** list two configurations. The first is
  the "before" side. Results passed with `--results` come before new runs.
- **To repeat a configuration,** list it twice under the same name.
- **To run it with the repository's key,** start the Replay workflow on the
  branch and download its `replay-results` artifact. The workflow has no claims,
  so compare its run folders on your machine with `--claims` and `--results`. It
  reads the cases from the `REPLAY_CASES` secret, which holds the output of
  `xz --stdout cases.json | base64`.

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
lists what each run found, by phase, severity and case. The run folder has one
JSON file per case with each finding's full text.

- **Judge the unjudged findings first,** on both sides, against the code at the
  reviewed commit. Until then the comparison leaves out claims that either
  configuration contributed.
  - A finding that repeats a known claim in new words: add its title and
    description to that claim's `otherWordings`. The command matches by shared
    words and misses about three repeats in ten.
  - A new finding: add it as a claim, with the names of the configurations it
    was `foundIn` (`before`, not the folder `before-run-1`).

  Then compare the run folders again.

- **Read the matches too** before a decision rests on them. Shared words can
  mislead, and a match marked "ambiguous" had a second candidate with another
  label.
- **"Change":** two identical configurations would differ this much less than 5%
  of the time. At least six reviews must have moved, and a review that moved in
  two pairs of runs counts twice.
- **"No change shown":** a change can still be there. Two identical runs share
  only about half of their valid findings, so one pair shows large effects only.
  To look closer, add more runs of each configuration.
