/**
 * Reads `.github/workflows/ci.yml` as text for the tests that pin it.
 *
 * The workflow is not parsed as YAML: the tests assert on what is written in
 * the file, and a value written as an alias or an expression counts as
 * missing where a literal is expected.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

export function readCiWorkflow(): string {
  return readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
}

export interface WorkflowJob {
  id: string;
  /** The job's lines below its `<id>:` header, indentation kept. */
  body: string;
}

export function workflowJobs(yaml: string): WorkflowJob[] {
  const lines = yaml.split("\n");
  const jobsLine = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsLine < 0) {
    throw new Error("workflow has no jobs:");
  }
  const jobs: WorkflowJob[] = [];
  for (const line of lines.slice(jobsLine + 1)) {
    if (/^\S/.test(line)) break; // next top-level key
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) {
      jobs.push({ id: header[1], body: "" });
    } else if (jobs.length > 0) {
      jobs[jobs.length - 1].body += `${line}\n`;
    }
  }
  return jobs;
}

export function workflowJob(yaml: string, id: string): WorkflowJob {
  const job = workflowJobs(yaml).find((candidate) => candidate.id === id);
  if (!job) {
    throw new Error(`workflow has no job ${id}`);
  }
  return job;
}

export function runsUnderFullCi(job: WorkflowJob): boolean {
  return /^ {4}if:.*needs\.classify\.outputs\.full_ci == 'true'/m.test(
    job.body,
  );
}

/** The suites a job runs whole: `npm run test:<suite>` with no arguments. */
export function wholeSuites(job: WorkflowJob): string[] {
  return [...job.body.matchAll(/^ +run: npm run (test:[a-z-]+)\s*$/gm)].map(
    (match) => match[1],
  );
}
