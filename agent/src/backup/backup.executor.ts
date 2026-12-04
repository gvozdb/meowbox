import { CommandExecutor } from '../command-executor';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import {
  BACKUP_LOCAL_PATH,
  BACKUP_HOSTS,
  isUnderAllowedSiteRoot,
} from '../config';
import { dumpDatabaseToFile, pgRestoreFromFile } from './db-dump';
import {
  assertSiteBackupId,
  removeSiteBackupManifest,
  writeSiteBackupManifest,
} from './site-manifest-file';
import { normalizeRestoreIncludePaths } from '@meowbox/shared';
import { deleteYandexDiskBackup } from './yandex-disk-delete';
import { assertRemoteBackupArchive } from './remote-backup-path';
import {
  moveYandexDiskFile,
  removeYandexDiskStagingFile,
  waitForYandexDiskFile,
  yandexDiskStagingPath,
} from './yandex-disk-upload';

interface BackupParams {
  backupId: string;
  siteId: string;
  siteName: string;
  rootPath: string;
  type: 'FULL' | 'DIFFERENTIAL' | 'FILES_ONLY' | 'DB_ONLY';
  storageType: 'LOCAL' | 'S3' | 'YANDEX_DISK' | 'CLOUD_MAIL_RU';
  excludePaths: string[];
  storageConfig: Record<string, string>;
  databases?: Array<{ name: string; sourceName?: string; type: string }>;
  baseTimestamp?: string;
  excludeTableData?: string[];
  keepLocalCopy?: boolean;
  manifest?: string;
}

interface BackupResult {
  success: boolean;
  filePath: string;
  sizeBytes: number;
  error?: string;
}

type ProgressFn = (percent: number) => void;

// Единый источник истины для локального бэкап-хранилища — config.ts.
// `BACKUP_DIR` сохранён как alias, чтобы не переписывать десятки обращений.
const BACKUP_DIR = BACKUP_LOCAL_PATH;

// Имя БД попадает в argv `mysql -u root <db.name>` и в путь к dump-файлу.
// Допускаем только идентификаторы — буквы/цифры/`_`, начинаются с буквы.
// MySQL/MariaDB технически разрешают больше (через backticks), но имена
// сайтов в Meowbox всегда укладываются в ASCII-snake_case.
const RE_DB_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
function assertDbName(name: string): void {
  if (typeof name !== 'string' || !RE_DB_NAME.test(name)) {
    throw new Error(`Invalid database name: ${String(name).slice(0, 64)}`);
  }
}

/**
 * Executes backups: files (tar), databases (mysqldump/pg_dump),
 * then uploads to configured storage (local, Yandex Disk, Cloud Mail.ru).
 */
export class BackupExecutor {
  private executor: CommandExecutor;

  constructor() {
    this.executor = new CommandExecutor();
  }

