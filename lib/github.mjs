// GitHub through the `gh` CLI, which the workflows run with the job's token. Every call goes through one `gh(args, input)` function, so the
// tests replace it with recorded answers.
import { execFile } from 'node:child_process';

/** Runs `gh` with `args`, writing `input` to its stdin: its exit code and output. */
export function runGh(args, input) {
  return new Promise((resolve) => {
    const child = execFile('gh', args, { maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr: stderr || (error?.message ?? '') });
    });

    if (input !== undefined) child.stdin.end(input);
  });
}

/** A failed GitHub call: what gh said, and whether GitHub answered 404. */
export class GitHubError extends Error {
  constructor(path, said) {
    super(`GitHub answered ${path}: ${said.trim() || 'no output'}`);
    this.notFound = /HTTP 404/.test(said);
  }
}

/** The calls the scripts make, on top of `gh`. */
export function github(gh = runGh) {
  const call = async (args, path, input) => {
    const result = await gh(args, input);

    if (result.code !== 0) throw new GitHubError(path, result.stderr || result.stdout);
    return result.stdout;
  };

  return {
    gh,
    /** The JSON at API path `path`. */
    async api(path) {
      return JSON.parse(await call(['api', path], path));
    },
    /** Every item of the paged list at `path`. */
    async list(path) {
      // `--slurp` gathers the pages into one array of pages.
      return JSON.parse(await call(['api', '--paginate', '--slurp', path], path)).flat();
    },
    /** A repository file's raw text at `ref`. */
    async file(repo, path, ref) {
      const at = `repos/${repo}/contents/${path}${ref === undefined ? '' : `?ref=${ref}`}`;

      return call(['api', '-H', 'Accept: application/vnd.github.raw+json', at], at);
    },
    /** Sends `body` as JSON to `path` with `method`; GitHub's answer. */
    async send(method, path, body) {
      return JSON.parse(await call(['api', '-X', method, path, '--input', '-'], path, JSON.stringify(body)));
    },
  };
}
