export interface ReleaseWorkflowJob {
  id: number;
  run_attempt: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export function latestReleaseJob(
  jobs: readonly ReleaseWorkflowJob[],
  name: string,
): ReleaseWorkflowJob | undefined {
  return jobs
    .filter((job) => job.name === name)
    .sort((first, second) => second.run_attempt - first.run_attempt || second.id - first.id)[0];
}
