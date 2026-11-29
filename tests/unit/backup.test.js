/**
 * @fileoverview Tests backing up and restoring (server/services/backup.js,
 * server/services/tarball.js) against an in-memory database and a stand-in
 * Claude config directory.
 *
 * The chats and messages are what a backup must never lose: they're the
 * record of what was decided, even when an agent's session can't come back.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'agentwaggle-backup-test-'));
process.env.APP_DB_FILE = ':memory:';
process.env.APP_LOG_DIR = root;
process.env.APP_LOG_LEVEL = 'silent';
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');

/** @type {typeof import('../../server/store/db.js')} */
let db;
/** @type {typeof import('../../server/services/backup.js')} */
let backup;
/** @type {typeof import('../../server/services/tarball.js')} */
let tarball;

const fakeWss = { clients: new Set() };
const sessionDir = join(root, 'claude', 'projects', '-proj');

describe('tarball', () => {
  before(async () => {
    tarball = await import('../../server/services/tarball.js');
  });

  test('round-trips data and file entries of awkward sizes', async () => {
    const big = Buffer.alloc(1300, 'x');
    const filePath = join(root, 'source.bin');
    writeFileSync(filePath, Buffer.concat([Buffer.from('keep me'), Buffer.from(' and not this')]));
    const gz = join(root, 'a.tar.gz');
    await tarball.writeTarGz(gz, [
      { name: 'empty', data: Buffer.alloc(0) },
      { name: 'dir/big', data: big },
      { name: 'dir/file', file: filePath, size: 7 },
      { name: 'ünïcode.md', data: Buffer.from('é') },
    ]);
    const tar = join(root, 'a.tar');
    await tarball.gunzipTo(gz, tar);
    const index = tarball.indexTar(tar);
    assert.deepEqual([...index.keys()], ['empty', 'dir/big', 'dir/file', 'ünïcode.md']);
    assert.equal(tarball.readEntry(tar, index.get('empty')).length, 0);
    assert.deepEqual(tarball.readEntry(tar, index.get('dir/big')), big);
    assert.equal(tarball.readEntry(tar, index.get('ünïcode.md')).toString(), 'é');

    const out = join(root, 'extracted');
    await tarball.extractEntry(tar, index.get('dir/file'), out);
    assert.equal(readFileSync(out, 'utf8'), 'keep me', 'only the size the header promised');
    await assert.rejects(tarball.extractEntry(tar, index.get('dir/file'), out), /EEXIST/, 'never overwrites');
  });
});

describe('backup and restore', () => {
  before(async () => {
    db = await import('../../server/store/db.js');
    await db.loadDb();
    backup = await import('../../server/services/backup.js');
  });

  test('brings back chats, messages and sessions, forgetting sessions that are gone', async () => {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'ses-ada.jsonl'), '{"type":"user"}\n');
    await db.createAgent({ id: 'ada', name: 'Ada', color: '#fff', workingDir: '/proj', resumeId: 'ses-ada' });
    await db.createAgent({ id: 'bo', name: 'Bo', color: '#fff', workingDir: '/proj', resumeId: 'ses-gone' });
    await db.createChat({ id: 'c1', name: 'Decisions / 2026', memberAgentIds: ['ada', 'bo'] });
    await db.addMessage({ id: 'm1', chatId: 'c1', role: 'user', agentId: null, authorName: 'You', content: 'Use SQLite?', attachments: [{ id: 'a', type: 'text', name: 'notes.txt', data: 'x' }], toolCalls: [], createdAt: '2026-01-01T00:00:00.000Z' });
    await db.addMessage({ id: 'm2', chatId: 'c1', role: 'agent', agentId: 'ada', authorName: 'Ada', content: 'Yes, node:sqlite.', attachments: [], toolCalls: [], createdAt: '2026-01-01T00:00:01.000Z' });
    await db.createScheduledMessage({ id: 's-old', chatId: 'c1', content: '@Ada ping', attachments: [], sendAt: '2020-01-01T00:00:00.000Z' });

    const made = await backup.createBackup();
    const archive = join(root, 'backup.tar.gz');
    writeFileSync(archive, readFileSync(made.file));
    await made.cleanup();

    // The reinstall: no database rows, no session files.
    await db.resetAll();
    rmSync(join(root, 'claude'), { recursive: true, force: true });

    const summary = await backup.restoreBackup(archive, fakeWss);
    assert.equal(summary.tables.chats.added, 1);
    assert.equal(summary.tables.messages.added, 2);
    assert.equal(summary.tables.agents.added, 2);
    assert.equal(summary.sessionsRestored, 1);
    assert.equal(summary.sessionsLost, 1);
    assert.equal(summary.overdueScheduledDropped, 1);

    assert.deepEqual(db.getMessages('c1').map((m) => m.content), ['Use SQLite?', 'Yes, node:sqlite.']);
    assert.deepEqual(db.getChat('c1').memberAgentIds.sort(), ['ada', 'bo']);
    assert.equal(readFileSync(join(sessionDir, 'ses-ada.jsonl'), 'utf8'), '{"type":"user"}\n');
    assert.equal(db.getAgent('ada').resumeId, 'ses-ada');
    const bo = db.getAgent('bo');
    assert.equal(bo.resumeId, undefined, 'a session that is gone is forgotten');
    assert.ok(bo.contextResetAt, 'so its next turn introduces it again');
    assert.equal(db.getAllScheduledMessages().length, 0);

    const again = await backup.restoreBackup(archive, fakeWss);
    assert.equal(again.tables.messages.added, 0, 'a second import changes nothing');
    assert.equal(again.tables.messages.skipped, 2);
  });

  test('never overwrites what is already here', async () => {
    const made = await backup.createBackup();
    await db.updateAgent('ada', { name: 'Ada (renamed since)' });
    await backup.restoreBackup(made.file, fakeWss);
    await made.cleanup();
    assert.equal(db.getAgent('ada').name, 'Ada (renamed since)');
  });

  test('refuses a file that is not a backup', async () => {
    const junk = join(root, 'junk.tar.gz');
    writeFileSync(junk, 'not gzip');
    await assert.rejects(backup.restoreBackup(junk, fakeWss), (err) => err instanceof backup.BackupError && err.code === 'notArchive');
  });

  test('renders a readable transcript', () => {
    const text = backup.renderTranscript(
      { name: 'Plans', created_at: '2026-01-01' },
      [
        { role: 'user', author_name: 'You', content: 'Ship it?', attachments: '[{"name":"spec.md"}]', created_at: 't1' },
        { role: 'agent', author_name: 'Ada', content: 'Shipped.', attachments: '[]', created_at: 't2' },
        { role: 'agent', author_name: 'Ada', content: '➕ Bo joined', is_system_note: 1, attachments: '[]', created_at: 't3' },
      ],
      'Wk',
    );
    assert.match(text, /^# Plans/);
    assert.match(text, /## Wk · t1\n\nShip it\?\n\n> 📎 spec.md/);
    assert.match(text, /## Ada · t2\n\nShipped\./);
    assert.match(text, /\*t3 — ➕ Bo joined\*/);
    assert.ok(!existsSync(join(root, 'nothing')));
  });
});
