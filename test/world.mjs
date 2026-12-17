// A GitHub for the tests: gh's answers by API path, recorded from GitHub's own answers (fixtures/github.json, trimmed) and changed per test.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { github } from '../lib/github.mjs';
import { SCAN_PREDICATE } from '../lib/verify.mjs';
import { zip } from './zip.mjs';

const HERE = import.meta.dirname;
export const RECORDED = JSON.parse(readFileSync(join(HERE, 'fixtures', 'github.json'), 'utf8'));
/** gh 2.100's `attestation verify --format json` answer for a public release's provenance, its bundle left out. */
const ATTESTATION = JSON.parse(readFileSync(join(HERE, 'fixtures', 'attestation-verify.json'), 'utf8'))[0];

export const INDEX = 'jehhynes/volant-plugin-index';
export const BASE = '1b'.repeat(20);
export const HEAD = '2c'.repeat(20);
export const COMMIT = 'a1'.repeat(20);
export const SIGNER = { accepted: 'c3'.repeat(20), withdrawn: 'e5'.repeat(20) };
export const POLICY = {
  revision: 2,
  versions: [
    { version: '1.0.0', commit: SIGNER.withdrawn, status: 'withdrawn' },
    { version: '1.1.0', commit: SIGNER.accepted, status: 'accepted' },
  ],
};
export const NOW = Date.parse('2026-12-16T12:00:00Z');

export const ENTRY = { id: 'week-log', name: 'Week log', description: 'Shows the last seven days of finished work.', author: 'octo', repository: 'https://github.com/octo/volant-week-log', repoId: 812345678, license: 'MIT', tags: ['view'] };

