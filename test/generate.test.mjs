import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { generate, main, reportedId } from '../scripts/generate.mjs';
import { ENTRY, fakeHub, INDEX, NOW, RECORDED, repository, world } from './world.mjs';

const OTHER = { ...ENTRY, id: 'other', name: 'Other', repository: 'https://github.com/octo/other', repoId: 2 };
const ISSUES = `repos/${INDEX}/issues?state=open&labels=report%3Amalicious&per_page=100`;
const report = (number, login, id) => ({ number, user: { login, type: 'User' }, body: `### Plugin ID\n\n${id}\n\n### Version\n\nv0.2.0\n\n### What you found\n\nIt sends files away.` });
const user = (login, created) => ({ [`users/${login}`]: { ...RECORDED.user, login, created_at: created } });
const answers = (changes = {}) => ({
  'repositories/812345678': { ...repository('octo/volant-week-log', 812345678), license: { key: 'mit', spdx_id: 'MIT' } },
  'repos/octo/volant-week-log/releases/latest': world()['repos/octo/volant-week-log/releases/latest'],
  'repositories/2': { ...repository('octo/other', 2), archived: true },
  [ISSUES]: [],
  ...changes,
});

describe('generate', () => {
  it("writes each entry's availability, owner, latest release and license, keeping checkedAt where none of them changed", async () => {
    const { hub } = fakeHub(answers());
    const latest = { tag: 'v0.2.0', publishedAt: RECORDED.release.published_at };
    const kept = { available: true, owner: 'octo', latest, license: 'MIT', checkedAt: '2026-12-01T00:00:00.000Z' };
    const previous = { status: { 'week-log': kept, other: { available: true, owner: 'octo', latest: null, license: null, checkedAt: '2026-12-01T00:00:00.000Z' } } };
    const { status } = await generate({ hub, index: INDEX, entries: [OTHER, ENTRY], previous, now: NOW });

    // An archived repository's release is not read.
    assert.deepEqual(status, {
      other: { available: 'The repository is archived.', owner: 'octo', license: null, latest: null, checkedAt: '2026-12-16T12:00:00.000Z' },
      'week-log': { available: true, owner: 'octo', license: 'MIT', latest, checkedAt: '2026-12-01T00:00:00.000Z' },
    });

    // A new release is a change.
    const moved = await generate({ hub, index: INDEX, entries: [ENTRY], previous: { status: { 'week-log': { ...kept, latest: { tag: 'v0.1.0', publishedAt: '2026-11-01T00:00:00Z' } } } }, now: NOW });

    assert.equal(moved.status['week-log'].checkedAt, '2026-12-16T12:00:00.000Z');

    // A license GitHub cannot name is none.
    const unnamed = fakeHub(answers({ 'repositories/812345678': { ...repository('octo/volant-week-log', 812345678), license: { key: 'other', spdx_id: 'NOASSERTION' } } }));

    assert.equal((await generate({ hub: unnamed.hub, index: INDEX, entries: [ENTRY], previous: {}, now: NOW })).status['week-log'].license, null);
  });

  it('says a repository is gone, has no release, or was disabled', async () => {
    const { hub } = fakeHub(answers({ 'repositories/812345678': undefined, 'repositories/2': { ...repository('octo/other', 2), disabled: true } }));
    const { status } = await generate({ hub, index: INDEX, entries: [ENTRY, OTHER], previous: {}, now: NOW });

    assert.equal(status['week-log'].available, 'The repository is gone or private.');
    assert.equal(status.other.available, 'GitHub disabled the repository.');

    const bare = fakeHub(answers({ 'repos/octo/volant-week-log/releases/latest': undefined }));

    assert.equal((await generate({ hub: bare.hub, index: INDEX, entries: [ENTRY], previous: {}, now: NOW })).status['week-log'].available, 'The repository has no published release.');
  });

  it('counts one open report per account per plugin, from accounts at least 30 days old', async () => {
    const issues = [report(1, 'ann', 'week-log'), report(2, 'ann', 'week-log'), report(3, 'bob', 'week-log'), report(4, 'newbie', 'week-log'), report(5, 'ann', 'not-listed'), { ...report(6, 'cid', 'week-log'), pull_request: {} }];
    const { hub } = fakeHub(answers({ [ISSUES]: issues, ...user('ann', '2020-01-01T00:00:00Z'), ...user('bob', '2026-11-01T00:00:00Z'), ...user('newbie', '2026-12-10T00:00:00Z') }));
    const { reports } = await generate({ hub, index: INDEX, entries: [ENTRY], previous: {}, now: NOW });

    assert.deepEqual(reports, { 'week-log': { open: 2, url: `https://github.com/${INDEX}/issues?q=is%3Aissue%20is%3Aopen%20label%3Areport%3Amalicious%20%22week-log%22` } });
  });
});

describe('reportedId', () => {
  it("reads the report form's Plugin ID", () => {
    assert.equal(reportedId(report(1, 'ann', '`week-log`').body), 'week-log');
    assert.equal(reportedId('Something else'), null);
  });
});

describe('main', () => {
  it('writes status.json and reports.json from plugins.json, and refuses a plugins.json that does not match the schema', async () => {
    const root = mkdtempSync(join(tmpdir(), 'index-generate-'));

    writeFileSync(join(root, 'plugins.json'), JSON.stringify([ENTRY]));
    await main({ INDEX_REPO: INDEX }, fakeHub(answers()).hub, root);
    assert.equal(JSON.parse(readFileSync(join(root, 'status.json'), 'utf8'))['week-log'].available, true);
    assert.equal(JSON.parse(readFileSync(join(root, 'reports.json'), 'utf8'))['week-log'].open, 0);

    writeFileSync(join(root, 'plugins.json'), JSON.stringify([ENTRY, ENTRY]));
    await assert.rejects(main({ INDEX_REPO: INDEX }, fakeHub(answers()).hub, root), /Two entries have the id week-log/);
  });
});
