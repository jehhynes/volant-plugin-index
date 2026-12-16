// A listed repository's latest release, checked as Volant Code checks it before its confirm: a v<x.y.z> tag that is not a prerelease, one
// <id>-<x.y.z>.zip and checksums.txt, the zip's SHA-256, the archive contract, and the manifest's ID; then the tag's commit.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS, readArchive } from './archive.mjs';

/** The commit tag `tag` of `repo` names, through annotated tags. */
export async function tagCommit(hub, repo, tag) {
  let object = (await hub.api(`repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`)).object;

  for (let depth = 0; depth < 5 && object?.type === 'tag'; depth++) object = (await hub.api(`repos/${repo}/git/tags/${object.sha}`)).object;
  if (object?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(object.sha ?? '')) throw new Error(`${repo}'s tag ${tag} names no commit.`);
  return object.sha;
}

/**
 * Checks the latest release of `repo` for plugin `id`, downloading into a new folder under `scratch`: `{ tag, commit, sha256, zip }`, `zip`
 * the downloaded file's path; throws with the rule it breaks.
 */
export async function checkRelease(hub, repo, id, scratch = tmpdir()) {
  const release = await hub.api(`repos/${repo}/releases/latest`);
  const tag = String(release.tag_name ?? '');
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];

  if (version === undefined) throw new Error(`The latest release ${tag} is not a plugin release, whose tag is v<x.y.z>.`);

  const zip = `${id}-${version}.zip`;
  const assets = (release.assets ?? []).map((asset) => String(asset.name));
  // Volant Code takes the release's one <plugin ID>-<x.y.z>.zip, so another beside it is refused there too.
  const zips = assets.filter((name) => name.endsWith(`-${version}.zip`) && /^[a-z0-9][a-z0-9-]*$/.test(name.slice(0, -`-${version}.zip`.length)));

  if (zips.length !== 1 || zips[0] !== zip || !assets.includes('checksums.txt')) throw new Error(`The release ${tag} needs one plugin zip, ${zip}, and checksums.txt among its files.`);

  const folder = mkdtempSync(join(scratch, 'release-'));
  const got = await hub.gh(['release', 'download', tag, '--repo', repo, '--pattern', zip, '--pattern', 'checksums.txt', '--dir', folder]);

  if (got.code !== 0) throw new Error(`The release's files were not downloaded: ${got.stderr.trim()}`);
  if (statSync(join(folder, zip)).size > LIMITS.zipBytes) throw new Error(`${zip} is larger than ${LIMITS.zipBytes} bytes, the plugin archive limit.`);
  if (statSync(join(folder, 'checksums.txt')).size > 64 * 1024) throw new Error('checksums.txt is larger than 64 KB.');

  const bytes = readFileSync(join(folder, zip));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const listed = readFileSync(join(folder, 'checksums.txt'), 'utf8').split(/\r?\n/).map((line) => /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line)).find((line) => line?.[2] === zip)?.[1]?.toLowerCase();

  if (listed !== sha256) throw new Error(listed === undefined ? `checksums.txt does not list ${zip}.` : `${zip}'s SHA-256 is ${sha256}, and checksums.txt says ${listed}.`);

  let manifest;

  try {
    ({ manifest } = readArchive(bytes));
  } catch (error) {
    throw new Error(`${zip} breaks the plugin archive rules: ${error.message}`);
  }

  if (manifest.id !== id) throw new Error(`${zip}'s volant-plugin.json has the id ${JSON.stringify(manifest.id)}, not ${id}.`);
  return { tag, commit: await tagCommit(hub, repo, tag), sha256, zip: join(folder, zip) };
}
