/**
 * @fileoverview Backing up and restoring the app's data as one `.tar.gz`, so
 * it can survive an OS reinstall (or a lost `store/data.sqlite3`).
 *
 * The chats and their messages are what has to survive: even when an
 * agent's CLI session can't be brought back, the history is the record of
 * what was decided. So the archive holds them twice, as raw table rows an
 * import merges back in (`tables/<table>.jsonl`) and as one readable
 * Markdown transcript per chat (`transcripts/`) that needs no app to read.
 * Each agent's CLI session goes along too where its provider says where it
 * lives (`sessions/<agentId>.jsonl`, see AgentProvider.sessionStore), as a
 * best effort: an agent whose session doesn't come back starts a fresh one,
 * introduced to its chat from the history as after a "/clear".
 *
 * Paths aren't rewritten: a restore assumes the same home directory and
 * project paths as the machine the backup came from.
 */

import { mkdtemp, rm, mkdir } from 'fs/promises';
import { createWriteStream, existsSync, statSync } from 'fs';
import { pipeline } from 'stream/promises';
import { homedir, tmpdir } from 'os';
import { dirname, join, resolve, sep, isAbsolute, basename } from 'path';
import { exportTables, importTables, forgetAgentSession, getAllScheduledMessages, getUserDisplayName, BACKUP_TABLES } from '../store/db.js';
import { getProvider, hasProvider } from './providers/index.js';
import { scheduleTimer } from './scheduler.js';
import { isScheduleRepeat, nextOccurrence } from '../public/scheduleRepeat.js';
import { writeTarGz, gunzipTo, indexTar, readEntry, extractEntry } from './tarball.js';
import { APP_VERSION } from '../public/appVersion.js';
import { logger } from '../logger.js';

const log = logger.child({ component: 'backup' });

export const BACKUP_FORMAT = 'agentwaggle-backup';
const FORMAT_VERSION = 1;

/**
 * @typedef {Object} BackupSession
 * @property {string} agentId
 * @property {string} provider
 * @property {string} resumeId
 * @property {string} entry - Its entry in the archive.
 * @property {string} path - Where it lived, relative to the provider's
 *   sessionStore root.
 */

/**
 * @typedef {Object} BackupManifest
 * @property {string} format - Always BACKUP_FORMAT.
 * @property {number} formatVersion
 * @property {string} appVersion
 * @property {string} exportedAt
 * @property {string} homeDir - The home directory it was made under.
 * @property {BackupSession[]} sessions
 * @property {string[]} missingSessions - Agents with a session that
 *   couldn't be found to include.
 */

/**
 * A Markdown transcript of one chat, for reading without the app.
 * @param {object} chat - Raw `chats` row
 * @param {object[]} messages - Its raw `messages` rows, oldest first
 * @param {string} userName
 * @returns {string}
 */
export function renderTranscript(chat, messages, userName) {
  const lines = [`# ${chat.name}`, '', `Created ${chat.created_at}`, ''];
  for (const m of messages) {
    if (m.is_system_note) {
      lines.push(`*${m.created_at} — ${m.content}*`, '');
      continue;
    }
    const author = m.role === 'user' ? userName : m.author_name;
    lines.push(`## ${author} · ${m.created_at}`, '', m.content, '');
    let attachments = [];
    try { attachments = JSON.parse(m.attachments || '[]'); } catch { /* unreadable: leave it out */ }
    for (const a of attachments) lines.push(`> 📎 ${a.name ?? a.type}`);
    if (attachments.length) lines.push('');
  }
  return lines.join('\n');
}

/**
 * A name for a chat's transcript that's safe on every filesystem and short
 * enough for a tar header.
 * @param {object} chat
 * @returns {string}
 */
