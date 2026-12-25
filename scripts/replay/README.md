# Replaying past reviews

To see what a prompt or model change does to reviews before it ships, replay past
pull requests through the engine. A replay posts nothing. It calls real models,
so it costs what the same number of reviews costs.

## The files

| File                                | Holds                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cases (`--cases`)                   | `inputs` every configuration starts from, and `cases`: a public repository's URL, a reviewed commit, its merge base, and the pull request's title and description as they read at the time            |
| Configurations (`--configurations`) | An array of `{ "name", "inputs" }`. Inputs use the names in `src/config.ts` (`contextBudgetTokens`). `model` and `phases` are required. Claims refer to the name, so give each prompt version its own |
| Claims (`--claims`)                 | `claims`: findings already judged `valid`, `rebutted` or `other`, each with its case, text and locations                                                                                              |

[`replay-files.ts`](./replay-files.ts) defines every field. Keep the files outside the
repository, because they quote pull requests.

## Running a replay

```bash
npm run build
OPENROUTER_API_KEY=... node dist/scripts/replay/replay.js \
  --cases cases.json --claims claims.json \
  --configurations configurations.json --max-cost-usd 10 \
  --out replay-results
```

- **To compare two models or settings,** list two configurations. The first is
  the "before" side. Results passed with `--results` come before new runs.
- **To repeat a configuration,** list it twice under the same name.
- **To compare a prompt change,** replay the same inputs on `main` and on the
  branch, under different names. Then pass both results with `--results`,
  which calls no model:

  ```bash
  node dist/scripts/replay/replay.js --claims claims.json --out comparison \
    --results before-results/before-run-1 --results after-results/after-run-1
  ```

- **To run it with the repository's key,** start the Replay workflow on the
  branch and download its `replay-results` artifact. The workflow reads the cases
  from the `REPLAY_CASES` secret, which holds the output of
  `xz --stdout cases.json | base64`.

`--max-cost-usd` stops new cases from starting. Cases already running still
finish, and a call that timed out reports no cost.

## Reading the comparison

`comparison.md` lists what each run found, by phase, severity and case.

- **Judge the unjudged findings first,** on both sides, against the code at the
  reviewed commit. Until then the comparison leaves out claims that either
  configuration contributed.
  - A finding that repeats a known claim in new words: add its title and
    description to that claim's `otherWordings`. The command matches by shared
    words and misses about one repeat in four.
  - A new finding: add it as a claim, with the names of the configurations it was
    `foundIn` (`before`, not the folder `before-run-1`).

  Then run the comparison again with `--results`.

- **Read the matches too** before a decision rests on them. Shared words can
  mislead, and a match marked "ambiguous" had a second candidate with another
  label.
- **"Change" means a chance under 5%** of a difference at least that large
  between two identical configurations. "No change shown" can still hide one: a
  change needs at least six reviews that moved, counted once per pair of runs. Add
  more runs of each configuration to look closer. Two identical runs share only
  about half of their valid findings, so one pair shows large effects only.
