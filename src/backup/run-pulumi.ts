import { execFileSync } from "node:child_process"

/** Runs one Pulumi command against the stage's stack. PULUMI_STACK selects the
 *  stack, so no caller passes `--stack`. */
export const runPulumi = ({
  stage,
  pulumiArguments,
  environment,
}: {
  stage: string
  pulumiArguments: readonly string[]
  environment: Readonly<Record<string, string | undefined>>
}): void => {
  execFileSync("pulumi", [...pulumiArguments], {
    env: { ...environment, PULUMI_STACK: stage },
    stdio: "inherit",
  })
}
