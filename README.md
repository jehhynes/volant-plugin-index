# Volant Code plugin index

**What this list is.** Pointers to Volant Code plugins published by their authors in their own GitHub repositories. This repository holds no plugin code.

**Merging is an editorial choice.** The maintainer merges or declines entries at his discretion, for any reason or none, including format, abuse, confusion, or simply not wanting the plugin listed. A merge is not a code review, a security check, or an endorsement. Later releases of a listed plugin are not looked at.

**Listing is not a right.** The maintainer may remove any entry at any time and for any reason, and is under no obligation to review entries or reports or to act on them. Neither a listing nor its absence says anything about a plugin's safety.

**Scans.** Volant Code requires a verifiable automated scan record before offering a listed release. The author runs and pays for the scan. Automated scans miss malicious code; a scan record is not a review.

**Plugins run with your access.** A plugin's server code runs with your account's access on your computer, and its page code runs in Volant Code's page on every device you use. Install only what you are prepared to trust.

**Reporting.** Use "Report a plugin" to share what you found. Reports are public and unverified, and the maintainer does not check them. For confirmed malware, also report the repository to GitHub, which removes malware under its Acceptable Use Policies.

## Files

| File | What it holds |
|---|---|
| [plugins.json](plugins.json) | The entries, merged by hand, in order by name. Volant Code lists a plugin when an entry holds its repository's `repoId`. |
| [status.json](status.json) | Generated hourly: each entry's availability, its repository's current owner, latest release and license. Display only. |
| [reports.json](reports.json) | Generated: each entry's open reports, one per account at least 30 days old, with a link to them. |
| [schema/plugins.schema.json](schema/plugins.schema.json) | The entry schema. |

## Listing a plugin

1. Publish releases as Volant Code's [plugins.md](https://github.com/jehhynes/volant-code/blob/main/docs/plugins.md) describes: a `v<x.y.z>` tag that is not a prerelease, with `<id>-<x.y.z>.zip` and `checksums.txt`.
2. Scan each release from your release workflow, at the tag, with Volant Code's scan workflow. It needs an Anthropic API key as the `ANTHROPIC_API_KEY` secret; you pay for the model calls (about $0.13 for a 50 KB bundle, at most about $1.60 plus output).

   ```yaml
   on:
     push: { tags: ['v*'] }
     workflow_dispatch: {}            # rescan: dispatch with the tag selected as the ref; the release job must then skip the existing release
   jobs:
     release:                         # your build-and-publish job for github.ref_name
       …
     scan:
       needs: release
       permissions: { contents: read, id-token: write, attestations: write }
       uses: jehhynes/volant-code/.github/workflows/plugin-scan.yml@plugin-scan/v1
       with: { route: anthropic }
       secrets:
         ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
   ```

3. Open a pull request that adds your entry to `plugins.json`, in order by name. `repoId` is GitHub's numeric ID for the repository: `gh api repos/<owner>/<name> --jq .id`.

   ```json
   { "id": "week-log", "name": "Week log", "description": "Shows the last seven days of finished work.",
     "author": "octo", "repository": "https://github.com/octo/volant-week-log", "repoId": 812345678,
     "license": "MIT", "tags": ["view"] }
   ```

The check bot comments on the pull request with its mechanical checks, and its job fails when any check fails: the schema; that `repoId` is `repository`; that you own the repository (an organisation's repository is left to the maintainer, since GitHub does not show its admins to the bot); that the latest release meets the archive rules with the manifest's `id`; and that its scan record verifies against the live scan version policy. It also lists the account's age and earlier closed pull requests. Changing `repository` or `repoId` is a transfer and needs you to own both. Anyone may propose removing an entry; a removal by someone other than its owner is the maintainer's call.

## Maintaining

- The bot never merges. Before merging, comment `/recheck` if `main`, the head or the plugin's latest release changed since the check time on the comment; only an account with write permission here can.
- The `report:malicious` label must exist for the report form to apply it; `generate.yml` counts open issues with it.
- [lib/archive.mjs](lib/archive.mjs) is a copy of Volant Code's [tools/plugin-scan/lib/archive.mjs](https://github.com/jehhynes/volant-code/blob/main/tools/plugin-scan/lib/archive.mjs), and [lib/verify.mjs](lib/verify.mjs) follows its `packages/server/src/plugins/scans.ts`. Copy them again when those change.
- `npm test` runs the bot scripts' tests on recorded GitHub answers; nothing calls GitHub.
