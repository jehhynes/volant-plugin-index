import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diffEntries, KEYS, parseEntries, problemsOf } from '../lib/entries.mjs';
import { ENTRY } from './world.mjs';

const SCHEMA = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'schema', 'plugins.schema.json'), 'utf8'));

describe('problemsOf', () => {
  it('accepts the README example and an empty list', () => {
    assert.deepEqual(problemsOf([ENTRY]), []);
    assert.deepEqual(problemsOf([]), []);
    assert.deepEqual(problemsOf(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'plugins.json'), 'utf8'))), []);
  });

  it('names each missing, unknown and invalid key', () => {
    const { repoId: _repoId, ...noId } = ENTRY;

    assert.deepEqual(problemsOf([{ ...noId, version: '1.0.0', repository: 'http://github.com/octo/x', tags: ['View'] }]), [
      'week-log has no repoId.',
      'week-log has the key version, which plugins.json does not hold.',
      'week-log\'s repository must be https://github.com/<owner>/<name>.',
      'week-log\'s tags must be at most 5 distinct lowercase words.',
    ]);
    assert.deepEqual(problemsOf(['text']), ['Entry 1 is not an object.']);
    assert.deepEqual(problemsOf([{ ...ENTRY, id: 'Week Log', repoId: 0 }]), ["Week Log's id must be lowercase letters, digits and dashes, at most 64.", "Week Log's repoId must be the repository's numeric ID."]);
  });

  it('refuses duplicate IDs and repository IDs, and entries out of order by name', () => {
    assert.deepEqual(problemsOf([ENTRY, { ...ENTRY, repoId: 2 }]), ['Two entries have the id week-log.']);
    assert.deepEqual(problemsOf([{ ...ENTRY, id: 'b', name: 'beta', repoId: 2 }, { ...ENTRY, id: 'a', name: 'Alpha', repoId: 1 }]), ['Entries are in order by name; Alpha comes before beta.']);
  });

  it('holds the keys the schema file declares', () => {
    assert.deepEqual(Object.keys(SCHEMA.items.properties), KEYS);
    assert.deepEqual(SCHEMA.items.required, KEYS.slice(0, 6));
  });
});

describe('parseEntries', () => {
  it('refuses text that is not a JSON list', () => {
    assert.match(parseEntries('{').problems[0], /^plugins\.json is not valid JSON/);
    assert.deepEqual(parseEntries('{}'), { problems: ['plugins.json is not a list.'] });
  });
});

describe('diffEntries', () => {
  it('matches entries by ID', () => {
    const other = { ...ENTRY, id: 'other', repoId: 2 };

    assert.deepEqual(diffEntries([ENTRY, other], [{ ...ENTRY, name: 'Week log!' }]), { added: [], changed: [{ before: ENTRY, after: { ...ENTRY, name: 'Week log!' } }], removed: [other] });
    assert.deepEqual(diffEntries([], [ENTRY]), { added: [ENTRY], changed: [], removed: [] });
  });
});
