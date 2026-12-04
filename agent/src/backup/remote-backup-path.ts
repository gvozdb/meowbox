import * as path from 'node:path';

// Archive names produced by BackupExecutor (site, server-path and panel-data
// backups): `<name>_<scope>_<timestamp>[_<id>].tar.gz`.
const ARCHIVE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/;

function canonicalRemotePath(value: string, label: string): string {
  const raw = String(value ?? '').trim().replace(/^disk:/, '');
  if (!raw.startsWith('/') || /[\u0000-\u001f\\]/.test(raw)) {
    throw new Error(`${label} must be an absolute path`);
  }
  if (raw.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error(`${label} must not contain relative segments`);
  }
  const normalized = path.posix.normalize(raw).replace(/\/+$/, '');
  return normalized || '/';
}

/**
 * Remote deletions are irreversible, so they are limited to a single archive
 * file directly inside the backup folder configured for the storage. Anything
 * else (the folder itself, the storage root, nested paths, foreign files) is
 * refused before a request is sent.
 */
export function assertRemoteBackupArchive(remotePath: string, backupFolder: string): string {
  const folder = canonicalRemotePath(backupFolder, 'Backup folder');
  if (folder === '/') {
    throw new Error('Refusing to delete from the storage root: configure a dedicated backup folder');
  }
  const file = canonicalRemotePath(remotePath, 'Backup path');
  if (path.posix.dirname(file) !== folder) {
    throw new Error(`Refusing to delete outside the backup folder ${folder}`);
  }
  if (!ARCHIVE_NAME.test(path.posix.basename(file))) {
    throw new Error('Refusing to delete a file that is not a Meowbox backup archive');
  }
  return file;
}
