// plugins.json: its entries checked against schema/plugins.schema.json, and the entries a pull request adds, changes and removes.

/** The keys an entry may hold; the first six are required. */
export const KEYS = ['id', 'name', 'description', 'author', 'repository', 'repoId', 'license', 'tags'];
const REQUIRED = KEYS.slice(0, 6);

const ID = /^[a-z0-9][a-z0-9-]*$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const TAG = /^[a-z0-9][a-z0-9-]*$/;

const text = (value, max) => typeof value === 'string' && value.trim() !== '' && value === value.trim() && value.length <= max && !/[\u0000-\u001f]/.test(value);

/** Why entry `entry` (at `at`) does not match the schema, one reason per problem. */
function entryProblems(entry, at) {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return [`${at} is not an object.`];

  const name = typeof entry.id === 'string' ? entry.id : at;
  const problems = [
    ...REQUIRED.filter((key) => entry[key] === undefined).map((key) => `${name} has no ${key}.`),
    ...Object.keys(entry).filter((key) => !KEYS.includes(key)).map((key) => `${name} has the key ${key}, which plugins.json does not hold.`),
  ];
  const check = (key, valid, rule) => {
    if (entry[key] !== undefined && !valid(entry[key])) problems.push(`${name}'s ${key} ${rule}.`);
  };

  check('id', (value) => typeof value === 'string' && ID.test(value) && value.length <= 64, 'must be lowercase letters, digits and dashes, at most 64');
  check('name', (value) => text(value, 60), 'must be text of at most 60 characters');
  check('description', (value) => text(value, 200), 'must be text of at most 200 characters');
  check('author', (value) => typeof value === 'string' && LOGIN.test(value), 'must be a GitHub login');
  check('repository', (value) => typeof value === 'string' && REPOSITORY.test(value), 'must be https://github.com/<owner>/<name>');
  check('repoId', (value) => Number.isSafeInteger(value) && value > 0, "must be the repository's numeric ID");
  check('license', (value) => text(value, 64), 'must be an SPDX identifier');
  check('tags', (value) => Array.isArray(value) && value.length <= 5 && value.every((tag) => typeof tag === 'string' && TAG.test(tag) && tag.length <= 24) && new Set(value).size === value.length, 'must be at most 5 distinct lowercase words');
  return problems;
}

/** plugins.json's text parsed: its entries, or why it is not a list of entries. */
export function parseEntries(text) {
  let value;

  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problems: [`plugins.json is not valid JSON: ${error.message}`] };
  }

  return Array.isArray(value) ? { entries: value } : { problems: ['plugins.json is not a list.'] };
}

/** Why `entries`, the whole of plugins.json, does not match the schema: each entry, duplicate IDs and repository IDs, and the order by name. */
export function problemsOf(entries) {
  const problems = entries.flatMap((entry, at) => entryProblems(entry, `Entry ${at + 1}`));

  for (const key of ['id', 'repoId']) {
    const seen = new Set();

    for (const entry of entries) {
      if (entry?.[key] === undefined) continue;
      if (seen.has(entry[key])) problems.push(`Two entries have the ${key} ${entry[key]}.`);
      seen.add(entry[key]);
    }
  }

  const names = entries.map((entry) => String(entry?.name ?? ''));
  const out = names.findIndex((name, at) => at > 0 && byName(names[at - 1], name) > 0);

  if (out > 0) problems.push(`Entries are in order by name; ${names[out]} comes before ${names[out - 1]}.`);
  return problems;
}

/** The order of plugins.json: by name, ignoring case. */
export const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

/** The entries `after` adds, changes and removes against `before`, matched by ID. */
export function diffEntries(before, after) {
  const was = new Map(before.map((entry) => [entry.id, entry]));
  const now = new Map(after.map((entry) => [entry.id, entry]));

  return {
    added: after.filter((entry) => !was.has(entry.id)),
    changed: after.filter((entry) => was.has(entry.id) && JSON.stringify(was.get(entry.id)) !== JSON.stringify(entry)).map((entry) => ({ before: was.get(entry.id), after: entry })),
    removed: before.filter((entry) => !now.has(entry.id)),
  };
}
