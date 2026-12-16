// A listed release's scan record, verified as Volant Code verifies it (its packages/server/src/plugins/scans.ts): one `gh attestation verify`
// call bound to the scan workflow, the release's tag and commit and the zip, then each returned record checked on its own against the scan
// version policy, and one chosen whole. The bot reads the live policy; Volant Code bundles one.

export const SCAN_WORKFLOW = 'jehhynes/volant-code/.github/workflows/plugin-scan.yml';
export const SCAN_PREDICATE = 'https://github.com/jehhynes/volant-code/blob/main/tools/plugin-scan/predicate-v1.md';

const NO_RECORD = 'No valid scan record found for this zip.';
const WITHDRAWN = 'Scanned only by a withdrawn scan version. Ask the author to rescan.';
const UNKNOWN = 'The scan version policy does not recognize the scan version. Ask the author to rescan.';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string';
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isLine = (value) => value === null || (Number.isInteger(value) && value > 0);
const isFile = (value) => value === null || isText(value);

/** Whether `policy` is a scan version policy: `{ revision, versions: [{ version, commit, status }] }`. */
export const isPolicy = (policy) =>
  isObject(policy) &&
  isCount(policy.revision) &&
  Array.isArray(policy.versions) &&
  policy.versions.every((one) => isObject(one) && isText(one.version) && /^[0-9a-f]{40}$/.test(one.commit) && (one.status === 'accepted' || one.status === 'withdrawn'));

/** Whether `predicate` matches the v1 predicate's full schema. */
function isPredicate(predicate) {
  if (!isObject(predicate) || !isObject(predicate.tools) || !isObject(predicate.files)) return false;

  const { tools, files, hits, findings } = predicate;

  return (
    isText(predicate.scanVersion) &&
    (predicate.route === 'anthropic' || predicate.route === 'copilot') &&
    ['tag', 'commit', 'zipSha256'].every((key) => isText(predicate[key])) &&
    ['model', 'guarddog', 'patterns', 'node'].every((key) => isText(tools[key])) &&
    tools.modelSource === 'provider-response' &&
    isCount(files.read) &&
    Array.isArray(files.notRead) &&
    files.notRead.every((one) => isObject(one) && isText(one.path) && isText(one.type)) &&
    ['estTokens', 'chunks', 'transportRetries', 'runAttempt'].every((key) => isCount(predicate[key])) &&
    Array.isArray(hits) &&
    hits.every((one) => isObject(one) && ['id', 'tool', 'rule', 'reason'].every((key) => isText(one[key])) && isFile(one.file) && isLine(one.line) && (one.account === 'explained' || one.account === 'finding')) &&
    Array.isArray(findings) &&
    findings.every((one) => isObject(one) && ['kind', 'source', 'text'].every((key) => isText(one[key])) && isFile(one.file) && isLine(one.line) && (one.rule === undefined || isText(one.rule)))
  );
}

/** One returned record checked on its own: its signer commit's standing in `policy`, its predicate's schema, and its tag, commit and zip. */
function check(record, release, policy) {
  const result = isObject(record) ? record.verificationResult : undefined;
  const certificate = isObject(result) && isObject(result.signature) ? result.signature.certificate : undefined;
  const statement = isObject(result) ? result.statement : undefined;
  const signerDigest = isObject(certificate) ? certificate.buildSignerDigest : undefined;
  const runUrl = isObject(certificate) ? certificate.runInvocationURI : undefined;
  const times = isObject(result) && Array.isArray(result.verifiedTimestamps) ? result.verifiedTimestamps.map((one) => Date.parse(isObject(one) && isText(one.timestamp) ? one.timestamp : '')) : [];
  const scan = isObject(statement) ? statement.predicate : undefined;

  if (!isText(signerDigest) || !isText(runUrl) || times.length === 0 || times.some(Number.isNaN)) return { standing: 'mismatch', why: 'a record without its signer, run or verified time' };
  if (!isObject(statement) || statement.predicateType !== SCAN_PREDICATE || !isPredicate(scan)) return { standing: 'mismatch', why: 'a record whose predicate is not a scan record' };
  if (scan.tag !== release.tag || scan.commit !== release.commit || scan.zipSha256 !== release.sha256) return { standing: 'mismatch', why: `a record of ${scan.tag} at ${scan.commit.slice(0, 12)} with zip ${scan.zipSha256.slice(0, 12)}` };

  const version = policy.versions.find((one) => one.commit === signerDigest);

  if (version !== undefined && version.version !== scan.scanVersion) return { standing: 'mismatch', why: `a record that says scan version ${scan.scanVersion} from the commit of ${version.version}` };

  return {
    standing: version?.status ?? 'unknown',
    at: Math.max(...times),
    scan: {
      version: version?.version ?? scan.scanVersion,
      signerDigest,
      runUrl,
      route: scan.route,
      model: scan.tools.model,
      findings: scan.findings.length,
      unexplained: scan.hits.filter((hit) => hit.account === 'finding').length,
      notRead: scan.files.notRead.map((one) => one.path),
    },
  };
}

/**
 * Verifies the scan record of `release` (`{ zip, repo, tag, commit, sha256 }`, `zip` a file path): the accepted record verified last, or why
 * there is none, with gh's own words as `diagnostic` where it refused.
 */
export async function verifyScan(gh, release, policy) {
  const args = ['attestation', 'verify', release.zip, '--repo', release.repo, '--signer-workflow', SCAN_WORKFLOW, '--source-ref', `refs/tags/${release.tag}`, '--source-digest', release.commit];
  const result = await gh([...args, '--predicate-type', SCAN_PREDICATE, '--deny-self-hosted-runners', '--format', 'json']);

  if (result.code !== 0) return { error: NO_RECORD, diagnostic: result.stderr.trim() || `gh exited with ${result.code}` };

  let records;

  try {
    records = JSON.parse(result.stdout);
  } catch {
    return { error: NO_RECORD, diagnostic: "gh's answer is not JSON." };
  }

  const checked = (Array.isArray(records) ? records : []).map((record) => check(record, release, policy));
  // The latest first; records verified in the same second go by run and signer, so gh's order never decides.
  const order = (a, b) => b.at - a.at || a.scan.runUrl.localeCompare(b.scan.runUrl) || a.scan.signerDigest.localeCompare(b.scan.signerDigest);
  const latest = (standing) => checked.filter((one) => one.standing === standing).sort(order)[0];

  if (latest('accepted') !== undefined) return { scan: latest('accepted').scan };
  if (latest('withdrawn') !== undefined) return { error: WITHDRAWN };
  if (latest('unknown') !== undefined) return { error: UNKNOWN };
  return { error: NO_RECORD, diagnostic: checked.length === 0 ? 'gh returned no records.' : `gh returned ${checked.map((one) => one.why).join('; ')}.` };
}
