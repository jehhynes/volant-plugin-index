// Writes the zips of the archive cases (cases.mjs), with each field a case needs to get wrong set by hand. Dependency-free, like archive.mjs.
import { crc32, deflateRawSync } from 'node:zlib';

/**
 * A zip of `entries`, each `{ name, data?, method?, mode?, dos?, utf8?, size?, localName?, flags?, extra? }`: `name` text or bytes, a name
 * ending in / a folder; `method` 0 or 8 (8 by default for a file); `mode` a Unix mode, which marks the entry made on Unix unless `host` names another creator; `dos` DOS attributes;
 * `size` the uncompressed size to record in place of the real one; `localName` another name for the local header.
 */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = typeof entry.name === 'string' ? Buffer.from(entry.name, 'utf8') : Buffer.from(entry.name);
    const localName = entry.localName === undefined ? name : Buffer.from(entry.localName, 'utf8');
    const data = Buffer.from(entry.data ?? '');
    const method = entry.method ?? (data.length === 0 ? 0 : 8);
    const body = method === 8 ? deflateRawSync(data) : data;
    const ascii = name.every((byte) => byte < 0x80);
    const flags = (entry.flags ?? 0) | ((entry.utf8 ?? !ascii) && typeof entry.name === 'string' ? 0x800 : 0);
    const size = entry.size ?? data.length;
    const extra = Buffer.from(entry.extra ?? []);
    const host = entry.host ?? (entry.mode !== undefined ? 3 : 0);
    const fixed = (signature, length) => {
      const header = Buffer.alloc(length);

      header.writeUInt32LE(signature, 0);
      return header;
    };
    const local = fixed(0x04034b50, 30);

    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.length, 26);
    locals.push(local, localName, body);

    const central = fixed(0x02014b50, 46);

    central.writeUInt16LE((host << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE((((entry.mode ?? 0) << 16) | (entry.dos ?? 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name, extra);
    offset += local.length + localName.length + body.length;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);

  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, directory, end]);
}
