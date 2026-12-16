// The plugin archive contract: reads a plugin release zip under strict rules and extracts it into a new empty folder. One dependency-free
// file, so the scanner, the index bot and the server run the same rules; its accept and reject cases are in test/archive/.
//
// Nothing in an archive runs here: no package scripts, no imports. Every rule is checked, and every entry inflated with its output counted,
// before the first file is written.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';

/** The largest zip, the most entries and the most output, counted while inflating, so the zip's own size fields are not trusted. */
export const LIMITS = Object.freeze({ zipBytes: 10 * 1024 * 1024, entries: 2000, outputBytes: 30 * 1024 * 1024 });

/** The manifest's file at the archive's root. */
export const MANIFEST = 'volant-plugin.json';

/** A refused archive: the rule it breaks, the entry that breaks it (null for the whole archive), and a message naming both. */
export class ArchiveError extends Error {
  constructor(rule, entry, message) {
    super(message);
    this.name = 'ArchiveError';
    this.rule = rule;
    this.entry = entry;
  }
}

const refuse = (rule, entry, message) => {
  throw new ArchiveError(rule, entry, message);
};

// Windows also takes the superscript digits as port numbers, and drops spaces before an extension.
const RESERVED = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]) *(\..*)?$/i;
/** The creators whose external attributes hold a Unix mode: Unix and macOS. */
const UNIX_HOSTS = [3, 19];
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const DOS_VOLUME_LABEL = 0x08;
const DOS_DIRECTORY = 0x10;
const DOS_REPARSE_POINT = 0x400;
const INFO_ZIP_UNICODE_PATH = 0x7075;

/** Why `path`, an entry's name without a folder's trailing slash, is refused, or null. */
function pathProblem(path) {
  if (path === '') return ['path-component', 'has an empty name'];
  if (path.startsWith('/')) return ['path-absolute', 'is an absolute path'];
  if (path.includes('\\')) return ['path-character', 'uses a backslash; zip paths use /'];
  if (path.includes(':')) return ['path-character', 'has a colon, which names a drive or a stream on Windows'];
  if (/\p{Cc}/u.test(path)) return ['path-character', 'has a control character'];
  if (/[<>"|?*]/.test(path)) return ['path-character', 'has a character Windows does not allow in a file name (< > " | ? *)'];

  for (const part of path.split('/')) {
    if (part === '') return ['path-component', 'has an empty folder name'];
    if (part === '.' || part === '..') return ['path-component', `has a ${part} component`];
    if (/[. ]$/.test(part)) return ['path-component', `has "${part}", which ends with a dot or a space that Windows drops`];
    if (RESERVED.test(part)) return ['reserved-name', `has "${part}", a name Windows reserves`];
  }

  return null;
}

/** The key two paths share when Windows or macOS would make them one file: NFC normalised and case folded, so ß matches ss and ς matches σ. */
const folded = (path) => path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

/** The end of central directory record, or a refusal: one record, no ZIP64, no data before or after the archive's parts. */
function endRecord(zip) {
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) !== 0x06054b50) continue;

    const record = { disk: zip.readUInt16LE(at + 4), cdDisk: zip.readUInt16LE(at + 6), onDisk: zip.readUInt16LE(at + 8), count: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 12), offset: zip.readUInt32LE(at + 16), comment: zip.readUInt16LE(at + 20), at };

    if (at + 22 + record.comment !== zip.length) continue;
    if (record.count === 0xffff || record.size === 0xffffffff || record.offset === 0xffffffff) refuse('format', null, 'The zip uses ZIP64, which plugin archives do not.');
    if (record.disk !== 0 || record.cdDisk !== 0 || record.onDisk !== record.count) refuse('format', null, 'The zip spans several disks.');
    if (record.offset + record.size !== at) refuse('format', null, 'The zip has data between its entries and its end record.');
    return record;
  }

  return refuse('format', null, 'The file is not a zip archive.');
}

