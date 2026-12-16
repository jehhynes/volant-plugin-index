// generate.yml's run: writes status.json (each entry's availability and current owner) and reports.json (each entry's open, unverified
// reports), and nothing else. Volant Code reads them for display only; listing is plugins.json's repoId alone.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEntries, problemsOf } from '../lib/entries.mjs';
import { github } from '../lib/github.mjs';

/** The label the report form puts on its issues. */
export const REPORT_LABEL = 'report:malicious';
/** A report counts only from an account at least this old. */
const MIN_AGE_MS = 30 * 24 * 60 * 60_000;

/** Entry `entry`'s availability: true, or why Volant Code shows it unavailable; and its repository's current owner. */
async function statusOf(hub, entry) {
  let repo;

  try {
    repo = await hub.api(`repositories/${entry.repoId}`);
  } catch (error) {
    if (error.notFound) return { available: 'The repository is gone or private.', owner: null };
    throw error;
  }

  const owner = repo.owner?.login ?? null;

  if (repo.disabled) return { available: 'GitHub disabled the repository.', owner };
  if (repo.archived) return { available: 'The repository is archived.', owner };

  try {
    await hub.api(`repos/${repo.full_name}/releases/latest`);
  } catch (error) {
    if (error.notFound) return { available: 'The repository has no published release.', owner };
    throw error;
  }

  return { available: true, owner };
}

/** The plugin ID an issue form report names: the text under its "Plugin ID" heading. */
export const reportedId = (body) => /^###\s*Plugin ID\s*\n+\s*([^\n]+?)\s*$/m.exec(String(body ?? ''))?.[1].replace(/^`|`$/g, '') ?? null;

/** Each entry's open reports: one per account per plugin, from accounts at least 30 days old, with a link to the issues. */
async function reportsOf(hub, index, entries, now) {
  const issues = (await hub.list(`repos/${index}/issues?state=open&labels=${encodeURIComponent(REPORT_LABEL)}&per_page=100`)).filter((issue) => issue.pull_request === undefined);
  const ages = new Map();
  const reporters = new Map(entries.map((entry) => [entry.id, new Set()]));

  for (const issue of issues) {
    const id = reportedId(issue.body);
    const login = issue.user?.login;

    if (!reporters.has(id) || typeof login !== 'string') continue;
    if (!ages.has(login)) ages.set(login, now - Date.parse((await hub.api(`users/${login}`)).created_at));
    if (ages.get(login) >= MIN_AGE_MS) reporters.get(id).add(login);
  }

  return Object.fromEntries(
    entries.map((entry) => [
      entry.id,
      { open: reporters.get(entry.id).size, url: `https://github.com/${index}/issues?q=${encodeURIComponent(`is:issue is:open label:${REPORT_LABEL} "${entry.id}"`)}` },
    ]),
  );
}

/**
 * The new status.json and reports.json for `entries`, given the files as they are (`previous`, parsed): each entry's `checkedAt` stays where
 * its status did not change, so a run that finds nothing new writes the same files.
 */
export async function generate({ hub, index, entries, previous, now }) {
  const status = {};

  for (const entry of entries) {
    const found = await statusOf(hub, entry);
    const was = previous.status?.[entry.id];
    const same = was !== undefined && was.available === found.available && was.owner === found.owner;

    status[entry.id] = { ...found, checkedAt: same ? was.checkedAt : new Date(now).toISOString() };
  }

  return { status, reports: await reportsOf(hub, index, entries, now) };
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

/** Writes status.json and reports.json in folder `root` from its plugins.json. */
export async function main(env = process.env, hub = github(), root = join(fileURLToPath(import.meta.url), '..', '..')) {
  const parsed = parseEntries(readFileSync(join(root, 'plugins.json'), 'utf8'));
  const problems = 'problems' in parsed ? parsed.problems : problemsOf(parsed.entries);

  if (problems.length > 0) throw new Error(`plugins.json does not match the schema: ${problems.join(' ')}`);

  const previous = { status: readJson(join(root, 'status.json')) };
  const { status, reports } = await generate({ hub, index: env.INDEX_REPO, entries: parsed.entries, previous, now: Date.now() });

  writeFileSync(join(root, 'status.json'), `${JSON.stringify(status, null, 2)}\n`);
  writeFileSync(join(root, 'reports.json'), `${JSON.stringify(reports, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
