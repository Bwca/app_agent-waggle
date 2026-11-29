/**
 * @fileoverview The smallest tar.gz writer and reader a backup needs (plain
 * ustar, regular files only), so backups need no dependency and no `tar`
 * binary on any platform. Entries are streamed, never held whole in memory:
 * a Claude session file can be a few hundred MB.
 */

import { createReadStream, createWriteStream, openSync, readSync, closeSync, fstatSync } from 'fs';
import { pipeline } from 'stream/promises';
import { createGzip, createGunzip } from 'zlib';

const BLOCK = 512;

/**
 * @typedef {Object} TarEntry
 * @property {string} name - Path inside the archive, at most 99 bytes.
 * @property {Buffer} [data] - The entry's content, or:
 * @property {string} [file] - A file to copy it from, and
 * @property {number} [size] - how many of its bytes to copy (a session file
 *   can grow while it's read, and the header has to say the size up front).
 */

/**
 * @param {string} name
 * @param {number} size
 * @returns {Buffer}
 */
function header(name, size) {
  const block = Buffer.alloc(BLOCK);
  const nameBytes = Buffer.from(name, 'utf8');
  if (nameBytes.length > 99) throw new Error(`tar entry name too long: ${name}`);
  nameBytes.copy(block, 0);
  block.write('0000644\0', 100, 'ascii');
  block.write('0000000\0', 108, 'ascii');
  block.write('0000000\0', 116, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  block.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
  block.write('        ', 148, 'ascii');
  block.write('0', 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

/**
 * @param {number} size
 * @returns {Buffer}
 */
function padding(size) {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

/**
 * Writes a gzipped tar archive of the given entries.
 * @param {string} outPath
 * @param {TarEntry[]} entries
 * @returns {Promise<void>}
 */
export async function writeTarGz(outPath, entries) {
  async function* blocks() {
    for (const entry of entries) {
      if (entry.data) {
        yield header(entry.name, entry.data.length);
        yield entry.data;
        yield padding(entry.data.length);
      } else {
        const size = entry.size ?? 0;
        yield header(entry.name, size);
        if (size > 0) yield* createReadStream(entry.file, { start: 0, end: size - 1 });
        yield padding(size);
      }
    }
    yield Buffer.alloc(BLOCK * 2);
  }
  await pipeline(blocks, createGzip(), createWriteStream(outPath));
}

/**
 * Unpacks the gzip layer of an archive into a plain tar file, so its
 * entries can then be read by offset.
 * @param {string} gzPath
 * @param {string} tarPath
 * @returns {Promise<void>}
 */
export async function gunzipTo(gzPath, tarPath) {
  await pipeline(createReadStream(gzPath), createGunzip(), createWriteStream(tarPath));
}

/**
 * @typedef {Object} TarIndexEntry
 * @property {string} name
 * @property {number} offset - Where its content starts in the tar file.
 * @property {number} size
 */

/**
 * Lists a plain tar file's regular-file entries.
 * @param {string} tarPath
 * @returns {Map<string, TarIndexEntry>}
 */
export function indexTar(tarPath) {
  /** @type {Map<string, TarIndexEntry>} */
  const entries = new Map();
  const fd = openSync(tarPath, 'r');
  try {
    const total = fstatSync(fd).size;
    const block = Buffer.alloc(BLOCK);
    let offset = 0;
    while (offset + BLOCK <= total) {
      readSync(fd, block, 0, BLOCK, offset);
      if (block.every((b) => b === 0)) break;
      const name = block.toString('utf8', 0, 100).replace(/\0.*$/s, '');
      const prefix = block.toString('utf8', 345, 500).replace(/\0.*$/s, '');
      const size = parseInt(block.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
      const type = block.toString('ascii', 156, 157);
      if (!Number.isFinite(size) || size < 0) throw new Error('not a valid backup archive');
      offset += BLOCK;
      if (type === '0' || type === '\0') {
        const fullName = prefix ? `${prefix}/${name}` : name;
        entries.set(fullName, { name: fullName, offset, size });
      }
      offset += size + padding(size).length;
    }
  } finally {
    closeSync(fd);
  }
  return entries;
}

/**
 * Reads one entry whole, for the small ones (manifest, table rows).
 * @param {string} tarPath
 * @param {TarIndexEntry} entry
 * @returns {Buffer}
 */
export function readEntry(tarPath, entry) {
  const buffer = Buffer.alloc(entry.size);
  const fd = openSync(tarPath, 'r');
  try {
    readSync(fd, buffer, 0, entry.size, entry.offset);
  } finally {
    closeSync(fd);
  }
  return buffer;
}

/**
 * Copies one entry out to a new file, failing rather than overwriting one
 * that's already there.
 * @param {string} tarPath
 * @param {TarIndexEntry} entry
 * @param {string} destPath
 * @returns {Promise<void>}
 */
export async function extractEntry(tarPath, entry, destPath) {
  const source = entry.size > 0
    ? createReadStream(tarPath, { start: entry.offset, end: entry.offset + entry.size - 1 })
    : [];
  await pipeline(source, createWriteStream(destPath, { flags: 'wx' }));
}