/** Each central directory entry, with its name decoded and its kind read, before any rule on paths. */
function centralEntries(zip, end, limits) {
  if (end.count > limits.entries) refuse('entries', null, `The zip has ${end.count} entries; the limit is ${limits.entries}.`);

  const entries = [];
  let at = end.offset;

  for (let index = 0; index < end.count; index++) {
    if (at + 46 > end.at || zip.readUInt32LE(at) !== 0x02014b50) refuse('format', null, 'The zip\'s central directory is damaged.');

    const madeBy = zip.readUInt16LE(at + 4);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const external = zip.readUInt32LE(at + 38);
    const nameBytes = zip.subarray(at + 46, at + 46 + nameLength);
    const extra = zip.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
    let raw;

    try {
      raw = flags & 0x800 ? new TextDecoder('utf-8', { fatal: true }).decode(nameBytes) : nameBytes.every((byte) => byte < 0x80) ? nameBytes.toString('ascii') : null;
    } catch {
      raw = null;
    }

    const shown = raw ?? nameBytes.toString('latin1');

    if (raw === null) refuse('path-character', shown, `${shown} has a name that is not UTF-8.`);
    if (flags & 0x41 || flags & 0x2000) refuse('encrypted', raw, `${raw} is encrypted.`);
    if (method !== 0 && method !== 8) refuse('method', raw, `${raw} is compressed with method ${method}; plugin archives use stored or deflate.`);
    if (hasExtra(extra, INFO_ZIP_UNICODE_PATH)) refuse('path-character', raw, `${raw} has a second, Unicode name, which extractors read differently.`);

    const mode = UNIX_HOSTS.includes(madeBy >> 8) ? external >>> 16 : 0;
    const type = mode & S_IFMT;
    const dir = raw.endsWith('/');

    if (type === S_IFLNK || external & DOS_REPARSE_POINT) refuse('link', raw, `${raw} is a link; plugin archives hold only files and folders.`);
    if ((type !== 0 && type !== S_IFREG && type !== S_IFDIR) || external & DOS_VOLUME_LABEL) refuse('special', raw, `${raw} is a special file; plugin archives hold only files and folders.`);
    const folderAttributes = type === S_IFDIR || (type === 0 && (external & DOS_DIRECTORY) !== 0);

    if (dir ? type === S_IFREG : folderAttributes) refuse('special', raw, `${raw}'s name and attributes disagree on whether it is a folder.`);

    entries.push({ name: raw, nameBytes, dir, path: dir ? raw.slice(0, -1) : raw, method, crc: zip.readUInt32LE(at + 16), compressed: zip.readUInt32LE(at + 20), size: zip.readUInt32LE(at + 24), local: zip.readUInt32LE(at + 42) });
    at += 46 + nameLength + extraLength + commentLength;
  }

  if (at !== end.at) refuse('format', null, 'The zip\'s central directory is damaged.');
  return entries;
}

function hasExtra(extra, id) {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) === id) return true;
  }

  return false;
}

/** Refuses a path rule broken, a duplicate, two paths one file on Windows or macOS, or a path that is both a file and a folder. */
function checkPaths(entries) {
  const seen = new Map();
  const folders = new Map();

  for (const entry of entries) {
    const problem = pathProblem(entry.path);

    if (problem !== null) refuse(problem[0], entry.name, `${entry.name} ${problem[1]}.`);

    const key = folded(entry.path);
    const other = seen.get(key);

    if (other !== undefined) {
      if (other.name === entry.name) refuse('duplicate', entry.name, `${entry.name} is in the zip twice.`);
      if (other.dir !== entry.dir) refuse('prefix-conflict', entry.name, `${other.name} and ${entry.name} make ${entry.path} both a file and a folder.`);
      refuse('case-collision', entry.name, `${other.name} and ${entry.name} are the same path on Windows and macOS.`);
    }

    seen.set(key, entry);

    const parts = entry.path.split('/');

    for (let length = 1; length < parts.length; length++) {
      const folder = parts.slice(0, length).join('/');

      if (!folders.has(folded(folder))) folders.set(folded(folder), { folder, under: entry.name });
    }
  }

  for (const entry of entries) {
    const folder = folders.get(folded(entry.path));

    if (!entry.dir && folder !== undefined) refuse('prefix-conflict', entry.name, `${entry.name} is a file, and ${folder.under} puts it in a folder of that name.`);
  }

  return folders;
}

/** Each entry's bytes, inflated with the output counted against the limit as it is made, and checked against its size and CRC. */
function inflate(zip, entries, end, limits) {
  let output = 0;

  for (const entry of entries) {
    const at = entry.local;

    if (at + 30 > end.offset || zip.readUInt32LE(at) !== 0x04034b50) refuse('format', entry.name, `${entry.name}'s local header is damaged.`);

    const nameLength = zip.readUInt16LE(at + 26);
    const start = at + 30 + nameLength + zip.readUInt16LE(at + 28);
    const stop = start + entry.compressed;

    if (!zip.subarray(at + 30, at + 30 + nameLength).equals(entry.nameBytes)) refuse('format', entry.name, `${entry.name} has another name in its local header.`);
    if (zip.readUInt16LE(at + 8) !== entry.method) refuse('format', entry.name, `${entry.name} has another method in its local header.`);
    if (stop > end.offset) refuse('format', entry.name, `${entry.name}'s data runs past the entries.`);

    if (entry.dir) {
      if (entry.size !== 0 || entry.compressed > (entry.method === 8 ? 2 : 0)) refuse('format', entry.name, `${entry.name} is a folder with data.`);
      entry.data = null;
      continue;
    }

    const left = limits.outputBytes - output;
    let data;

    if (entry.method === 0) {
      if (entry.compressed > left) refuse('output', entry.name, `The zip unpacks to more than ${limits.outputBytes} bytes, at ${entry.name}.`);
      data = zip.subarray(start, stop);
    } else {
      try {
        data = inflateRawSync(zip.subarray(start, stop), { maxOutputLength: Math.max(1, left) });
      } catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') refuse('output', entry.name, `The zip unpacks to more than ${limits.outputBytes} bytes, at ${entry.name}.`);
        refuse('format', entry.name, `${entry.name} does not inflate: ${error.message}`);
      }

      if (data.length > left) refuse('output', entry.name, `The zip unpacks to more than ${limits.outputBytes} bytes, at ${entry.name}.`);
    }

    output += data.length;
    if (data.length !== entry.size) refuse('format', entry.name, `${entry.name} unpacks to ${data.length} bytes, not the ${entry.size} the zip records.`);
    if (crc32(data) !== entry.crc) refuse('format', entry.name, `${entry.name} fails its CRC check.`);
    entry.data = data;
  }
}

