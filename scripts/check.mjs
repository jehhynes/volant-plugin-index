// The pull request check (check.yml, and recheck.yml for a maintainer's /recheck): reads the PR's base and head plugins.json through the API
// as data, never checking out or running the PR's code, checks what it adds, changes and removes, and replaces its one comment. It never
// merges: the maintainer merges or declines at his discretion.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffEntries, parseEntries, problemsOf } from '../lib/entries.mjs';
import { github } from '../lib/github.mjs';
import { checkRelease } from '../lib/release.mjs';
import { isPolicy, verifyScan } from '../lib/verify.mjs';

/** Marks the bot's comment, which each run replaces. */
export const MARKER = '<!-- volant-plugin-index-check -->';
/** The live scan version policy. */
const POLICY = { repo: 'jehhynes/volant-code', path: 'tools/plugin-scan/scan-versions.json' };
const DAY_MS = 24 * 60 * 60_000;

const pass = (text) => ({ kind: 'pass', text });
const fail = (text) => ({ kind: 'fail', text });
const decide = (text) => ({ kind: 'decide', text });
const note = (text) => ({ kind: 'note', text });
const LABELS = { pass: 'Pass', fail: 'Fails', decide: 'Maintainer decides', note: 'Note' };

/** Whether `login` owns `repo`: a personal account's repository, whose only admin is its owner. */
const owns = (repo, login) => repo.owner?.type === 'User' && String(repo.owner.login).toLowerCase() === login.toLowerCase();

/** The repository with GitHub's numeric ID `id`, or null where GitHub knows none the token can read. */
async function repositoryOf(hub, id) {
  try {
    return await hub.api(`repositories/${id}`);
  } catch (error) {
    if (error.notFound) return null;
    throw error;
  }
}

/**
 * The authority line for `login` over `repos`: each owned, else an organisation's left to the maintainer, else failed; a transfer's, which
 * is never failed, is left to the maintainer and says so.
 */
function authority(repos, login, transfer = false) {
  const names = repos.map((repo) => repo.full_name).join(' and ');

  if (repos.every((repo) => owns(repo, login))) return pass(`Authority: @${login} owns ${names}.`);

  const other = repos.find((repo) => !owns(repo, login));
  const org = other.owner?.type === 'Organization';
  const why = org ? `${other.full_name} belongs to an organisation, whose admins GitHub does not show to the bot.` : `@${login} does not own ${other.full_name}.`;

  if (transfer) return decide(`Transfer from ${repos[0].full_name} to ${repos.at(-1).full_name}: ${why} Maintainer decides.`);
  return org ? decide(`Authority: ${why}`) : fail(`Authority: ${why}`);
}

/** The lines for an entry the PR adds or changes: its repository ID, the author's authority, the latest release and its scan. */
async function addedOrChanged(hub, entry, before, login, policy, scratch) {
  const repo = await repositoryOf(hub, entry.repoId);

  if (repo === null) return { lines: [fail(`repoId ${entry.repoId} names no public repository.`)] };

  const lines = [
    String(repo.html_url).toLowerCase() === entry.repository.toLowerCase() ? pass(`repoId ${entry.repoId} is ${repo.html_url}.`) : fail(`repoId ${entry.repoId} is ${repo.html_url}, not ${entry.repository}.`),
  ];

  if (before === undefined) {
    lines.push(authority([repo], login));
  } else if (before.repoId !== entry.repoId || before.repository !== entry.repository) {
    const was = await repositoryOf(hub, before.repoId);

    lines.push(was === null ? decide(`Transfer: the entry's repository ${before.repository} is gone; maintainer decides.`) : authority([was, repo], login, true));
  } else {
    lines.push(authority([repo], login));
  }

  let release;

  try {
    release = await checkRelease(hub, repo.full_name, entry.id, scratch);
  } catch (error) {
    lines.push(fail(`Release: ${error.message} ${repo.html_url}/releases`));
    return { lines };
  }

  lines.push(pass(`Release ${release.tag} at ${release.commit.slice(0, 12)}: checksums, archive rules and manifest ID.`));

  if ('error' in policy) {
    lines.push(fail(`Scan: ${policy.error}`));
  } else {
    const verified = await verifyScan(hub.gh, { ...release, repo: repo.full_name }, policy.value);

    if ('error' in verified) {
      lines.push(fail(`Scan: ${verified.error}${verified.diagnostic === undefined ? '' : ` gh said: ${verified.diagnostic}`}`));
    } else {
      const { version, route, model, findings, unexplained, notRead, runUrl } = verified.scan;

      // A finding or an unexplained hit fails the check: the maintainer reads it before choosing to list.
      lines.push((findings > 0 || unexplained > 0 ? fail : pass)(`Scan ${version} via ${route}, model ${model}: ${count(findings, 'finding')}, ${count(unexplained, 'unexplained hit')}, ${notRead.length === 0 ? 'every file read' : `not read: ${notRead.join(', ')}`}. [Run](${runUrl})`));
    }
  }

  return { lines, release };
}