function transcriptName(chat) {
  const slug = String(chat.name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'chat';
  return `transcripts/${slug}-${String(chat.id).slice(0, 8)}.md`;
}

/**
 * @param {object[]} rows
 * @returns {Buffer}
 */
function jsonl(rows) {
  return Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'), 'utf8');
}

/**
 * Writes a backup of everything to a new temporary file.
 * @returns {Promise<{ file: string, cleanup: () => Promise<void> }>}
 */
export async function createBackup() {
  const tables = exportTables();
  /** @type {import('./tarball.js').TarEntry[]} */
  const entries = [];
  /** @type {BackupSession[]} */
  const sessions = [];
  const missingSessions = [];

  for (const agent of tables.agents) {
    if (!agent.resume_id || !hasProvider(agent.provider)) continue;
    const store = getProvider(agent.provider).sessionStore;
    if (!store) continue;
    const path = store.find(agent.resume_id);
    if (!path) { missingSessions.push(agent.id); continue; }
    const file = join(store.root(), path);
    const entry = `sessions/${agent.id}.jsonl`;
    entries.push({ name: entry, file, size: statSync(file).size });
    sessions.push({ agentId: agent.id, provider: agent.provider, resumeId: agent.resume_id, entry, path });
  }

  /** @type {BackupManifest} */
  const manifest = {
    format: BACKUP_FORMAT,
    formatVersion: FORMAT_VERSION,
    appVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    homeDir: homedir(),
    sessions,
    missingSessions,
  };

  const userName = getUserDisplayName();
  const byChat = new Map();
  for (const m of tables.messages) {
    if (!byChat.has(m.chat_id)) byChat.set(m.chat_id, []);
    byChat.get(m.chat_id).push(m);
  }
  const transcripts = tables.chats.map((chat) => {
    const messages = (byChat.get(chat.id) ?? []).sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    return { name: transcriptName(chat), data: Buffer.from(renderTranscript(chat, messages, userName), 'utf8') };
  });

  const dir = await mkdtemp(join(tmpdir(), 'agentwaggle-backup-'));
  const file = join(dir, 'backup.tar.gz');
  try {
    await writeTarGz(file, [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      ...BACKUP_TABLES.map((table) => ({ name: `tables/${table}.jsonl`, data: jsonl(tables[table]) })),
      ...transcripts,
      ...entries,
    ]);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  log.info({ chats: tables.chats.length, messages: tables.messages.length, sessions: sessions.length, missingSessions: missingSessions.length }, 'backup created');
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/**
 * @typedef {Object} RestoreSummary
 * @property {Record<string, { added: number, skipped: number }>} tables
 * @property {number} sessionsRestored - Session files put back.
 * @property {number} sessionsPresent - Already there, left as they were.
 * @property {number} sessionsLost - Restored agents starting a fresh session.
 * @property {number} overdueScheduledDropped - One-off scheduled messages
 *   whose time had passed, left out rather than fired all at once. A
 *   recurring one is kept, moved on to its next occurrence.
 */

/**
 * Whether `child` resolves to somewhere inside `root`.
 * @param {string} root
 * @param {string} child
 * @returns {boolean}
 */
function isInside(root, child) {
  const full = resolve(root, child);
  return full.startsWith(resolve(root) + sep);
}

/**
 * Merges a backup into this install (see importTables: nothing already
 * here is overwritten or deleted, so it's safe to run on a live install
 * and to run twice) and puts back the session files of the agents it adds.
 * @param {string} gzPath - The uploaded archive.
 * @param {import('ws').WebSocketServer} wss - To arm restored scheduled messages.
 * @returns {Promise<RestoreSummary>}
 */
export async function restoreBackup(gzPath, wss) {
  const dir = await mkdtemp(join(tmpdir(), 'agentwaggle-restore-'));
  try {
    const tarPath = join(dir, 'backup.tar');
    try {
      await gunzipTo(gzPath, tarPath);
    } catch {
      throw new BackupError('notArchive');
    }
    const index = indexTar(tarPath);
    const manifestEntry = index.get('manifest.json');
    if (!manifestEntry) throw new BackupError('notArchive');
    /** @type {BackupManifest} */
    let manifest;
    try {
      manifest = JSON.parse(readEntry(tarPath, manifestEntry).toString('utf8'));
    } catch {
      throw new BackupError('notArchive');
    }
    if (manifest?.format !== BACKUP_FORMAT) throw new BackupError('notArchive');
    if (manifest.formatVersion > FORMAT_VERSION) throw new BackupError('tooNew');

    /** @type {Record<string, object[]>} */
    const tables = {};
    for (const table of BACKUP_TABLES) {
      const entry = index.get(`tables/${table}.jsonl`);
      const text = entry ? readEntry(tarPath, entry).toString('utf8') : '';
      tables[table] = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    }

    const now = Date.now();
    const scheduled = tables.scheduled_messages.map((s) => {
      // A recurring message isn't over once its time passes: it resumes
      // at its next occurrence rather than firing for the ones missed.
      const sendAtMs = new Date(s.send_at).getTime();
      if (!isScheduleRepeat(s.repeat_every) || sendAtMs > now) return s;
      return { ...s, send_at: new Date(nextOccurrence(sendAtMs, s.repeat_every, now)).toISOString() };
    });
    tables.scheduled_messages = scheduled.filter((s) => new Date(s.send_at).getTime() > now);
    const overdueScheduledDropped = scheduled.length - tables.scheduled_messages.length;

    const existingAgents = new Set(exportTables().agents.map((a) => a.id));
    const existingScheduled = new Set(getAllScheduledMessages().map((s) => s.id));
    const counts = importTables(tables);

    let sessionsRestored = 0;
    let sessionsPresent = 0;
    for (const session of Array.isArray(manifest.sessions) ? manifest.sessions : []) {
      if (existingAgents.has(session.agentId) || !hasProvider(session.provider)) continue;
      const store = getProvider(session.provider).sessionStore;
      const entry = index.get(session.entry);
      if (!store || !entry || typeof session.path !== 'string' || isAbsolute(session.path)
        || !isInside(store.root(), session.path) || basename(session.path) !== `${session.resumeId}.jsonl`) continue;
      const dest = resolve(store.root(), session.path);
      if (existsSync(dest)) { sessionsPresent += 1; continue; }
      await mkdir(dirname(dest), { recursive: true });
      await extractEntry(tarPath, entry, dest);
      sessionsRestored += 1;
    }

    // An added agent whose session still isn't there would fail to resume
    // (or, for a provider that can't say, can't be trusted to): it starts a
    // fresh session and gets introduced from the history instead.
    let sessionsLost = 0;
    for (const agent of tables.agents) {
      if (existingAgents.has(agent.id) || !agent.resume_id) continue;
      const store = hasProvider(agent.provider) ? getProvider(agent.provider).sessionStore : undefined;
      if (store && store.find(agent.resume_id)) continue;
      forgetAgentSession(agent.id);
      sessionsLost += 1;
    }

    for (const row of getAllScheduledMessages()) {
      if (!existingScheduled.has(row.id)) scheduleTimer(row, wss);
    }

    log.info({ tables: counts, sessionsRestored, sessionsPresent, sessionsLost, overdueScheduledDropped, from: manifest.appVersion }, 'backup restored');
    return { tables: counts, sessionsRestored, sessionsPresent, sessionsLost, overdueScheduledDropped };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A backup that can't be restored, with an i18n key under `errors.backup.` */
export class BackupError extends Error {
  /** @param {'notArchive' | 'tooNew'} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/**
 * Saves an upload to a temporary file.
 * @param {import('stream').Readable} stream
 * @returns {Promise<{ file: string, cleanup: () => Promise<void> }>}
 */
export async function saveUpload(stream) {
  const dir = await mkdtemp(join(tmpdir(), 'agentwaggle-upload-'));
  const file = join(dir, 'upload.tar.gz');
  await pipeline(stream, createWriteStream(file));
  return { file, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