/** The entry a manifest path names, relative to the root with `/`, or null. */
function named(path) {
  if (typeof path !== 'string' || path === '' || path.startsWith('/') || path.includes('\\')) return null;

  const parts = [];

  for (const part of path.split('/')) {
    if (part === '..') return null;
    if (part !== '' && part !== '.') parts.push(part);
  }

  return parts.join('/');
}

/** The `type` of the package.json nearest `path` in the archive, as Node reads it for a .js file; null without one. */
function packageType(files, path) {
  for (let parts = path.split('/').slice(0, -1); ; parts = parts.slice(0, -1)) {
    const scope = files.get([...parts, 'package.json'].join('/'));

    if (scope !== undefined) {
      try {
        return JSON.parse(new TextDecoder().decode(scope.data))?.type ?? null;
      } catch {
        return null;
      }
    }

    if (parts.length === 0) return null;
  }
}

/** The manifest, read as data, with `server`, `ui` and `app.entry` resolving to the archive's own files and folder. */
function readManifest(entries, folders) {
  const files = new Map(entries.filter((entry) => !entry.dir).map((entry) => [entry.path, entry]));
  const isFolder = (path) => path !== null && (entries.some((entry) => entry.dir && entry.path === path) || [...folders.values()].some((one) => one.folder === path));
  const file = files.get(MANIFEST);
  let manifest;

  if (file === undefined) refuse('manifest', null, `The zip has no ${MANIFEST} at its root.`);

  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.data));
  } catch (error) {
    refuse('manifest', MANIFEST, `${MANIFEST} is not valid JSON: ${error.message}`);
  }

  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) refuse('manifest', MANIFEST, `${MANIFEST} is not a JSON object.`);

  if (manifest.server !== undefined) {
    const server = named(manifest.server);

    if (server === null || !files.has(server)) refuse('manifest', MANIFEST, `${MANIFEST}'s server, ${JSON.stringify(manifest.server)}, is not a file in the zip.`);
    if (!/\.m?js$/.test(server)) refuse('manifest', MANIFEST, `${MANIFEST}'s server, ${server}, must be a .mjs or .js file.`);
    if (server.endsWith('.js') && packageType(files, server) !== 'module') refuse('manifest', MANIFEST, `${MANIFEST}'s server, ${server}, runs as CommonJS; name it .mjs, or put "type": "module" in the package.json nearest it.`);
  }

  if (manifest.ui !== undefined && !isFolder(named(manifest.ui))) refuse('manifest', MANIFEST, `${MANIFEST}'s ui, ${JSON.stringify(manifest.ui)}, is not a folder in the zip.`);

  if (manifest.app !== undefined) {
    const entry = named(manifest.app?.entry);

    if (entry === null || !files.has(entry)) refuse('manifest', MANIFEST, `${MANIFEST}'s app entry, ${JSON.stringify(manifest.app?.entry)}, is not a file in the zip.`);
  }

  return manifest;
}

/**
 * Reads a plugin archive's bytes under the contract: its files and folders with their bytes, and its manifest; or throws an ArchiveError
 * naming the rule and the entry. `limits` replaces {@link LIMITS}' values it names.
 */
export function readArchive(zip, limits = LIMITS) {
  const limit = { ...LIMITS, ...limits };

  if (zip.length > limit.zipBytes) refuse('size', null, `The zip is ${zip.length} bytes; the limit is ${limit.zipBytes}.`);

  const end = endRecord(zip);
  const entries = centralEntries(zip, end, limit);
  const folders = checkPaths(entries);

  inflate(zip, entries, end, limit);

  return {
    entries: entries.map((entry) => ({ path: entry.path, dir: entry.dir, data: entry.data })),
    manifest: readManifest(entries, folders),
  };
}

/**
 * Extracts the plugin archive at `file` into `folder`, which must not exist and is made for this one extraction, under an existing parent.
 * Every rule is checked before the first write, and a failure while writing deletes the folder. Answers the manifest and each file's path
 * and size.
 */
export function extractArchive(file, folder, limits = LIMITS) {
  const limit = { ...LIMITS, ...limits };

  if (statSync(file).size > limit.zipBytes) refuse('size', null, `The zip is ${statSync(file).size} bytes; the limit is ${limit.zipBytes}.`);

  const { entries, manifest } = readArchive(readFileSync(file), limit);

  mkdirSync(folder);

  try {
    for (const entry of entries) {
      const target = join(folder, ...entry.path.split('/'));

      if (entry.dir) {
        mkdirSync(target, { recursive: true });
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, entry.data, { flag: 'wx' });
      }
    }
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }

  return { manifest, files: entries.filter((entry) => !entry.dir).map((entry) => ({ path: entry.path, size: entry.data.length })) };
}