/** The release zip of plugin `id`, and its checksums.txt. */
export function release(id = 'week-log', version = '0.2.0') {
  const bytes = zip([{ name: 'volant-plugin.json', data: JSON.stringify({ id, name: 'Week log', version, server: 'index.mjs' }) }, { name: 'index.mjs', data: 'export function create() { return {}; }\n' }]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  return { bytes, sha256, files: { [`${id}-${version}.zip`]: bytes, 'checksums.txt': `${sha256}  ${id}-${version}.zip\n` } };
}

/** A repository answer as GitHub's `repositories/<id>` gives it. */
export function repository(full, id, type = 'User') {
  const [login, name] = full.split('/');

  return { ...RECORDED.repository, id, name, full_name: full, html_url: `https://github.com/${full}`, owner: { ...RECORDED.repository.owner, login, type } };
}

/** A scan record of `sha256` signed at `signer`, verified at `at`, in gh's shape; `found` gives it a finding and an unexplained hit. */
export function scanRecord(sha256, signer = SIGNER.accepted, at = '2026-12-15T10:00:00Z', scanVersion = '1.1.0', found = false) {
  const result = structuredClone(ATTESTATION.verificationResult);

  Object.assign(result.signature.certificate, { buildSignerDigest: signer, runInvocationURI: 'https://github.com/octo/volant-week-log/actions/runs/123/attempts/1' });
  result.verifiedTimestamps = [{ ...result.verifiedTimestamps[0], timestamp: at }];
  result.statement = {
    ...result.statement,
    predicateType: SCAN_PREDICATE,
    predicate: {
      scanVersion,
      route: 'anthropic',
      tag: 'v0.2.0',
      commit: COMMIT,
      zipSha256: sha256,
      tools: { model: 'claude-opus-5-5', modelSource: 'provider-response', guarddog: '2.7.1', patterns: '1.0.0', node: 'v24.12.0' },
      files: { read: 2, notRead: [{ path: 'icon.png', type: 'png' }] },
      estTokens: 400,
      chunks: 1,
      transportRetries: 0,
      hits: [{ id: 'h1', tool: 'patterns', rule: 'network.fetch', file: 'index.mjs', line: 1, account: found ? 'finding' : 'explained', reason: 'Fetches a URL' }],
      findings: found ? [{ file: 'index.mjs', line: 1, kind: 'network', source: 'model', text: 'Calls an address it builds.' }] : [],
      runAttempt: 1,
    },
  };
  return { attestation: ATTESTATION.attestation, verificationResult: result };
}

/** The answers of a PR that adds ENTRY, by octo, who owns its repository, with a release and an accepted scan; `changes` overrides paths. */
export function world(changes = {}) {
  const zipped = release();

  return {
    [`repos/${INDEX}/pulls/7`]: { ...RECORDED.pull, number: 7, state: 'open', user: { ...RECORDED.pull.user, login: 'octo' }, head: { ...RECORDED.pull.head, sha: HEAD }, base: { ...RECORDED.pull.base, ref: 'main', sha: BASE } },
    [`repos/${INDEX}/git/ref/heads/main`]: { ...RECORDED.ref, object: { ...RECORDED.ref.object, sha: BASE } },
    [`repos/${INDEX}/pulls/7/files?per_page=100`]: [{ ...RECORDED.files[0], filename: 'plugins.json' }],
    [`repos/${INDEX}/compare/${BASE}...${HEAD}`]: { ...RECORDED.compare, behind_by: 0 },
    [`repos/${INDEX}/contents/plugins.json?ref=${BASE}`]: '[]\n',
    [`repos/${INDEX}/contents/plugins.json?ref=${HEAD}`]: JSON.stringify([ENTRY]),
    [`repos/${INDEX}/issues/7/comments?per_page=100`]: [],
    'repositories/812345678': repository('octo/volant-week-log', 812345678),
    'repos/octo/volant-week-log/releases/latest': { ...RECORDED.release, tag_name: 'v0.2.0', assets: [{ ...RECORDED.release.assets[0], name: 'week-log-0.2.0.zip' }, { ...RECORDED.release.assets[0], name: 'checksums.txt' }] },
    'repos/octo/volant-week-log/git/ref/tags/v0.2.0': { ...RECORDED.tagRef, object: { ...RECORDED.tagRef.object, sha: COMMIT } },
    'repos/jehhynes/volant-code/contents/tools/plugin-scan/scan-versions.json': JSON.stringify(POLICY),
    'users/octo': { ...RECORDED.user, login: 'octo', created_at: '2019-12-16T12:00:00Z' },
    'search/issues*': { ...RECORDED.search, total_count: 0 },
    download: zipped.files,
    attestation: { code: 0, stdout: JSON.stringify([scanRecord(zipped.sha256)]), stderr: '' },
    ...changes,
  };
}

/** lib/github.mjs's calls over `answers`, with each gh call and each sent body kept. */
export function fakeHub(answers) {
  const calls = [];
  const sent = [];
  const gh = async (args, input) => {
    calls.push(args);

    if (args[0] === 'release' && args[1] === 'download') {
      const dir = args[args.indexOf('--dir') + 1];

      mkdirSync(dir, { recursive: true });
      for (const [name, bytes] of Object.entries(answers.download ?? {})) writeFileSync(join(dir, name), bytes);
      return { code: 0, stdout: '', stderr: '' };
    }

    if (args[0] === 'attestation') return answers.attestation;

    const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET';
    const path = method === 'GET' ? args.at(-1) : args[args.indexOf('-X') + 2];

    if (method !== 'GET') {
      sent.push({ method, path, body: JSON.parse(input) });
      return { code: 0, stdout: '{}', stderr: '' };
    }

    const key = Object.hasOwn(answers, path) ? path : Object.keys(answers).find((one) => one.endsWith('*') && path.startsWith(one.slice(0, -1)));
    const answer = key === undefined ? undefined : answers[key];

    if (answer === undefined) return { code: 1, stdout: '{"message":"Not Found","status":"404"}', stderr: 'gh: Not Found (HTTP 404)' };
    if (answer instanceof Error) return { code: 1, stdout: '', stderr: answer.message };
    return { code: 0, stdout: typeof answer === 'string' ? answer : JSON.stringify(args.includes('--slurp') ? [answer] : answer), stderr: '' };
  };

  return { hub: github(gh), calls, sent };
}
