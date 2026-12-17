import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main, MARKER, mayRecheck, post, review } from '../scripts/check.mjs';
import { BASE, COMMIT, ENTRY, fakeHub, HEAD, INDEX, NOW, RECORDED, release, repository, scanRecord, SIGNER, world } from './world.mjs';

const scratch = () => mkdtempSync(join(tmpdir(), 'index-check-'));
const run = async (answers, head = HEAD) => {
  const { hub, calls, sent } = fakeHub(answers);

  return { body: (await review({ hub, index: INDEX, number: 7, head, now: NOW, scratch: scratch() }))?.body ?? null, calls, sent };
};
const by = (login) => ({ [`repos/${INDEX}/pulls/7`]: { ...world()[`repos/${INDEX}/pulls/7`], user: { ...RECORDED.pull.user, login } }, [`users/${login}`]: { ...RECORDED.user, login, created_at: '2026-12-01T12:00:00Z' } });
const plugins = (ref, entries) => ({ [`repos/${INDEX}/contents/plugins.json?ref=${ref}`]: JSON.stringify(entries) });
const downloaded = (calls) => calls.some((args) => args[0] === 'release');

describe('review', () => {
  it('passes an addition by the repository owner, with its release, scan and signals', async () => {
    const { body, calls } = await run(world());
    const { sha256 } = release();

    assert.ok(body.startsWith(`${MARKER}\n\`base ${BASE.slice(0, 12)} · head ${HEAD.slice(0, 12)} · v0.2.0 · zip ${sha256} · checked 2026-12-16T12:00:00.000Z\``));
    assert.match(body, /### Adds `week-log` \(https:\/\/github\.com\/octo\/volant-week-log\)/);
    assert.ok(body.includes(`\`v0.2.0 · zip ${sha256}\``));
    assert.match(body, /\*\*Pass:\*\* repoId 812345678 is https:\/\/github\.com\/octo\/volant-week-log\./);
    assert.match(body, /\*\*Pass:\*\* Authority: @octo owns octo\/volant-week-log\./);
    assert.ok(body.includes(`**Pass:** Release v0.2.0 at ${COMMIT.slice(0, 12)}: checksums, archive rules and manifest ID.`));
    assert.match(body, /\*\*Pass:\*\* Scan 1\.1\.0 via anthropic, model claude-opus-5-5: 0 findings, 0 unexplained hits, not read: icon\.png\. \[Run\]\(https:\/\/github\.com\/octo\/volant-week-log\/actions\/runs\/123\/attempts\/1\)/);
    assert.match(body, /@octo's account is 2557 days old\./);
    assert.match(body, /Closed PRs here naming week-log: 0\./);
    assert.doesNotMatch(body, /Fails/);

    const verify = calls.find((args) => args[0] === 'attestation');

    assert.deepEqual(verify.slice(3), ['--repo', 'octo/volant-week-log', '--signer-workflow', 'jehhynes/volant-code/.github/workflows/plugin-scan.yml', '--source-ref', 'refs/tags/v0.2.0', '--source-digest', COMMIT, '--predicate-type', 'https://github.com/jehhynes/volant-code/blob/main/tools/plugin-scan/predicate-v1.md', '--deny-self-hosted-runners', '--format', 'json']);
  });

  it("fails an addition by someone who does not own the repository, and leaves an organisation's to the maintainer", async () => {
    assert.match((await run(world(by('mallory')))).body, /\*\*Fails:\*\* Authority: @mallory does not own octo\/volant-week-log\./);

    const org = await run(world({ 'repositories/812345678': repository('octo-org/volant-week-log', 812345678, 'Organization'), ...plugins(HEAD, [{ ...ENTRY, repository: 'https://github.com/octo-org/volant-week-log' }]), 'repos/octo-org/volant-week-log/releases/latest': world()['repos/octo/volant-week-log/releases/latest'], 'repos/octo-org/volant-week-log/git/ref/tags/v0.2.0': world()['repos/octo/volant-week-log/git/ref/tags/v0.2.0'] }));

    assert.match(org.body, /\*\*Maintainer decides:\*\* Authority: octo-org\/volant-week-log belongs to an organisation/);
  });

  it('fails a repoId that names another repository, or none', async () => {
    const other = await run(world({ 'repositories/812345678': repository('octo/other', 812345678) }));

    assert.match(other.body, /\*\*Fails:\*\* repoId 812345678 is https:\/\/github\.com\/octo\/other, not https:\/\/github\.com\/octo\/volant-week-log\./);

    const none = await run(world({ 'repositories/812345678': undefined }));

    assert.match(none.body, /\*\*Fails:\*\* repoId 812345678 names no public repository\./);
    assert.equal(downloaded(none.calls), false);
  });

  it('passes a transfer by the owner of both repositories, and leaves any other to the maintainer', async () => {
    const was = { ...ENTRY, repository: 'https://github.com/octo/old-week-log', repoId: 11 };
    const owned = await run(world({ ...plugins(BASE, [was]), 'repositories/11': repository('octo/old-week-log', 11) }));

    assert.match(owned.body, /### Changes `week-log`/);
    assert.match(owned.body, /\*\*Pass:\*\* Authority: @octo owns octo\/old-week-log and octo\/volant-week-log\./);

    const other = await run(world({ ...plugins(BASE, [was]), 'repositories/11': repository('someone/old-week-log', 11) }));

    assert.match(other.body, /\*\*Maintainer decides:\*\* Transfer from someone\/old-week-log to octo\/volant-week-log: @octo does not own someone\/old-week-log\. Maintainer decides\./);

    const org = await run(world({ ...plugins(BASE, [was]), 'repositories/11': repository('octo-org/old-week-log', 11, 'Organization') }));

    assert.match(org.body, /\*\*Maintainer decides:\*\* Transfer from octo-org\/old-week-log to octo\/volant-week-log: octo-org\/old-week-log belongs to an organisation/);
  });

  it("checks only authority for a removal: its owner's passes, anyone else's is the maintainer's discretion", async () => {
    const owner = await run(world({ ...plugins(BASE, [ENTRY]), ...plugins(HEAD, []) }));

    assert.match(owner.body, /### Removes `week-log`[^]*\*\*Pass:\*\* Authority: @octo owns octo\/volant-week-log\./);
    assert.equal(downloaded(owner.calls), false);
    assert.equal(owner.calls.some((args) => args[0] === 'attestation'), false);

    const other = await run(world({ ...plugins(BASE, [ENTRY]), ...plugins(HEAD, []), ...by('mallory') }));

    assert.match(other.body, /\*\*Maintainer decides:\*\* Removal by someone other than the repository's owner: maintainer's discretion\./);
  });

  it('fails duplicates and other schema problems before any release is read', async () => {
    const { body, calls } = await run(world(plugins(HEAD, [ENTRY, { ...ENTRY, id: 'week-log-2', name: 'Week log 2' }])));

    assert.match(body, /\*\*Fails:\*\* Two entries have the repoId 812345678\./);
    assert.equal(downloaded(calls), false);
  });

  it('fails a PR that changes other files, or is behind main, and checks nothing else', async () => {
    const files = await run(world({ [`repos/${INDEX}/pulls/7/files?per_page=100`]: [{ filename: 'plugins.json', status: 'modified' }, { filename: 'README.md', status: 'modified' }] }));

    assert.match(files.body, /\*\*Fails:\*\* The PR changes only plugins\.json, which it modifies; it changes README\.md \(modified\)\./);

    const deleted = await run(world({ [`repos/${INDEX}/pulls/7/files?per_page=100`]: [{ filename: 'plugins.json', status: 'removed' }] }));

    assert.match(deleted.body, /it changes plugins\.json \(removed\)\./);

    const target = await run(world({ [`repos/${INDEX}/pulls/7`]: { ...world()[`repos/${INDEX}/pulls/7`], base: { ref: 'other', sha: BASE } } }));

    assert.match(target.body, /\*\*Fails:\*\* The PR targets other; open it against main\./);

    const behind = await run(world({ [`repos/${INDEX}/compare/${BASE}...${HEAD}`]: { ...RECORDED.compare, behind_by: 2 } }));

    assert.match(behind.body, /\*\*Fails:\*\* The PR is 2 commits behind main\. Update the branch from main/);
    assert.equal(downloaded(behind.calls), false);
  });

  it('stops without a comment where the head moved on or the PR is closed', async () => {
    assert.equal((await run(world(), '3d'.repeat(20))).body, null);
    assert.equal((await run(world({ [`repos/${INDEX}/pulls/7`]: { ...world()[`repos/${INDEX}/pulls/7`], state: 'closed' } }))).body, null);
  });

  it('fails a release whose zip is not the one checksums.txt lists, before any scan check', async () => {
    const { files } = release();
    const { body, calls } = await run(world({ download: { ...files, 'checksums.txt': `${'0'.repeat(64)}  week-log-0.2.0.zip\n` } }));

    assert.match(body, /\*\*Fails:\*\* Release: week-log-0\.2\.0\.zip's SHA-256 is [0-9a-f]{64}, and checksums\.txt says 0{64}\. https:\/\/github\.com\/octo\/volant-week-log\/releases/);
    assert.equal(calls.some((args) => args[0] === 'attestation'), false);
  });

  it('fails a release with two plugin zips, as Volant Code refuses it', async () => {
    const latest = world()['repos/octo/volant-week-log/releases/latest'];
    const { body } = await run(world({ 'repos/octo/volant-week-log/releases/latest': { ...latest, assets: [...latest.assets, { name: 'other-0.2.0.zip' }] } }));

    assert.match(body, /\*\*Fails:\*\* Release: The release v0\.2\.0 needs one plugin zip, week-log-0\.2\.0\.zip, and checksums\.txt among its files\./);
  });

  it("fails a zip whose manifest names another plugin", async () => {
    const other = release('other-plugin');
    const { body } = await run(world({ download: { 'week-log-0.2.0.zip': other.bytes, 'checksums.txt': `${other.sha256}  week-log-0.2.0.zip\n` } }));

    assert.match(body, /\*\*Fails:\*\* Release: week-log-0\.2\.0\.zip's volant-plugin\.json has the id "other-plugin", not week-log\./);
  });

  it('fails a scan only a withdrawn version made, one gh refuses, and one without a readable policy', async () => {
    const { sha256 } = release();
    const withdrawn = await run(world({ attestation: { code: 0, stdout: JSON.stringify([scanRecord(sha256, SIGNER.withdrawn, undefined, '1.0.0')]), stderr: '' } }));

    assert.match(withdrawn.body, /\*\*Fails:\*\* Scan: Scanned only by a withdrawn scan version\. Ask the author to rescan\./);

    const refused = await run(world({ attestation: { code: 1, stdout: '', stderr: 'Error: no attestations found' } }));

    assert.match(refused.body, /\*\*Fails:\*\* Scan: No valid scan record found for this zip\. gh said: Error: no attestations found/);

    const noPolicy = await run(world({ 'repos/jehhynes/volant-code/contents/tools/plugin-scan/scan-versions.json': undefined }));

    assert.match(noPolicy.body, /\*\*Fails:\*\* Scan: The scan version policy was not read: GitHub answered/);
  });

  it('fails a scan record with a finding or an unexplained hit, and one of another zip', async () => {
    const found = await run(world({ attestation: { code: 0, stdout: JSON.stringify([scanRecord(release().sha256, undefined, undefined, undefined, true)]), stderr: '' } }));

    assert.match(found.body, /\*\*Fails:\*\* Scan 1\.1\.0 via anthropic, model claude-opus-5-5: 1 finding, 1 unexplained hit, not read: icon\.png\./);

    const { body } = await run(world({ attestation: { code: 0, stdout: JSON.stringify([scanRecord('9'.repeat(64))]), stderr: '' } }));

    assert.match(body, /No valid scan record found for this zip\. gh said: gh returned a record of v0\.2\.0 at a1a1a1a1a1a1 with zip 999999999999\./);
  });
});

describe('mayRecheck', () => {
  it('lets only write, maintain or admin permission recheck', async () => {
    const permission = (role) => fakeHub({ [`repos/${INDEX}/collaborators/someone/permission`]: { ...RECORDED.permission, role_name: role } }).hub;

    assert.equal(await mayRecheck(permission('write'), INDEX, 'someone'), true);
    assert.equal(await mayRecheck(permission('admin'), INDEX, 'someone'), true);
    assert.equal(await mayRecheck(permission('read'), INDEX, 'someone'), false);
    assert.equal(await mayRecheck(fakeHub({}).hub, INDEX, 'someone'), false);
  });
});

describe('post', () => {
  it("replaces the bot's comment, and adds one where there is none", async () => {
    const answers = { [`repos/${INDEX}/issues/7/comments?per_page=100`]: [{ id: 5, user: { login: 'octo', type: 'User' }, body: `${MARKER} forged` }, { id: 9, user: { login: 'github-actions[bot]', type: 'Bot' }, body: `${MARKER}\nold` }] };
    const replaced = fakeHub(answers);

    await post(replaced.hub, INDEX, 7, 'new');
    assert.deepEqual(replaced.sent, [{ method: 'PATCH', path: `repos/${INDEX}/issues/comments/9`, body: { body: 'new' } }]);

    const added = fakeHub({ [`repos/${INDEX}/issues/7/comments?per_page=100`]: [] });

    await post(added.hub, INDEX, 7, 'new');
    assert.deepEqual(added.sent, [{ method: 'POST', path: `repos/${INDEX}/issues/7/comments`, body: { body: 'new' } }]);
  });
});

describe('main', () => {
  it("posts the check for a pull_request_target run, answering whether a line fails, and does nothing for a /recheck without write permission", async () => {
    const checked = fakeHub(world());

    assert.equal(await main({ INDEX_REPO: INDEX, PR_NUMBER: '7', HEAD_SHA: HEAD, RUNNER_TEMP: scratch() }, checked.hub), false);
    assert.equal(checked.sent.length, 1);
    assert.equal(await main({ INDEX_REPO: INDEX, PR_NUMBER: '7', HEAD_SHA: HEAD, RUNNER_TEMP: scratch() }, fakeHub(world(by('mallory'))).hub), true);
    assert.match(checked.sent[0].body.body, /### Adds `week-log`/);

    const refused = fakeHub({ ...world(), [`repos/${INDEX}/collaborators/mallory/permission`]: { ...RECORDED.permission, role_name: 'read' } });

    await main({ INDEX_REPO: INDEX, PR_NUMBER: '7', COMMENTER: 'mallory', RUNNER_TEMP: scratch() }, refused.hub);
    assert.deepEqual(refused.sent, []);
    assert.equal(refused.calls.length, 1);
  });

  it('posts nothing where the head or main moved while the check ran', async () => {
    const answers = world();
    const { hub, sent } = fakeHub(answers);
    const gh = hub.gh;
    let moved = false;

    // The head moves once the release is downloaded.
    hub.gh = async (args, input) => {
      if (args[0] === 'release' && !moved) {
        moved = true;
        answers[`repos/${INDEX}/pulls/7`] = { ...answers[`repos/${INDEX}/pulls/7`], head: { ...answers[`repos/${INDEX}/pulls/7`].head, sha: '3d'.repeat(20) } };
      }
      return gh(args, input);
    };
    await main({ INDEX_REPO: INDEX, PR_NUMBER: '7', HEAD_SHA: HEAD, RUNNER_TEMP: scratch() }, hub);
    assert.equal(moved, true);
    assert.deepEqual(sent, []);
  });

  it('refuses an environment that names no pull request', async () => {
    await assert.rejects(main({ INDEX_REPO: 'not a repo', PR_NUMBER: '7' }, fakeHub({}).hub), /name no pull request/);
  });
});
