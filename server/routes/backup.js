/**
 * @fileoverview REST routes for backing up and restoring the app's data
 * (services/backup.js). Mounted at /api/backup.
 */

import { Router } from 'express';
import { createBackup, restoreBackup, saveUpload, BackupError } from '../services/backup.js';
import { t } from '../i18n/t.js';
import { logger } from '../logger.js';

const log = logger.child({ component: 'backupRoutes' });

/**
 * @param {import('ws').WebSocketServer} wss
 * @returns {import('express').Router}
 */
export default function createBackupRouter(wss) {
  const router = Router();

  /**
   * GET /api/backup/export
   * Downloads a backup of every chat, message, agent and setting, plus the
   * agents' CLI sessions where they can be found, as one .tar.gz.
   */
  router.get('/export', async (_req, res) => {
    let backup;
    try {
      backup = await createBackup();
    } catch (err) {
      log.error({ err }, 'backup failed');
      return res.status(500).json({ error: t('errors.backup.exportFailed', { message: err.message }) });
    }
    const date = new Date().toISOString().slice(0, 10);
    res.download(backup.file, `agentwaggle-backup-${date}.tar.gz`, () => { backup.cleanup(); });
  });

  /**
   * POST /api/backup/import
   * Body: the raw .tar.gz an export produced. Merges it in without
   * overwriting or deleting anything already here, and responds with a
   * RestoreSummary.
   */
  router.post('/import', async (req, res) => {
    const upload = await saveUpload(req);
    try {
      res.json(await restoreBackup(upload.file, wss));
    } catch (err) {
      if (err instanceof BackupError) return res.status(400).json({ error: t(`errors.backup.${err.code}`) });
      log.error({ err }, 'restore failed');
      res.status(500).json({ error: t('errors.backup.importFailed', { message: err.message }) });
    } finally {
      await upload.cleanup();
    }
  });

  return router;
}
