'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const BACKUPS = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-backups-'));
process.env.BACKUP_LOCAL_PATH = BACKUPS;
const { BackupExecutor } = require('../src/backup/backup.executor');

test.after(() => fs.rmSync(BACKUPS, { recursive: true, force: true }));

function failingUpload(t, keepLocalCopy) {
  const executor = new BackupExecutor();
  t.mock.method(executor, 'createArchive', async (archivePath) => {
    fs.writeFileSync(archivePath, 'archive');
  });
  t.mock.method(executor, 'uploadToYandexDisk', async () => {
    throw new Error('Upload response timeout');
  });
  return executor.execute({
    backupId: '5287f16a-3eed-4dba-862a-76ee0e845903',
    siteId: 'site',
    siteName: 'demo',
    rootPath: BACKUPS,
    type: 'FILES_ONLY',
    storageType: 'YANDEX_DISK',
    excludePaths: [],
    storageConfig: { oauthToken: 'x', remotePath: '/Backups/demo' },
    keepLocalCopy,
  }, () => {});
}

const archives = () => fs.readdirSync(BACKUPS).filter((f) => f.endsWith('.tar.gz'));

test('a failed cloud upload removes the local archive', async (t) => {
  const result = await failingUpload(t, false);
  assert.equal(result.success, false);
  assert.match(result.error, /Upload response timeout/);
  assert.deepEqual(archives(), []);
});

test('a failed cloud upload keeps the archive when a local copy is requested', async (t) => {
  const result = await failingUpload(t, true);
  assert.equal(result.success, false);
  assert.equal(archives().length, 1);
  for (const f of archives()) fs.unlinkSync(path.join(BACKUPS, f));
});