/** The abuse signals: the PR author's account age, and closed PRs here by that account or naming the PR's IDs or repositories. */
async function signals(hub, index, login, names, now) {
  const user = await hub.api(`users/${login}`);
  const days = Math.floor((now - Date.parse(user.created_at)) / DAY_MS);
  const closed = async (terms) => (await hub.api(`search/issues?q=${encodeURIComponent(`repo:${index} is:pr is:closed ${terms}`)}`)).total_count;
  const lines = [note(`@${login}'s account is ${days} days old.`), note(`Closed PRs here by @${login}: ${await closed(`author:${login}`)}.`)];

  for (const name of names) lines.push(note(`Closed PRs here naming ${name}: ${await closed(`"${name}"`)}.`));
  return lines;
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const render = (lines) => lines.map((line) => `- **${LABELS[line.kind]}:** ${line.text}`).join('\n');

/** The PR's state now: whether it is open, its head, and main's head. */
async function state(hub, index, number) {
  const pr = await hub.api(`repos/${index}/pulls/${number}`);

  return { pr, open: pr.state === 'open', head: pr.head.sha, base: (await hub.api(`repos/${index}/git/ref/heads/main`)).object.sha };
}

/**
 * The check of pull request `number` of `index`: its comment's text with the head and main's head it checked, or null where `head` is given
 * and is no longer the PR's head (a newer run checks that) or the PR is closed. `hub` is lib/github.mjs's calls; `now` the time in ms.
 */
export async function review({ hub, index, number, head, now, scratch = tmpdir() }) {
  const { pr, open, head: headSha, base: baseSha } = await state(hub, index, number);

  if (!open || (head !== undefined && headSha !== head)) return null;

  const login = pr.user.login;
  const top = (release) => [`${MARKER}`, `\`base ${baseSha.slice(0, 12)} · head ${headSha.slice(0, 12)}${release === undefined ? '' : ` · ${release.tag} · zip ${release.sha256}`} · checked ${new Date(now).toISOString()}\``, ''];
  const foot = ['', 'Merging is the maintainer\'s editorial choice; these checks are mechanical. Before merging, comment `/recheck` if main, the head or a latest release changed since the check time.'];
  const done = (lines, release) => ({ body: [...top(release), lines, ...foot].join('\n'), head: headSha, base: baseSha });
  const files = await hub.list(`repos/${index}/pulls/${number}/files?per_page=100`);
  const others = files.filter((file) => file.filename !== 'plugins.json' || file.status !== 'modified').map((file) => `${file.filename} (${file.status})`);

  if (pr.base.ref !== 'main') return done(render([fail(`The PR targets ${pr.base.ref}; open it against main.`)]));
  if (others.length > 0 || files.length === 0) return done(render([fail(`The PR changes only plugins.json, which it modifies; it changes ${others.join(', ') || 'nothing'}.`)]));

  const compare = await hub.api(`repos/${index}/compare/${baseSha}...${headSha}`);

  if (compare.behind_by > 0) return done(render([fail(`The PR is ${compare.behind_by} commits behind main. Update the branch from main, and the check runs again.`)]));

  const read = async (ref) => parseEntries(await hub.file(index, 'plugins.json', ref));
  const before = await read(baseSha);
  const after = await read(headSha);

  if ('problems' in before) throw new Error(`main's plugins.json does not read: ${before.problems.join(' ')}`);
  if ('problems' in after) return done(render(after.problems.map(fail)));

  const schema = problemsOf(after.entries);

  if (schema.length > 0) return done(render(schema.map(fail)));

  const { added, changed, removed } = diffEntries(before.entries, after.entries);

  if (added.length + changed.length + removed.length === 0) return done(render([fail('The PR changes no entry.')]));

  const policy = await readPolicy(hub);
  const folder = mkdtempSync(join(scratch, 'check-'));
  const sections = [render([pass('plugins.json matches the schema, with no duplicate id or repoId, in order by name.')])];
  const releases = [];

  try {
    const checked = async (title, entry, was) => {
      const result = await addedOrChanged(hub, entry, was, login, policy, folder);

      if (result.release !== undefined) releases.push(result.release);
      sections.push(section(title, result));
    };

    for (const entry of added) await checked(`Adds \`${entry.id}\` (${entry.repository})`, entry, undefined);
    for (const { before: was, after: entry } of changed) await checked(`Changes \`${entry.id}\` (${entry.repository})`, entry, was);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }

  for (const entry of removed) {
    const repo = await repositoryOf(hub, entry.repoId);
    const line = repo !== null && owns(repo, login) ? pass(`Authority: @${login} owns ${repo.full_name}.`) : decide("Removal by someone other than the repository's owner: maintainer's discretion.");

    sections.push(section(`Removes \`${entry.id}\` (${entry.repository})`, { lines: [line] }));
  }

  const names = [...added, ...changed.map((one) => one.after)].flatMap((entry) => [entry.id, entry.repository.replace('https://github.com/', '')]);

  sections.push(`### Signals\n\n${render(await signals(hub, index, login, names, now))}`);
  // One release's tag and zip head the comment; several are named in their sections.
  return done(sections.join('\n\n'), releases.length === 1 ? releases[0] : undefined);
}

const section = (title, { lines, release }) => [`### ${title}`, '', ...(release === undefined ? [] : [`\`${release.tag} · zip ${release.sha256}\``, '']), render(lines)].join('\n');

/** The live scan version policy, or why it was not read. */
async function readPolicy(hub) {
  try {
    const policy = JSON.parse(await hub.file(POLICY.repo, POLICY.path));

    return isPolicy(policy) ? { value: policy } : { error: `${POLICY.repo}'s ${POLICY.path} is not a scan version policy.` };
  } catch (error) {
    return { error: `The scan version policy was not read: ${error.message}` };
  }
}

/** Whether `login` may ask for /recheck: write, maintain or admin permission on `index`. */
export async function mayRecheck(hub, index, login) {
  try {
    return ['admin', 'maintain', 'write'].includes((await hub.api(`repos/${index}/collaborators/${login}/permission`)).role_name);
  } catch (error) {
    if (error.notFound) return false;
    throw error;
  }
}

/** Replaces the bot's comment on PR `number` with `body`, or adds it. */
export async function post(hub, index, number, body) {
  const mine = (await hub.list(`repos/${index}/issues/${number}/comments?per_page=100`)).find((comment) => comment.user?.type === 'Bot' && String(comment.body).startsWith(MARKER));

  await (mine === undefined ? hub.send('POST', `repos/${index}/issues/${number}/comments`, { body }) : hub.send('PATCH', `repos/${index}/issues/comments/${mine.id}`, { body }));
}

/** Runs the check the environment names: PR_NUMBER, and HEAD_SHA for a pull_request_target run or COMMENTER for a /recheck. */
export async function main(env = process.env, hub = github()) {
  const index = env.INDEX_REPO;
  const number = Number(env.PR_NUMBER);

  if (!/^[\w.-]+\/[\w.-]+$/.test(index ?? '') || !Number.isSafeInteger(number)) throw new Error('INDEX_REPO and PR_NUMBER name no pull request.');

  if (env.COMMENTER !== undefined && !(await mayRecheck(hub, index, env.COMMENTER))) {
    console.log(`@${env.COMMENTER} has no write permission here; /recheck is the maintainer's.`);
    return;
  }

  const checked = await review({ hub, index, number, head: env.HEAD_SHA || undefined, now: Date.now(), scratch: env.RUNNER_TEMP || tmpdir() });
  // The PR or main may have moved while the release downloaded; a check of what no longer is goes unposted.
  const now = checked === null ? null : await state(hub, index, number);

  if (checked === null || !now.open || now.head !== checked.head || now.base !== checked.base) {
    console.log('The PR is closed, or its head or main moved on; a newer run, or /recheck, checks it.');
    return;
  }

  await post(hub, index, number, checked.body);
  console.log(checked.body);
  return checked.body.includes(`**${LABELS.fail}:**`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((failed) => {
    // A failing check fails the job too, so the PR's checks do not show green.
    if (failed) process.exitCode = 1;
  }, (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