  async execute(params: BackupParams, onProgress: ProgressFn): Promise<BackupResult> {
    const tempFiles: string[] = [];
    let manifestPath: string | null = null;
    // A failed run must not leave a multi-gigabyte archive behind.
    let unfinishedArchive: string | null = null;
    try {
      assertSiteBackupId(params.backupId);
      // Ensure backup dir exists
      await this.executor.execute('mkdir', ['-p', BACKUP_DIR]);

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const typeLabel = params.type === 'DIFFERENTIAL' ? 'diff' : params.type.toLowerCase();
      const archiveName =
        `${params.siteName}_${typeLabel}_${timestamp}_${params.backupId.slice(0, 8)}.tar.gz`;
      const archivePath = path.join(BACKUP_DIR, archiveName);
      unfinishedArchive = archivePath;

      onProgress(5);

      manifestPath = writeSiteBackupManifest(params.backupId, params.manifest);
      if (manifestPath) tempFiles.push(manifestPath);

      // Step 1: Dump databases if needed
      if (params.type !== 'FILES_ONLY' && params.databases?.length) {
        for (const db of params.databases) {
          assertDbName(db.name);
          const dumpPath = path.join(
            BACKUP_DIR,
            `${params.backupId}-${db.name}.sql`,
          );
          await this.dumpDatabase(db.name, db.type, dumpPath, params.excludeTableData);
          tempFiles.push(dumpPath);
        }
      }

      onProgress(30);

      // Step 2: Create tar archive
      const newerThan = params.type === 'DIFFERENTIAL' && params.baseTimestamp
        ? params.baseTimestamp : undefined;

      if (params.type === 'DB_ONLY') {
        // Only databases — archive the SQL dumps
        if (tempFiles.length) {
          await this.createArchive(archivePath, tempFiles, BACKUP_DIR, []);
          await this.verifyArchiveMembers(
            archivePath,
            tempFiles,
            BACKUP_DIR,
          );
        }
      } else {
        // User excludes apply only to the Site tree. Manifest and database
        // dumps are appended separately and cannot be excluded accidentally.
        await this.createArchive(
          archivePath,
          [params.rootPath],
          '/',
          params.excludePaths,
          newerThan,
          tempFiles,
        );
      }

      onProgress(60);

      // Verify archive exists
      if (!fs.existsSync(archivePath)) {
        return { success: false, filePath: '', sizeBytes: 0, error: 'Archive was not created' };
      }

      const stats = fs.statSync(archivePath);
      onProgress(70);

      // Step 3: Upload to storage
      let remotePath = archivePath;

      if (params.storageType === 'YANDEX_DISK') {
        remotePath = await this.uploadToYandexDisk(archivePath, archiveName, params.storageConfig);
        onProgress(95);
        if (!params.keepLocalCopy) {
          try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
        }
      } else if (params.storageType === 'CLOUD_MAIL_RU') {
        remotePath = await this.uploadToCloudMailRu(archivePath, archiveName, params.storageConfig);
        onProgress(95);
        if (!params.keepLocalCopy) {
          try { fs.unlinkSync(archivePath); } catch { /* ignore */ }
        }
      }

      onProgress(100);
      unfinishedArchive = null;

      return {
        success: true,
        filePath: remotePath,
        sizeBytes: Number(stats.size),
      };
    } catch (err: unknown) {
      if (unfinishedArchive && !params.keepLocalCopy) {
        try { fs.unlinkSync(unfinishedArchive); } catch { /* ignore */ }
      }
      return {
        success: false,
        filePath: '',
        sizeBytes: 0,
        error: (err as Error).message || 'Backup failed',
      };
    } finally {
      for (const file of tempFiles) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
      }
      removeSiteBackupManifest(manifestPath);
    }
  }

  /**
   * Бэкап произвольных путей (для SERVER_PATH / PANEL_DATA scope'ов).
   * Создаёт tar.gz с указанными путями, загружает в storage по типу.
   * Не дампит БД, не использует siteName.
   */
  async executePaths(
    params: {
      backupId: string;
      scope: 'SERVER_PATH' | 'PANEL_DATA';
      archiveName: string;
      paths: string[];
      excludePaths: string[];
      storageType: 'LOCAL' | 'S3' | 'YANDEX_DISK' | 'CLOUD_MAIL_RU';
      storageConfig: Record<string, string>;
    },
    onProgress: ProgressFn,
  ): Promise<BackupResult> {
    let unfinishedArchive: string | null = null;
    try {
      await this.executor.execute('mkdir', ['-p', BACKUP_DIR]);

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safeArchive = params.archiveName.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60);
      const archiveFileName = `${safeArchive}_${params.scope.toLowerCase()}_${timestamp}.tar.gz`;
      const archivePath = path.join(BACKUP_DIR, archiveFileName);
      unfinishedArchive = archivePath;

      onProgress(10);

      if (params.paths.length === 0) {
        return { success: false, filePath: '', sizeBytes: 0, error: 'Нет путей для архива' };
      }

      // tar базируется от `/` — пути в архиве сохраняют свою абсолютную структуру.
      await this.createArchive(archivePath, params.paths, '/', params.excludePaths);

      onProgress(60);

      if (!fs.existsSync(archivePath)) {
        return { success: false, filePath: '', sizeBytes: 0, error: 'Archive was not created' };
      }
      const stats = fs.statSync(archivePath);
      onProgress(70);

      let remotePath = archivePath;
      if (params.storageType === 'YANDEX_DISK') {
        remotePath = await this.uploadToYandexDisk(archivePath, archiveFileName, params.storageConfig);
        try { fs.unlinkSync(archivePath); } catch { /* */ }
      } else if (params.storageType === 'CLOUD_MAIL_RU') {
        remotePath = await this.uploadToCloudMailRu(archivePath, archiveFileName, params.storageConfig);
        try { fs.unlinkSync(archivePath); } catch { /* */ }
      }

      onProgress(100);
      unfinishedArchive = null;
      return { success: true, filePath: remotePath, sizeBytes: Number(stats.size) };
    } catch (err) {
      if (unfinishedArchive) {
        try { fs.unlinkSync(unfinishedArchive); } catch { /* ignore */ }
      }
      return {
        success: false,
        filePath: '',
        sizeBytes: 0,
        error: (err as Error).message || 'Backup failed',
      };
    }
  }

  async restore(
    params: {
      backupId: string;
      restoreId: string;
      siteId: string;
      siteName: string;
      rootPath: string;
      sourceRootPath?: string;
      filePath: string;
      storageType: string;
      storageConfig: Record<string, string>;
      cleanup?: boolean;
      databases?: Array<{ name: string; sourceName?: string; type: string }>;
      baseFilePath?: string;
      baseStorageType?: string;
      baseStorageConfig?: Record<string, string>;
      scope?: 'FILES_AND_DB' | 'FILES_ONLY' | 'DB_ONLY';
      includePaths?: string[];
    },
    onProgress: ProgressFn,
  ): Promise<{ success: boolean; error?: string }> {
    const scope = params.scope || 'FILES_AND_DB';
    const restoreFiles = scope === 'FILES_AND_DB' || scope === 'FILES_ONLY';
    const restoreDb = scope === 'FILES_AND_DB' || scope === 'DB_ONLY';
    const filesToClean: string[] = [];
    let tempDir: string | null = null;
    try {
      assertSiteBackupId(params.backupId);
      assertSiteBackupId(params.restoreId);
      const includePaths = normalizeRestoreIncludePaths(params.includePaths);
      const targetRoot = path.resolve(params.rootPath);
      if (
        !path.isAbsolute(params.rootPath) ||
        !isUnderAllowedSiteRoot(targetRoot) ||
        (fs.existsSync(targetRoot) &&
          !isUnderAllowedSiteRoot(fs.realpathSync(targetRoot)))
      ) {
        throw new Error('Restore target is outside allowed Site roots');
      }
      onProgress(5);

      const isDifferential = !!params.baseFilePath;

      // Download diff archive
      let localDiffPath = params.filePath;
      localDiffPath = await this.downloadIfRemote(
        params.filePath, params.storageType, params.storageConfig,
        `restore_diff_${params.backupId}_${params.restoreId}.tar.gz`,
      );
      if (localDiffPath !== params.filePath) filesToClean.push(localDiffPath);

      if (!fs.existsSync(localDiffPath)) {
        return { success: false, error: 'Backup file not found' };
      }

      // Download base archive for differential
      let localBasePath: string | undefined;
      if (isDifferential && params.baseFilePath) {
        localBasePath = await this.downloadIfRemote(
          params.baseFilePath,
          params.baseStorageType || params.storageType,
          params.baseStorageConfig || params.storageConfig,
          `restore_base_${params.backupId}_${params.restoreId}.tar.gz`,
        );
        if (localBasePath !== params.baseFilePath) filesToClean.push(localBasePath);

        if (!fs.existsSync(localBasePath)) {
          return { success: false, error: 'Base backup file not found (required for differential restore)' };
        }
      }

      onProgress(20);

      fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
      tempDir = fs.mkdtempSync(
        path.join(
          BACKUP_DIR,
          `restore-${params.backupId}-${params.restoreId}-`,
        ),
      );

      // Параметры tar для restore:
      //   --no-same-owner / --no-same-permissions — не доверяем uid/perms
      //     из архива (бэкап мог быть подменён на скомпрометированном S3).
      //   --no-overwrite-dir — не сменяем атрибуты уже существующих директорий.
      //   -P НЕ передаём — tar по умолчанию режет ведущий `/` и компоненты
      //     `..`, что и нужно.
      const TAR_RESTORE_FLAGS = ['--no-same-owner', '--no-same-permissions', '--no-overwrite-dir'];

      if (isDifferential && localBasePath) {
        // Step 1: Extract base (full) backup
        const r1 = await this.executor.execute('tar', ['-xzf', localBasePath, '-C', tempDir, ...TAR_RESTORE_FLAGS], { timeout: 600_000, allowFailure: true });
        if (r1.exitCode !== 0) {
          return { success: false, error: `Base extract failed: ${r1.stderr}` };
        }
        onProgress(35);

        // Step 2: Extract diff on top — overwrites changed files
        const r2 = await this.executor.execute('tar', ['-xzf', localDiffPath, '-C', tempDir, ...TAR_RESTORE_FLAGS], { timeout: 600_000, allowFailure: true });
        if (r2.exitCode !== 0) {
          return { success: false, error: `Diff extract failed: ${r2.stderr}` };
        }
        onProgress(50);
      } else {
        // Full / FILES_ONLY / DB_ONLY — single extraction
        const extract = await this.executor.execute('tar', ['-xzf', localDiffPath, '-C', tempDir, ...TAR_RESTORE_FLAGS], { timeout: 600_000, allowFailure: true });
        if (extract.exitCode !== 0) {
          return { success: false, error: `Extract failed: ${extract.stderr}` };
        }
        onProgress(50);
      }

      // Защита от symlink/hardlink-attack: после распаковки проходим по
      // tempDir и удаляем все симлинки/хардлинки на файлы вне корня.
      // Архив, подменённый на скомпрометированном WebDAV/S3, мог содержать
      // симлинк `tempDir/etc/passwd → /etc/passwd` — тогда последующий
      // `cp -a tempDir/. /var/www/site` создаст в сайте симлинк, и
      // PHP-скрипт сайта прочитает что захочет. После удаления симлинков
      // restore работает только с реальными файлами из архива.
      this.sanitizeExtractedTree(tempDir);

      // Restore database dumps (from diff archive for DIFFERENTIAL — it has full DB dump)
      if (restoreDb && params.databases?.length) {
        for (const db of params.databases) {
          // Имя БД идёт в argv `mysql ... <name>` и `psql -d <name>` —
          // arg-flag smuggling (`name="-e SELECT..."`) недопустим.
          assertDbName(db.name);
          const sourceName = db.sourceName || db.name;
          assertDbName(sourceName);
          const dumpFile = path.join(tempDir, `${sourceName}.sql`);
          const currentDumpFile = path.join(
            tempDir,
            'var',
            'meowbox',
            'backups',
            `${params.backupId}-${sourceName}.sql`,
          );
          const legacyDumpFile = path.join(
            tempDir,
            'var',
            'meowbox',
            'backups',
            `${sourceName}.sql`,
          );
          const actualDump = [dumpFile, currentDumpFile, legacyDumpFile].find(
            (candidate) => fs.existsSync(candidate),
          ) || null;

          if (!actualDump) {
            throw new Error(`Database dump is missing for ${sourceName}`);
          }
          // Путь собран нами из tempDir (под BACKUP_LOCAL_PATH) + имени БД
          // (имя БД прошло валидацию на уровне API). Но всё равно перестрахуемся:
          // запрещаем метасимволы, проверяем что файл внутри tempDir.
          const safeDump = path.resolve(actualDump);
          if (!/^[A-Za-z0-9_./-]+$/.test(safeDump) || !safeDump.startsWith(tempDir + path.sep)) {
            throw new Error(`Invalid dump path: ${actualDump}`);
          }
          if (db.type === 'POSTGRESQL') {
            await pgRestoreFromFile(this.executor, db.name, safeDump);
          } else {
            const cmd = db.type === 'MARIADB' ? 'mariadb' : 'mysql';
            await this.executor.execute(cmd, ['-u', 'root', db.name, '-e', `source ${safeDump}`], { timeout: 600_000 });
          }
        }
      }

      onProgress(75);

      // Restore files to rootPath
      if (restoreFiles) {
        const sourceRootPath = params.sourceRootPath || targetRoot;
        const sourceRootRel = sourceRootPath.replace(/^\/+/, '');
        if (
          sourceRootRel.length === 0 ||
          sourceRootRel.includes('..') ||
          sourceRootRel.includes('\0') ||
          sourceRootRel.includes('\\')
        ) {
          return { success: false, error: `Invalid source root path: ${sourceRootPath}` };
        }
        const extractedRoot = path.resolve(tempDir, sourceRootRel);
        if (!extractedRoot.startsWith(path.resolve(tempDir) + path.sep)) {
          return { success: false, error: `Invalid source root path: ${sourceRootPath}` };
        }
        if (!fs.existsSync(extractedRoot)) {
          return { success: false, error: `Backup root not found in archive: ${sourceRootPath}` };
        }

        if (includePaths.length === 0) {
          // Без selective: весь корень
          if (params.cleanup) {
            await this.executor.execute('rsync', [
              '-a', '--delete',
              `${extractedRoot}/`,
              `${targetRoot}/`,
            ], { timeout: 300_000 });
          } else {
            await this.executor.execute('cp', ['-a', `${extractedRoot}/.`, targetRoot], { timeout: 300_000 });
          }
        } else {
          // Selective: только указанные пути первого уровня
          for (const rel of includePaths) {
            const src = path.resolve(extractedRoot, rel);
            const dst = path.resolve(targetRoot, rel);
            const extRootResolved = path.resolve(extractedRoot);
            const rootResolved = targetRoot;
            // Strict containment: НЕ равны корню — иначе обход selective.
            if (src === extRootResolved || dst === rootResolved) continue;
            if (!src.startsWith(extRootResolved + path.sep)) continue;
            if (!dst.startsWith(rootResolved + path.sep)) continue;
            if (!fs.existsSync(src)) continue;
            const isDir = fs.statSync(src).isDirectory();
            await this.executor.execute('mkdir', ['-p', path.dirname(dst)], { timeout: 30_000 });
            if (isDir) {
              if (params.cleanup) {
                await this.executor.execute('rsync', ['-a', '--delete', `${src}/`, `${dst}/`], { timeout: 300_000 });
              } else {
                await this.executor.execute('rsync', ['-a', `${src}/`, `${dst}/`], { timeout: 300_000 });
              }
            } else {
              await this.executor.execute('cp', ['-a', src, dst], { timeout: 60_000 });
            }
          }
        }
      }

      onProgress(95);

      onProgress(100);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    } finally {
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // A later restore uses a unique temp path, so stale data is isolated.
        }
      }
      for (const file of filesToClean) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Best-effort cleanup of downloaded remote archives.
        }
      }
    }
  }

  /**
   * Рекурсивно проходит по дереву и удаляет все симлинки.
   * Защита от tar-extract-with-symlink атаки: бэкап на ненадёжном
   * хранилище (S3/WebDAV) мог быть подменён, и симлинк в архиве
   * был бы скопирован при последующем `cp -a` в реальную директорию
   * сайта, давая чтение/запись произвольных файлов вне рута.
   *
   * Используем lstat (не stat — иначе симлинки резолвятся), и только
   * lchown/unlink не нужны — нам достаточно unlink самой ссылки.
   */
  private sanitizeExtractedTree(root: string): void {
    const stack: string[] = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) {
          try { fs.unlinkSync(full); } catch { /* best-effort */ }
        } else if (ent.isDirectory()) {
          stack.push(full);
        }
      }
    }
  }

  private async downloadIfRemote(
    filePath: string,
    storageType: string,
    storageConfig: Record<string, string>,
    localName: string,
  ): Promise<string> {
    if (storageType === 'YANDEX_DISK' && filePath.startsWith('yandex-disk:')) {
      const remotePath = filePath.replace('yandex-disk:', '');
      const localPath = path.join(BACKUP_DIR, localName);
      await this.downloadFromYandexDisk(remotePath, localPath, storageConfig);
      return localPath;
    }
    if (storageType === 'CLOUD_MAIL_RU' && filePath.startsWith('cloud-mail-ru:')) {
      const remotePath = filePath.replace('cloud-mail-ru:', '');
      const localPath = path.join(BACKUP_DIR, localName);
      await this.downloadFromCloudMailRu(remotePath, localPath, storageConfig);
      return localPath;
    }
    return filePath;
  }

  private async downloadFromYandexDisk(remotePath: string, localPath: string, config: Record<string, string>): Promise<void> {
    const oauthToken = config.oauthToken;
    if (!oauthToken) throw new Error('Yandex Disk OAuth token required');

    const response = await this.yandexDiskRequest(
      'GET',
      `/v1/disk/resources/download?path=${encodeURIComponent(remotePath)}`,
      oauthToken,
    );
    const data = JSON.parse(response) as { href?: string };
    if (!data.href) throw new Error('Failed to get download URL');

    await this.downloadFileFromUrl(data.href, localPath);
  }

  private async downloadFromCloudMailRu(remotePath: string, localPath: string, config: Record<string, string>): Promise<void> {
    const { username, password } = config;
    if (!username || !password) throw new Error('Cloud Mail.ru credentials required');
    await this.webdavDownloadFile(remotePath, localPath, username, password, BACKUP_HOSTS.CLOUD_MAILRU_WEBDAV);
  }

  /**
   * Скачивание файла по URL с явной проверкой HTTP статуса и аккуратной
   * очисткой ресурсов на ошибках. Раньше любой не-2xx ответ (HTML 401/500
   * с auth-прокси) писался как «бэкап» — потом restore падал на повреждённом
   * файле без понятной причины.
   */
  private downloadFileFromUrl(url: string, localPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stream: fs.WriteStream | null = null;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        if (stream) {
          stream.destroy();
          fs.promises.unlink(localPath).catch(() => { /* best-effort */ });
        }
        reject(err);
      };
      const urlObj = new URL(url);
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'GET',
      }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume(); // drain to free socket
          fail(new Error(`Download HTTP ${res.statusCode || '???'}`));
          return;
        }
        stream = fs.createWriteStream(localPath);
        stream.on('error', (err) => fail(err));
        res.on('error', (err) => fail(err));
        res.pipe(stream);
        stream.on('finish', () => {
          if (settled) return;
          settled = true;
          stream!.close();
          resolve();
        });
      });
      req.on('error', (err) => fail(err));
      req.setTimeout(600000, () => { req.destroy(new Error('Download timeout')); });
      req.end();
    });
  }

  private webdavDownloadFile(remotePath: string, localPath: string, username: string, password: string, hostname: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stream: fs.WriteStream | null = null;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        if (stream) {
          stream.destroy();
          fs.promises.unlink(localPath).catch(() => { /* best-effort */ });
        }
        reject(err);
      };
      const auth = Buffer.from(`${username}:${password}`).toString('base64');
      const req = https.request({
        hostname,
        path: remotePath,
        method: 'GET',
        headers: { 'Authorization': `Basic ${auth}` },
      }, (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          fail(new Error(`WebDAV download HTTP ${res.statusCode || '???'}`));
          return;
        }
        stream = fs.createWriteStream(localPath);
        stream.on('error', (err) => fail(err));
        res.on('error', (err) => fail(err));
        res.pipe(stream);
        stream.on('finish', () => {
          if (settled) return;
          settled = true;
          stream!.close();
          resolve();
        });
      });
      req.on('error', (err) => fail(err));
      req.setTimeout(600000, () => { req.destroy(new Error('Download timeout')); });
      req.end();
    });
  }

  // ===========================================================================
  // Database dumps
  // ===========================================================================

  private async dumpDatabase(
    name: string,
    type: string,
    outputPath: string,
    excludeTableData?: string[],
  ): Promise<void> {
    // Логика дампа (вкл. двухпроходную схему «пропуск данных, но не CREATE»)
    // вынесена в shared-хелпер — общий с ResticExecutor (DRY).
    await dumpDatabaseToFile(this.executor, name, type, outputPath, excludeTableData);
  }

  // ===========================================================================
  // Archive creation
  // ===========================================================================

  private async createArchive(
    archivePath: string,
    paths: string[],
    basePath: string,
    excludePaths: string[],
    newerThan?: string,
    requiredPaths: string[] = [],
  ): Promise<void> {
    if (requiredPaths.length > 0) {
      await this.createArchiveWithRequiredMembers(
        archivePath,
        paths,
        basePath,
        excludePaths,
        newerThan,
        requiredPaths,
      );
      return;
    }

    const args = ['-czf', archivePath, '-C', basePath];

    if (newerThan) {
      args.push(`--newer-mtime=${newerThan}`);
    }

    // Excludes — только то, что задал юзер. Жёстких "common excludes" больше нет:
    // подконтрольность важнее «удобных дефолтов» (юзер требовал явность).
    for (const ep of excludePaths) {
      args.push(`--exclude=${ep}`);
    }

    for (const p of paths) {
      // Make paths relative to basePath
      const relative = path.relative(basePath, p) || p;
      args.push(relative);
    }

    const result = await this.executor.execute('tar', args, { timeout: 600_000, allowFailure: true });

    if (result.exitCode !== 0) {
      throw new Error(`Archive creation failed: ${result.stderr}`);
    }
  }

  private async createArchiveWithRequiredMembers(
    archivePath: string,
    paths: string[],
    basePath: string,
    excludePaths: string[],
    newerThan: string | undefined,
    requiredPaths: string[],
  ): Promise<void> {
    const token = randomUUID();
    const tarPath = `${archivePath}.${token}.tar`;
    const gzipPath = `${archivePath}.${token}.partial`;
    try {
      const createArgs = ['-cf', tarPath, '-C', basePath];
      if (newerThan) createArgs.push(`--newer-mtime=${newerThan}`);
      for (const excluded of excludePaths) {
        createArgs.push(`--exclude=${excluded}`);
      }
      createArgs.push(
        ...paths.map((value) => this.archiveMember(basePath, value)),
      );
      const created = await this.executor.execute('tar', createArgs, {
        timeout: 600_000,
        allowFailure: true,
      });
      if (created.exitCode !== 0) {
        throw new Error(`Archive creation failed: ${created.stderr}`);
      }

      const requiredMembers = requiredPaths.map((value) =>
        this.archiveMember(basePath, value),
      );
      const appended = await this.executor.execute(
        'tar',
        ['-rf', tarPath, '-C', basePath, '--', ...requiredMembers],
        { timeout: 600_000, allowFailure: true },
      );
      if (appended.exitCode !== 0) {
        throw new Error(
          `Required backup metadata append failed: ${appended.stderr}`,
        );
      }

      await pipeline(
        fs.createReadStream(tarPath),
        createGzip(),
        fs.createWriteStream(gzipPath, { flags: 'wx', mode: 0o600 }),
      );
      await fs.promises.rename(gzipPath, archivePath);
      await this.verifyArchiveMembers(archivePath, requiredPaths, basePath);
    } finally {
      for (const temporary of [tarPath, gzipPath]) {
        try {
          await fs.promises.unlink(temporary);
        } catch {
          // Best-effort cleanup after failed archive creation.
        }
      }
    }
  }

  private async verifyArchiveMembers(
    archivePath: string,
    paths: string[],
    basePath: string,
  ): Promise<void> {
    if (paths.length === 0) return;
    const members = paths.map((value) =>
      this.archiveMember(basePath, value),
    );
    const result = await this.executor.execute(
      'tar',
      ['-tzf', archivePath, '--', ...members],
      { timeout: 120_000, allowFailure: true },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        'Backup archive is missing required metadata or database dumps',
      );
    }
  }

  private archiveMember(basePath: string, sourcePath: string): string {
    const relative = path.relative(basePath, sourcePath);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`)
    ) {
      throw new Error(`Backup path escapes archive root: ${sourcePath}`);
    }
    return relative;
  }

  // ===========================================================================
  // Yandex Disk (WebDAV API)
  // ===========================================================================

  private async uploadToYandexDisk(
    filePath: string,
    fileName: string,
    config: Record<string, string>,
  ): Promise<string> {
    const oauthToken = config.oauthToken;
    if (!oauthToken) {
      throw new Error('Yandex Disk OAuth token is required');
    }

    const remoteFolderPath = config.remotePath || BACKUP_HOSTS.REMOTE_ROOT;
    const remoteFilePath = `${remoteFolderPath}/${fileName}`;
    // Archive names get throttled to ~128 KiB/s by Yandex Disk: upload under
    // a neutral name and rename once the upload is complete.
    const stagingPath = yandexDiskStagingPath(remoteFilePath);

    await this.yandexDiskEnsureFolder(remoteFolderPath, oauthToken);
    try {
      const uploadUrl = await this.yandexDiskGetUploadUrl(stagingPath, oauthToken);
      try {
        await this.uploadFileToUrl(uploadUrl, filePath);
      } catch (error) {
        // Once the whole body is sent, Yandex may still be storing a large
        // file and answer late or not at all: the check below decides.
        if (!(error as { bodySent?: boolean }).bodySent) throw error;
      }
      await waitForYandexDiskFile(stagingPath, fs.statSync(filePath).size, oauthToken);
      await moveYandexDiskFile(stagingPath, remoteFilePath, oauthToken);
    } catch (error) {
      await removeYandexDiskStagingFile(stagingPath, oauthToken);
      throw error;
    }

    return `yandex-disk:${remoteFilePath}`;
  }

  /** Creates every missing level of the backup folder (PUT creates one level only). */
  private async yandexDiskEnsureFolder(folder: string, token: string): Promise<void> {
    let current = '';
    for (const part of folder.replace(/^disk:/, '').split('/').filter(Boolean)) {
      current += `/${part}`;
      await this.yandexDiskRequest('PUT', `/v1/disk/resources?path=${encodeURIComponent(current)}`, token);
    }
  }

  private yandexDiskRequest(method: string, path: string, token: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = https.request({
        hostname: BACKUP_HOSTS.YANDEX_DISK_API,
        path,
        method,
        headers: {
          'Authorization': `OAuth ${token}`,
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve(data));
      });

      req.on('error', reject);
      req.setTimeout(30000, () => { req.destroy(new Error('Timeout')); });
      req.end();
    });
  }

  private async yandexDiskGetUploadUrl(remotePath: string, token: string): Promise<string> {
    const response = await this.yandexDiskRequest(
      'GET',
      `/v1/disk/resources/upload?path=${encodeURIComponent(remotePath)}&overwrite=true`,
      token,
    );

    const data = JSON.parse(response) as { href?: string };
    if (!data.href) {
      throw new Error('Failed to get Yandex Disk upload URL');
    }

    return data.href;
  }

  // ===========================================================================
  // Cloud Mail.ru (WebDAV)
  // ===========================================================================

  private async uploadToCloudMailRu(
    filePath: string,
    fileName: string,
    config: Record<string, string>,
  ): Promise<string> {
    const username = config.username;
    const password = config.password; // App-specific password
    if (!username || !password) {
      throw new Error('Cloud Mail.ru username and app-password are required');
    }

    const remoteFolderPath = config.remotePath || BACKUP_HOSTS.REMOTE_ROOT;
    const remoteFilePath = `${remoteFolderPath}/${fileName}`;

    // Cloud Mail.ru supports WebDAV at webdav.cloud.mail.ru
    // Step 1: Create directory
    await this.webdavRequest('MKCOL', remoteFilePath.replace(`/${fileName}`, ''), username, password, BACKUP_HOSTS.CLOUD_MAILRU_WEBDAV);

    // Step 2: Upload file via WebDAV PUT
    await this.webdavUploadFile(remoteFilePath, filePath, username, password, BACKUP_HOSTS.CLOUD_MAILRU_WEBDAV);

    return `cloud-mail-ru:${remoteFilePath}`;
  }

  private webdavRequest(
    method: string,
    remotePath: string,
    username: string,
    password: string,
    hostname: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const auth = Buffer.from(`${username}:${password}`).toString('base64');

      const req = https.request({
        hostname,
        path: remotePath,
        method,
        headers: {
          'Authorization': `Basic ${auth}`,
        },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve(data));
      });

      req.on('error', reject);
      req.setTimeout(30000, () => { req.destroy(new Error('Timeout')); });
      req.end();
    });
  }

  private webdavUploadFile(
    remotePath: string,
    localPath: string,
    username: string,
    password: string,
    hostname: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const auth = Buffer.from(`${username}:${password}`).toString('base64');
      const fileStream = fs.createReadStream(localPath);
      const stats = fs.statSync(localPath);

      const req = https.request({
        hostname,
        path: remotePath,
        method: 'PUT',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Length': stats.size,
          'Content-Type': 'application/octet-stream',
        },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Upload failed with status ${res.statusCode}`));
          }
        });
      });

      req.on('error', reject);
      req.setTimeout(600000, () => { req.destroy(new Error('Upload timeout')); });
      fileStream.pipe(req);
    });
  }

  // ===========================================================================
  // Remote delete (Yandex Disk + Cloud Mail.ru)
  // ===========================================================================

  /**
   * Удаляет ранее загруженный бэкап в облаке. Маршрутизатор по префиксу
   * в filePath: `yandex-disk:/PATH` или `cloud-mail-ru:/PATH`.
   * Ошибки возвращаются как {success:false, error}; отсутствие файла — успех.
   */
  async deleteRemoteBackup(
    filePath: string,
    storageConfig: Record<string, string>,
  ): Promise<{ success: boolean; error?: string }> {
    // Only archives directly inside the storage's backup folder may be removed;
    // see assertRemoteBackupArchive.
    const backupFolder = storageConfig.remotePath || BACKUP_HOSTS.REMOTE_ROOT;
    try {
      if (filePath.startsWith('yandex-disk:')) {
        const remotePath = filePath.replace(/^yandex-disk:/, '');
        return await deleteYandexDiskBackup(remotePath, storageConfig.oauthToken, backupFolder);
      }
      if (filePath.startsWith('cloud-mail-ru:')) {
        const remotePath = assertRemoteBackupArchive(
          filePath.replace(/^cloud-mail-ru:/, ''),
          backupFolder,
        );
        return await this.deleteFromCloudMailRu(remotePath, storageConfig);
      }
      return { success: false, error: `Unknown remote prefix: ${filePath.substring(0, 20)}` };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  private deleteFromCloudMailRu(
    remotePath: string,
    config: Record<string, string>,
  ): Promise<{ success: boolean; error?: string }> {
    const username = config.username;
    const password = config.password;
    if (!username || !password) {
      return Promise.resolve({ success: false, error: 'Cloud Mail.ru credentials missing' });
    }
    return new Promise((resolve) => {
      const auth = Buffer.from(`${username}:${password}`).toString('base64');
      const req = https.request({
        hostname: BACKUP_HOSTS.CLOUD_MAILRU_WEBDAV,
        path: remotePath,
        method: 'DELETE',
        headers: { 'Authorization': `Basic ${auth}` },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          const code = res.statusCode || 0;
          // WebDAV: 204 No Content; 404 — уже нет.
          if ((code >= 200 && code < 300) || code === 404) {
            resolve({ success: true });
          } else {
            resolve({ success: false, error: `WebDAV DELETE ${code}: ${body.substring(0, 200)}` });
          }
        });
      });
      req.on('error', (err) => resolve({ success: false, error: err.message }));
      req.setTimeout(30_000, () => { req.destroy(new Error('WebDAV delete timeout')); });
      req.end();
    });
  }

  // ===========================================================================
  // Generic file upload
  // ===========================================================================

  private uploadFileToUrl(uploadUrl: string, filePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = new URL(uploadUrl);
      // Допускаем только https (upload-эндпоинты облаков). Локальный http
      // — потенциальный SSRF на внутренние сервисы.
      if (url.protocol !== 'https:') {
        return reject(new Error(`Unsupported upload protocol: ${url.protocol}`));
      }
      const protocol = https;
      const fileStream = fs.createReadStream(filePath);
      const stats = fs.statSync(filePath);
      // Errors after the whole body was written are flagged so the caller can
      // check whether the server stored the file anyway.
      let bodySent = false;

      const req = protocol.request({
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'PUT',
        headers: {
          'Content-Length': stats.size,
          'Content-Type': 'application/octet-stream',
        },
      }, (res) => {
        res.on('data', () => {});
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`Upload failed with status ${res.statusCode}`));
          }
        });
      });

      req.on('finish', () => { bodySent = true; });
      req.on('error', (error) => reject(Object.assign(error, { bodySent })));
      fileStream.on('error', (error) => req.destroy(error));
      req.setTimeout(600000, () => {
        req.destroy(new Error(bodySent ? 'Upload response timeout' : 'Upload timeout'));
      });
      fileStream.pipe(req);
    });
  }
}
