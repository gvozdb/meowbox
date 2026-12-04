import { CommandExecutor } from '../command-executor';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import {
  BACKUP_LOCAL_PATH,
  S3_DEFAULTS,
  BACKUP_S3,
  RESTIC_OPS,
  TIMEOUTS,
  isUnderAllowedSiteRoot,
} from '../config';
import { childProcessRegistry } from '../process-registry';
import { dumpDatabaseToFile, pgDumpToWritable, pgRestoreFromFile, pgRestoreFromReadable } from './db-dump';
import type { Writable } from 'stream';
import { normalizeRestoreIncludePaths } from '@meowbox/shared';
import {
  assertSiteBackupId,
  removeSiteBackupManifest,
  writeSiteBackupManifest,
} from './site-manifest-file';

// Strict allowlist для имён БД — попадает в argv `mysql ... <name>` и
// `psql -d <name>`. Защищает от arg-flag smuggling в случае некорректных
// данных от API.
const RE_DB_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
function assertDbName(name: string): void {
  if (typeof name !== 'string' || !RE_DB_NAME.test(name)) {
    throw new Error(`Invalid database name: ${String(name).slice(0, 64)}`);
  }
}

// =============================================================================
// ResticExecutor — обёртка над `restic` для backup/restore/forget/snapshots.
//
// Архитектура:
//   - Репа = (StorageLocation, Site). Название репо-URL собирается по типу:
//       LOCAL →  `<BACKUP_LOCAL_PATH>/restic/<siteName>`
//       S3    →  `s3:<endpoint>/<bucket>/meowbox/<siteName>`
//   - Пароль репы передаётся через env `RESTIC_PASSWORD`.
//   - S3-креды: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (env).
//   - Все снапшоты сайта имеют тег `site:<siteName>` — так их можно
//     фильтровать в `snapshots --tag` и `forget --tag`.
//   - При бэкапе дамп БД сохраняется во временный файл + добавляется как
//     отдельный путь (restic не читает stdin для нескольких источников).
//
// Ограничения:
//   - Поддерживаемые storageType: LOCAL, S3 (остальные — только TAR).
//   - Репа инициализируется лениво при первом бэкапе (init → если пустая).
// =============================================================================

export interface ResticStorage {
  type: 'LOCAL' | 'S3' | 'SFTP';
  // Поля по типу:
  //   LOCAL: remotePath
  //   S3:    bucket, endpoint, region, accessKey, secretKey, prefix
  //   SFTP:  sftpHost, sftpPort, sftpUsername, sftpPath, sftpPrivateKey,
  //          sftpPassphrase (opt), sftpHostKey (opt — SHA256 fingerprint)
  config: Record<string, string>;
  password: string;
}

export interface ResticBackupParams {
  backupId: string;
  siteName: string;
  rootPath: string;
  excludePaths: string[];
  databases?: Array<{ name: string; type: string }>;
  excludeTableData?: string[];
  // FULL/FILES_ONLY/DB_ONLY — управляет тем, что включено в снапшот
  type: 'FULL' | 'FILES_ONLY' | 'DB_ONLY';
  storage: ResticStorage;
  manifest?: string;
}

export interface ResticSnapshot {
  id: string;
  short_id: string;
  time: string;
  hostname: string;
  paths: string[];
  tags?: string[];
  summary?: {
    files_new?: number;
    files_changed?: number;
    files_unmodified?: number;
    data_added?: number;
    total_bytes_processed?: number;
  };
}

export interface RetentionPolicy {
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  keepYearly?: number;
}

const RETENTION_KEEP_OPTIONS: Array<[keyof RetentionPolicy, string]> = [
  ['keepDaily', '--keep-daily'],
  ['keepWeekly', '--keep-weekly'],
  ['keepMonthly', '--keep-monthly'],
  ['keepYearly', '--keep-yearly'],
];

/** Сколько ID отдавать одному `restic forget` (ограничение длины argv). */
const RESTIC_FORGET_BATCH = 100;

/**
 * Read-only repository queries. Some S3 providers answer single requests in
 * 10+ seconds, so these get minutes, still inside the panel's 5-minute
 * operation deadline.
 */
export const RESTIC_READ_TIMEOUT_MS = 240_000;

/** restic's answers for a location without a repository. */
export const RESTIC_REPO_MISSING_RE =
  /config file does not exist|unable to open config file|Is there a repository at the following location|not contain a repository/i;

function resticFailure(what: string, result: { exitCode: number; stderr: string }): string {
  if (result.exitCode === 124) return `restic ${what} timed out: the storage did not answer in time`;
  return result.stderr.trim().substring(0, 500) || `restic ${what} failed (exit ${result.exitCode})`;
}

/**
 * `restic forget <id>` для уже забытого снапшота пишет
 * `Ignoring "<id>": no matching ID found ...` и (в новых версиях) выходит с !=0.
 * Для удаления это не ошибка — цель уже достигнута.
 */
export function onlyMissingSnapshotErrors(stderr: string): boolean {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 0 &&
    lines.every((line) =>
      /no matching ID found|^Ignoring "|^unable to find snapshot|^Fatal: (?:no snapshots? found|unable to find)|^could not (?:find|load) snapshot/i.test(line),
    )
  );
}

function appendRetentionPolicyArgs(args: string[], policy: RetentionPolicy): boolean {
  let hasKeepOption = false;
  for (const [key, option] of RETENTION_KEEP_OPTIONS) {
    const keep = policy[key];
    if (keep === undefined || keep === 0) continue;
    if (typeof keep !== 'number' || !Number.isSafeInteger(keep) || keep < 0) throw new Error('Invalid Restic retention policy');
    args.push(option, String(keep));
    hasKeepOption = true;
  }
  return hasKeepOption;
}

type ProgressFn = (percent: number) => void;

export class ResticExecutor {
  private executor: CommandExecutor;

  constructor() {
    this.executor = new CommandExecutor();
  }

  // ---------------------------------------------------------------------------
  // Сборка repo-URL и env
  // ---------------------------------------------------------------------------

  private buildRepoUrl(siteName: string, storage: ResticStorage): string {
    // Валидация siteName (только безопасные символы — используется в путях)
    if (!/^[a-zA-Z0-9_-]+$/.test(siteName)) {
      throw new Error(`Invalid siteName for restic repo: ${siteName}`);
    }

    if (storage.type === 'LOCAL') {
      const base = storage.config.remotePath || path.join(BACKUP_LOCAL_PATH, 'restic');
      return path.join(base, siteName);
    }

    if (storage.type === 'S3') {
      const { bucket, endpoint, prefix } = storage.config;
      if (!bucket) throw new Error('S3 bucket is required');
      // endpoint может быть: https://s3.amazonaws.com (AWS), https://storage.yandexcloud.net, etc.
      const ep = endpoint || S3_DEFAULTS.ENDPOINT;
      const pfx = (prefix || S3_DEFAULTS.PREFIX).replace(/^\/+|\/+$/g, '');
      return `s3:${ep}/${bucket}/${pfx}/${siteName}`;
    }

    if (storage.type === 'SFTP') {
      const { sftpHost, sftpUsername, sftpPath } = storage.config;
      if (!sftpHost || !sftpUsername || !sftpPath) {
        throw new Error('SFTP host/username/path are required');
      }
      // Базовые проверки (defense-in-depth поверх API-валидации)
      if (!/^[a-zA-Z0-9.\-]+$/.test(sftpHost)) {
        throw new Error('Invalid sftpHost');
      }
      if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(sftpUsername)) {
        throw new Error('Invalid sftpUsername');
      }
      if (!sftpPath.startsWith('/') || sftpPath.includes('..') || /\s/.test(sftpPath)) {
        throw new Error('Invalid sftpPath');
      }
      // restic SFTP URL: sftp:user@host:/abs/path/<siteName>
      // Порт прописывается в sftp.command (см. buildResticOpts).
      const base = sftpPath.replace(/\/+$/, '');
      return `sftp:${sftpUsername}@${sftpHost}:${base}/${siteName}`;
    }

    throw new Error(`Unsupported storage type for restic: ${storage.type}`);
  }

  private buildEnv(storage: ResticStorage): Record<string, string> {
    const env: Record<string, string> = {
      RESTIC_PASSWORD: storage.password,
      GOMEMLIMIT: '256MiB',
    };
    if (storage.type === 'S3') {
      const { accessKey, secretKey, region } = storage.config;
      if (!accessKey || !secretKey) {
        throw new Error('S3 accessKey/secretKey are required');
      }
      env.AWS_ACCESS_KEY_ID = accessKey;
      env.AWS_SECRET_ACCESS_KEY = secretKey;
      if (region) env.AWS_DEFAULT_REGION = region;
    }
    if (storage.type === 'LOCAL') {
      // Убедиться, что локальная директория существует
      const base = storage.config.remotePath || path.join(BACKUP_LOCAL_PATH, 'restic');
      try { fs.mkdirSync(base, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    }
    if (storage.type === 'SFTP') {
      const { sftpAuthMode, sftpPassword } = storage.config;
      // sshpass читает пароль из ENV SSHPASS (флаг -e). Это безопаснее, чем
      // -p <pwd> в командной строке (видно в `ps -ef`).
      // Дочерний sshpass-процесс наследует env от restic, который у нас тут.
      if (sftpAuthMode === 'PASSWORD') {
        if (!sftpPassword) throw new Error('SFTP password is required (auth mode = PASSWORD)');
        env.SSHPASS = sftpPassword;
      }
    }
    return env;
  }

  // ---------------------------------------------------------------------------
  // SFTP-specific: пишем приватный ключ на диск (0600) и возвращаем путь.
  // Имя файла = sha256(privateKey) → ключ переиспользуется между вызовами,
  // и idempotent — рестарты агента и concurrent restic-процессы безопасны.
  //
  // /var/lib/meowbox/restic-sftp-keys/ создаётся как 0700 (только root).
  //
  // Stale keys (если оператор удалил StorageLocation) НЕ чистим автоматически —
  // занятая запись на диске — мелкая утечка, не критично; cleanup можно
  // добавить отдельным cron'ом если разрастётся.
  // ---------------------------------------------------------------------------
  private static readonly SFTP_KEYS_DIR = '/var/lib/meowbox/restic-sftp-keys';

  private ensureSftpKeyFile(privateKey: string): string {
    const dir = ResticExecutor.SFTP_KEYS_DIR;
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
    // Жёстко 0700 — даже если кто-то уже создал директорию ранее
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
    const sha = createHash('sha256').update(privateKey).digest('hex').slice(0, 32);
    const file = path.join(dir, `${sha}.key`);
    if (!fs.existsSync(file)) {
      // OpenSSH/PEM ключи требуют trailing newline для корректного парсинга
      const body = privateKey.endsWith('\n') ? privateKey : privateKey + '\n';
      fs.writeFileSync(file, body, { mode: 0o600 });
    } else {
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    }
    return file;
  }

  /**
   * Restic args, специфичные для backend'а (например, -o sftp.command=...).
   * Возвращает массив, который добавляется к `-r repo` в каждом restic-вызове.
   */
  private buildBackendOpts(storage: ResticStorage): string[] {
    if (storage.type !== 'SFTP') return [];
    const {
      sftpHost, sftpPort, sftpUsername, sftpPrivateKey, sftpHostKey,
      sftpAuthMode, sftpPassword,
    } = storage.config;
    const port = sftpPort && /^\d+$/.test(sftpPort) ? sftpPort : '22';
    const mode = sftpAuthMode === 'PASSWORD' ? 'PASSWORD' : 'KEY';

    // UserKnownHostsFile per-storage (sha от стабильного идентификатора —
    // host+user+port, т.к. ключ может отсутствовать в PASSWORD-режиме).
    const idHash = createHash('sha256')
      .update(`${sftpUsername}@${sftpHost}:${port}`)
      .digest('hex').slice(0, 16);
    const knownHostsFile = path.join(ResticExecutor.SFTP_KEYS_DIR, `${idHash}.known_hosts`);
    try { fs.mkdirSync(ResticExecutor.SFTP_KEYS_DIR, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }

    if (sftpHostKey && /^SHA256:[A-Za-z0-9+/=]+$/.test(sftpHostKey) && !fs.existsSync(knownHostsFile)) {
      // TODO: записать через ssh-keyscan + верифицировать fingerprint.
      // Пока fallback на accept-new (TOFU).
    }
    void sftpHostKey;

    if (mode === 'KEY') {
      if (!sftpPrivateKey) throw new Error('SFTP privateKey is required (auth mode = KEY)');
      const keyFile = this.ensureSftpKeyFile(sftpPrivateKey);
      // BatchMode=yes — не запрашивать пароль интерактивно (только key-auth).
      const sshCmd = [
        'ssh',
        '-i', keyFile,
        '-p', port,
        '-o', 'BatchMode=yes',
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', `UserKnownHostsFile=${knownHostsFile}`,
        '-o', 'ConnectTimeout=15',
        '-o', 'ServerAliveInterval=30',
        `${sftpUsername}@${sftpHost}`,
        '-s', 'sftp',
      ].join(' ');
      return ['-o', `sftp.command=${sshCmd}`];
    }

    // PASSWORD mode: sshpass -e ssh ...  (читает пароль из env SSHPASS,
    // который выставляет buildEnv).
    if (!sftpPassword) throw new Error('SFTP password is required (auth mode = PASSWORD)');
    const sshCmd = [
      'sshpass', '-e',
      'ssh',
      '-p', port,
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', `UserKnownHostsFile=${knownHostsFile}`,
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=30',
      `${sftpUsername}@${sftpHost}`,
      '-s', 'sftp',
    ].join(' ');
    return ['-o', `sftp.command=${sshCmd}`];
  }

  /**
   * Унифицированная сборка `[-r repo, ...backend-opts]` для всех restic-команд.
   */
  private buildResticBaseArgs(siteName: string, storage: ResticStorage): string[] {
    const repo = this.buildRepoUrl(siteName, storage);
    return ['-r', repo, ...this.buildBackendOpts(storage)];
  }

  // ---------------------------------------------------------------------------
  // Init (идемпотентно — если уже init, возвращаем success)
  // ---------------------------------------------------------------------------

  async ensureRepoInit(
    siteName: string,
    storage: ResticStorage,
  ): Promise<{ success: boolean; error?: string }> {
    const base = this.buildResticBaseArgs(siteName, storage);
    const env = this.buildEnv(storage);

    // Проверка: cat config требует инициализированную репу; exit 0 → есть
    const check = await this.executor.execute(
      'restic',
      [...base, 'cat', 'config', '--no-lock'],
      { env, timeout: RESTIC_READ_TIMEOUT_MS, allowFailure: true },
    );

    if (check.exitCode === 0) {
      // Репа есть — снимаем протухшие локи (упавший prune/backup), иначе
      // все следующие бэкапы и удаления падают на «already locked».
      await this.clearStaleLocks(base, env);
      return { success: true };
    }

    if (/wrong password/i.test(check.stderr)) {
      return { success: false, error: 'Неверный пароль репозитория Restic' };
    }
    // Init only when restic says there is no repository. A slow or failing
    // storage (timeouts are common on some S3 providers) must not be taken
    // for a missing repository.
    if (!RESTIC_REPO_MISSING_RE.test(check.stderr)) {
      return { success: false, error: resticFailure('repository check', check) };
    }

    // Инициализируем
    const init = await this.executor.execute(
      'restic',
      [...base, 'init'],
      { env, timeout: 60_000, allowFailure: true },
    );
    if (init.exitCode !== 0) {
      return {
        success: false,
        error: `restic init failed: ${init.stderr.substring(0, 500)}`,
      };
    }
    return { success: true };
  }

  // ---------------------------------------------------------------------------
  // Backup
  // ---------------------------------------------------------------------------

  async backup(
    params: ResticBackupParams,
    onProgress: ProgressFn,
  ): Promise<{
    success: boolean;
    snapshotId?: string;
    sizeBytes?: number;
    error?: string;
  }> {
    const { siteName, rootPath, excludePaths, storage, databases, type, excludeTableData } = params;
    const tempFiles: string[] = [];
    const streamedDbSnapshots: string[] = [];
    let streamedDatabaseBytes = 0;
    let siteSnapshotMayExist = false;
    assertSiteBackupId(params.backupId);
    const tmpDbDir = path.join(
      BACKUP_LOCAL_PATH,
      'restic-tmp',
      params.backupId,
    );
    let manifestPath: string | null = null;

    try {
      onProgress(5);

      // 1. Ensure репо
      const ensure = await this.ensureRepoInit(siteName, storage);
      if (!ensure.success) {
        return { success: false, error: ensure.error };
      }

      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      onProgress(10);

      // PostgreSQL is streamed straight into Restic. A small reference file
      // joins the site snapshot only after every database stream succeeded.
      manifestPath = writeSiteBackupManifest(
        params.backupId,
        params.manifest,
      );
      if (type !== 'FILES_ONLY' && databases?.length) {
        fs.mkdirSync(tmpDbDir, { recursive: true, mode: 0o700 });
        for (const db of databases) {
          assertDbName(db.name);
          if (db.type === 'POSTGRESQL') {
            const streamed = await this.backupPostgresStream(
              base, env, siteName, params.backupId, db.name, excludeTableData,
            );
            streamedDbSnapshots.push(streamed.snapshotId);
            streamedDatabaseBytes += streamed.sizeBytes;
            continue;
          }
          const dumpPath = path.join(tmpDbDir, `${db.name}.sql`);
          await this.dumpDatabase(db.name, db.type, dumpPath, excludeTableData);
          tempFiles.push(dumpPath);
        }
      }

      if (streamedDbSnapshots.length) {
        const names = databases!.filter((db) => db.type === 'POSTGRESQL').map((db) => db.name);
        const refDir = path.join(BACKUP_LOCAL_PATH, 'restic-dbrefs');
        fs.mkdirSync(refDir, { recursive: true, mode: 0o700 });
        const refPath = path.join(refDir, `${params.backupId}.json`);
        fs.writeFileSync(refPath, JSON.stringify({ version: 1, databases: Object.fromEntries(
          names.map((name, index) => [name, streamedDbSnapshots[index]]),
        ) }), { flag: 'wx', mode: 0o600 });
        tempFiles.push(refPath);
      }

      onProgress(25);

      // 3. Формируем список путей для backup
      const paths: string[] = [];
      if (type !== 'DB_ONLY') paths.push(rootPath);
      paths.push(...tempFiles);
      if (manifestPath) paths.push(manifestPath);

      if (paths.length === 0) {
        throw new Error('Нет путей для бэкапа');
      }

      // 4. Запускаем restic backup с тегом сайта и --json для прогресса
      const args = [
        ...base,
        'backup',
        '--no-cache',
        '--tag', `site:${siteName}`,
        '--json',
      ];
      // Excludes — только то, что задал юзер. Жёстких "common excludes" больше нет:
      // подконтрольность важнее «удобных дефолтов».
      for (const ex of excludePaths) {
        args.push('--exclude', ex);
      }
      args.push(...paths);

      let snapshotId: string | undefined;
      let totalBytes = 0;

      // Прогресс из JSON: { message_type: "status", percent_done: 0.42 }
      // Завершение:       { message_type: "summary", snapshot_id: "...", total_bytes_processed: N }
      siteSnapshotMayExist = true;
      const result = await this.runResticStreaming(args, env, (line, stream) => {
        if (stream !== 'stdout') return;
        try {
          const msg = JSON.parse(line) as {
            message_type?: string;
            percent_done?: number;
            snapshot_id?: string;
            total_bytes_processed?: number;
          };
          if (msg.message_type === 'status' && typeof msg.percent_done === 'number') {
            // 25..90 — прогресс backup-процесса
            onProgress(25 + Math.round(msg.percent_done * 65));
          } else if (msg.message_type === 'summary') {
            if (msg.snapshot_id) snapshotId = msg.snapshot_id;
            if (msg.total_bytes_processed) totalBytes = msg.total_bytes_processed;
          }
        } catch {
          /* не JSON (rare) — игнорируем */
        }
      });

      if (result.exitCode !== 0) {
        if (snapshotId) {
          const removed = await this.executor.execute('restic', [...base, 'forget', '--no-cache', snapshotId],
            { env, timeout: 60_000, allowFailure: true });
          if (removed.exitCode === 0) siteSnapshotMayExist = false;
        }
        throw new Error(`restic backup failed: ${result.stderr.substring(0, 500)}`);
      }

      onProgress(95);

      // The summary identifies this invocation. Selecting the latest site
      // snapshot here could select and delete a different concurrent run.

      const requiredPaths = [
        ...(manifestPath ? [manifestPath] : []),
        ...tempFiles,
      ];
      if (
        !snapshotId ||
        !(await this.snapshotContainsPaths(
          base,
          env,
          snapshotId,
          requiredPaths,
        ))
      ) {
        if (snapshotId) {
          const removed = await this.executor.execute(
            'restic',
            [...base, 'forget', '--no-cache', snapshotId],
            { env, timeout: 60_000, allowFailure: true },
          );
          if (removed.exitCode === 0) siteSnapshotMayExist = false;
        }
        throw new Error('Restic snapshot is missing required manifest or database dumps');
      }

      onProgress(100);
      return {
        success: true,
        snapshotId,
        sizeBytes: totalBytes + streamedDatabaseBytes,
      };
    } catch (err) {
      // Preserve DB snapshots if a site snapshot may still reference them.
      // Otherwise remove streams from this failed run.
      let cleanupFailed = false;
      if (streamedDbSnapshots.length && !siteSnapshotMayExist) {
        try {
          const base = this.buildResticBaseArgs(siteName, storage);
          const env = this.buildEnv(storage);
          for (const id of streamedDbSnapshots) {
            const removed = await this.executor.execute('restic', [...base, 'forget', '--no-cache', id],
              { env, timeout: 60_000, allowFailure: true });
            if (removed.exitCode !== 0) cleanupFailed = true;
          }
        } catch { cleanupFailed = true; }
      }
      const recovery = siteSnapshotMayExist && streamedDbSnapshots.length
        ? ' Site snapshot outcome is uncertain; database snapshots were retained for safe reconciliation.'
        : cleanupFailed ? ' Database snapshot cleanup is pending; retry retention after investigating the repository.' : '';
      return { success: false, error: (err as Error).message + recovery };
    } finally {
      for (const file of tempFiles) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
      }
      try { fs.rmdirSync(tmpDbDir); } catch { /* ignore */ }
      removeSiteBackupManifest(manifestPath);
    }
  }

  private async backupPostgresStream(
    base: string[], env: Record<string, string>, siteName: string,
    backupId: string, dbName: string, excludeTableData?: string[],
  ): Promise<{ snapshotId: string; sizeBytes: number }> {
    const extraArgs = ['--clean', '--if-exists', ...(excludeTableData || []).map((name) => `--exclude-table-data=${name}`)];
    let snapshotId: string | undefined;
    let sizeBytes = 0;
    const result = await this.runResticStreaming([
      ...base, 'backup', '--no-cache', '--json', '--tag', `site-db:${siteName}`,
      '--tag', `run:${backupId}`, '--stdin', '--stdin-filename', `${dbName}.sql`,
    ], env, (line, stream) => {
      if (stream !== 'stdout') return;
      try {
        const event = JSON.parse(line) as { message_type?: string; snapshot_id?: string; total_bytes_processed?: number };
        if (event.message_type === 'summary') { snapshotId = event.snapshot_id; sizeBytes = event.total_bytes_processed || 0; }
      } catch { /* progress is best effort */ }
    }, (stdin) => pgDumpToWritable(dbName, stdin, extraArgs));
    if (result.exitCode !== 0 || !snapshotId) {
      let cleanupPending = false;
      if (snapshotId) {
        try {
          const removed = await this.executor.execute('restic', [...base, 'forget', '--no-cache', snapshotId],
            { env, timeout: 60_000, allowFailure: true });
          cleanupPending = removed.exitCode !== 0;
        } catch { cleanupPending = true; }
      }
      throw new Error(`PostgreSQL stream backup failed for ${dbName}: ${result.stderr.slice(-500)}` +
        (cleanupPending ? ' Partial snapshot cleanup is pending.' : ''));
    }
    return { snapshotId, sizeBytes };
  }

  private async restorePostgresStream(
    base: string[], env: Record<string, string>, snapshotId: string,
    sourceName: string, targetName: string,
  ): Promise<void> {
    const child = spawn('restic', [...base, 'dump', '--no-cache', snapshotId, `/${sourceName}.sql`], {
      env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    const tracked = childProcessRegistry.track(child, 'restic-db-restore', { processGroup: true });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16 * 1024);
    });
    const exit = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(
        new Error(`restic dump failed: ${stderr || `exit ${code}`}`),
      ));
    });
    const timer = setTimeout(() => { tracked.terminate(0).catch(() => undefined); }, RESTIC_OPS.CHECK_TIMEOUT_MS);
    try {
      await Promise.all([pgRestoreFromReadable(targetName, child.stdout, [], exit), exit]);
    } catch (error) {
      await tracked.terminate(0);
      await exit.catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
      tracked.untrack();
    }
  }

  private async snapshotContainsPaths(
    base: string[],
    env: Record<string, string>,
    snapshotId: string,
    requiredPaths: string[],
  ): Promise<boolean> {
    if (requiredPaths.length === 0) return true;
    const result = await this.executor.execute(
      'restic',
      [...base, 'ls', snapshotId, '--json', '--', ...requiredPaths],
      { env, timeout: 120_000, allowFailure: true },
    );
    if (result.exitCode !== 0) {
      throw new Error(`Restic snapshot validation failed: ${result.stderr.slice(-500)}`);
    }

    const found = new Set<string>();
    for (const line of result.stdout.split('\n')) {
      try {
        const entry = JSON.parse(line) as {
          message_type?: string;
          struct_type?: string;
          path?: string;
        };
        // `restic backup --json` uses message_type, while `restic ls --json`
        // uses struct_type. Accept both to support the installed/restored CLI.
        const entryType = entry.struct_type ?? entry.message_type;
        if (entryType === 'node' && entry.path) {
          found.add(path.resolve('/', entry.path));
        }
      } catch {
        // Restic may print a non-JSON diagnostic line.
      }
    }
    return requiredPaths.every((required) =>
      found.has(path.resolve(required)),
    );
  }

  // ---------------------------------------------------------------------------
  // Backup произвольных путей (для SERVER_PATH и PANEL_DATA scope'ов).
  //
  // Не использует siteName, не дампит БД, не имеет рекапсии по type. Просто
  // restic backup путей, которые передал API. repoName используется как
  // идентификатор репозитория (под него создаётся отдельный sub-folder в S3/LOCAL),
  // а также как тег `repo:<repoName>` для фильтрации снапшотов.
  // ---------------------------------------------------------------------------

  async backupPaths(
    params: {
      repoName: string;
      paths: string[];
      excludePaths: string[];
      tags?: string[];
      storage: ResticStorage;
    },
    onProgress: ProgressFn,
  ): Promise<{ success: boolean; snapshotId?: string; sizeBytes?: number; error?: string }> {
    const { repoName, paths, excludePaths, storage } = params;
    const tags = params.tags || [`repo:${repoName}`];

    try {
      onProgress(5);

      const ensure = await this.ensureRepoInit(repoName, storage);
      if (!ensure.success) {
        return { success: false, error: ensure.error };
      }
      const base = this.buildResticBaseArgs(repoName, storage);
      const env = this.buildEnv(storage);

      onProgress(15);

      if (paths.length === 0) {
        return { success: false, error: 'Нет путей для бэкапа' };
      }

      const args = [...base, 'backup', '--no-cache', '--json'];
      for (const t of tags) args.push('--tag', t);
      for (const ex of excludePaths) args.push('--exclude', ex);
      args.push(...paths);

      let snapshotId: string | undefined;
      let totalBytes = 0;

      const result = await this.runResticStreaming(args, env, (line, stream) => {
        if (stream !== 'stdout') return;
        try {
          const msg = JSON.parse(line) as {
            message_type?: string;
            percent_done?: number;
            snapshot_id?: string;
            total_bytes_processed?: number;
          };
          if (msg.message_type === 'status' && typeof msg.percent_done === 'number') {
            onProgress(15 + Math.round(msg.percent_done * 80));
          } else if (msg.message_type === 'summary') {
            if (msg.snapshot_id) snapshotId = msg.snapshot_id;
            if (msg.total_bytes_processed) totalBytes = msg.total_bytes_processed;
          }
        } catch {
          /* не JSON */
        }
      });

      if (result.exitCode !== 0) {
        if (snapshotId) {
          await this.executor.execute('restic', [...base, 'forget', '--no-cache', snapshotId],
            { env, timeout: 60_000, allowFailure: true });
        }
        return { success: false, error: `restic backup failed: ${result.stderr.substring(0, 500)}` };
      }

      if (!snapshotId || !/^[a-f0-9]{64}$/.test(snapshotId)) {
        return { success: false, error: 'Restic did not confirm a snapshot ID; repository reconciliation is required' };
      }
      onProgress(100);
      return { success: true, snapshotId, sizeBytes: totalBytes };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Snapshots list
  // ---------------------------------------------------------------------------

  async listSnapshots(
    siteName: string,
    storage: ResticStorage,
  ): Promise<{ success: boolean; snapshots?: ResticSnapshot[]; error?: string }> {
    try {
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      // Read-only listing: one restic run without the repository lock. The
      // former init check, stale-lock cleanup and locked listing were three
      // runs, which took minutes on S3 providers with slow requests.
      const r = await this.executor.execute(
        'restic',
        [...base, 'snapshots', '--json', '--no-lock', '--tag', `site:${siteName}`],
        { env, timeout: RESTIC_READ_TIMEOUT_MS, allowFailure: true },
      );
      if (r.exitCode !== 0) {
        if (!/wrong password/i.test(r.stderr) && RESTIC_REPO_MISSING_RE.test(r.stderr)) {
          return { success: true, snapshots: [] };
        }
        return { success: false, error: resticFailure('snapshots', r) };
      }
      const snapshots = JSON.parse(r.stdout) as ResticSnapshot[];
      return { success: true, snapshots };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  async listRepositorySnapshots(
    repoName: string,
    storage: ResticStorage,
  ): Promise<{ success: boolean; snapshots?: ResticSnapshot[]; error?: string }> {
    try {
      const base = this.buildResticBaseArgs(repoName, storage);
      const env = this.buildEnv(storage);
      const r = await this.executor.execute(
        'restic',
        [...base, 'snapshots', '--json', '--tag', `repo:${repoName}`],
        { env, timeout: 60_000, allowFailure: true },
      );
      if (r.exitCode !== 0) {
        return { success: false, error: r.stderr.substring(0, 500) };
      }
      return { success: true, snapshots: JSON.parse(r.stdout) as ResticSnapshot[] };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Restore
  // ---------------------------------------------------------------------------

  async restore(params: {
    backupId: string;
    restoreId: string;
    siteName: string;
    snapshotId: string;
    rootPath: string;
    cleanup?: boolean; // чистое восстановление
    databases?: Array<{ name: string; sourceName?: string; type: string }>;
    storage: ResticStorage;
    // scope: FILES_AND_DB | FILES_ONLY | DB_ONLY (по умолчанию FILES_AND_DB)
    scope?: 'FILES_AND_DB' | 'FILES_ONLY' | 'DB_ONLY';
    // selective list (относительные от rootPath). Пусто/undefined — всё.
    // Применяется только если scope включает FILES.
    includePaths?: string[];
  }, onProgress: ProgressFn): Promise<{ success: boolean; error?: string }> {
    const { siteName, snapshotId, rootPath, cleanup, databases, storage } = params;
    const scope = params.scope || 'FILES_AND_DB';
    const restoreFiles = scope === 'FILES_AND_DB' || scope === 'FILES_ONLY';
    const restoreDb = scope === 'FILES_AND_DB' || scope === 'DB_ONLY';
    let restoreTemp: string | null = null;
    try {
      assertSiteBackupId(params.backupId);
      assertSiteBackupId(params.restoreId);
      const includePaths = normalizeRestoreIncludePaths(params.includePaths);
      const targetRoot = path.resolve(rootPath);
      if (
        !path.isAbsolute(rootPath) ||
        !isUnderAllowedSiteRoot(targetRoot) ||
        (fs.existsSync(targetRoot) &&
          !isUnderAllowedSiteRoot(fs.realpathSync(targetRoot)))
      ) {
        throw new Error('Restore target is outside allowed Site roots');
      }
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      onProgress(5);

      // 1. Восстанавливаем в temp-директорию (снапшот содержит rootPath + tmp/*.sql)
      fs.mkdirSync(BACKUP_LOCAL_PATH, { recursive: true, mode: 0o700 });
      restoreTemp = fs.mkdtempSync(
        path.join(
          BACKUP_LOCAL_PATH,
          `restic-restore-${params.backupId}-${params.restoreId}-`,
        ),
      );

      const result = await this.executor.execute(
        'restic',
        [...base, 'restore', '--no-cache', snapshotId, '--target', restoreTemp],
        { env, timeout: 1800_000, allowFailure: true }, // 30 минут
      );

      if (result.exitCode !== 0) {
        throw new Error(
          `restic restore failed: ${result.stderr.substring(0, 500)}`,
        );
      }

      onProgress(50);

      // 2. Восстанавливаем БД из .sql дампов (если есть в снапшоте)
      if (restoreDb) {
        assertSiteBackupId(params.backupId);
        const dbTmpPath = path
          .join(
            restoreTemp,
            BACKUP_LOCAL_PATH,
            'restic-tmp',
            params.backupId,
          )
          .replace(/\/+/g, '/');
        const legacyDbTmpPath = path
          .join(
            restoreTemp,
            BACKUP_LOCAL_PATH,
            'restic-tmp',
            siteName,
          )
          .replace(/\/+/g, '/');
        const referencePath = path.join(
          restoreTemp, BACKUP_LOCAL_PATH, 'restic-dbrefs', `${params.backupId}.json`,
        );
        let dbReferences: Record<string, string> = {};
        if (fs.existsSync(referencePath)) {
          const realReference = fs.realpathSync(referencePath);
          if (!realReference.startsWith(restoreTemp + path.sep) ||
              !fs.statSync(realReference).isFile() || fs.statSync(realReference).size > 64 * 1024) {
            throw new Error('Invalid database reference file');
          }
          const parsed = JSON.parse(fs.readFileSync(realReference, 'utf8')) as {
            version?: number; databases?: Record<string, string>;
          };
          if (parsed.version !== 1 || !parsed.databases || typeof parsed.databases !== 'object') {
            throw new Error('Invalid database reference file');
          }
          dbReferences = parsed.databases;
        }
        if (databases?.length) {
          for (const db of databases) {
            assertDbName(db.name);
            const sourceName = db.sourceName || db.name;
            assertDbName(sourceName);
            const referencedSnapshot = dbReferences[sourceName];
            if (referencedSnapshot !== undefined) {
              if (db.type !== 'POSTGRESQL' || !/^[a-f0-9]{64}$/.test(referencedSnapshot)) {
                throw new Error(`Invalid database snapshot reference for ${sourceName}`);
              }
              await this.restorePostgresStream(base, env, referencedSnapshot, sourceName, db.name);
              continue;
            }
            const dumpFile = [
              path.join(dbTmpPath, `${sourceName}.sql`),
              path.join(legacyDbTmpPath, `${sourceName}.sql`),
            ].find((candidate) => fs.existsSync(candidate));
            if (!dumpFile) {
              throw new Error(`Database dump is missing for ${sourceName}`);
            }

            // Защита: путь должен быть внутри restoreTemp
            const safeDump = path.resolve(dumpFile);
            const realDump = fs.realpathSync(safeDump);
            if (
              !safeDump.startsWith(restoreTemp + path.sep) ||
              !realDump.startsWith(restoreTemp + path.sep) ||
              !fs.statSync(realDump).isFile()
            ) {
              throw new Error(`Invalid database dump path for ${sourceName}`);
            }

            if (db.type === 'POSTGRESQL') {
              await pgRestoreFromFile(this.executor, db.name, realDump);
            } else {
              const cmd = db.type === 'MARIADB' ? 'mariadb' : 'mysql';
              await this.executor.execute(
                cmd,
                ['-u', 'root', db.name, '-e', `source ${realDump}`],
                { timeout: 600_000 },
              );
            }
          }
        }
      }

      onProgress(70);

      // 3. Восстанавливаем файлы сайта (тот сегмент дерева, что был rootPath)
      if (restoreFiles) {
        const extractedRoot = path.join(
          restoreTemp,
          targetRoot.replace(/^\//, ''),
        );
        if (!fs.existsSync(extractedRoot)) {
          throw new Error(`Backup root not found in snapshot: ${targetRoot}`);
        }
        if (includePaths.length === 0) {
          // Без selective: весь корень
          if (cleanup) {
            await this.executor.execute('rsync', [
              '-a', '--delete',
              `${extractedRoot}/`,
              `${targetRoot}/`,
            ], { timeout: 600_000 });
          } else {
            await this.executor.execute(
              'cp',
              ['-a', `${extractedRoot}/.`, targetRoot],
              { timeout: 600_000 },
            );
          }
        } else {
          // Selective: только указанные пути первого уровня (и дальше).
          // Каждый путь rsync'им/cp'им отдельно из extractedRoot/<rel> в rootPath/<rel>.
          for (const rel of includePaths) {
            const src = path.resolve(extractedRoot, rel);
            const dst = path.resolve(targetRoot, rel);
            const extRootResolved = path.resolve(extractedRoot);
            const rootResolved = targetRoot;
            // Защита от traversal: src/dst ДОЛЖНЫ быть СТРОГО ВНУТРИ корней
            // (НЕ равны корню — иначе selective скопирует весь rootPath
            // и --delete снесёт всё лишнее).
            if (
              src === extRootResolved ||
              dst === rootResolved ||
              !src.startsWith(extRootResolved + path.sep) ||
              !dst.startsWith(rootResolved + path.sep)
            ) {
              throw new Error(`Invalid selective restore path: ${rel}`);
            }
            if (!fs.existsSync(src)) {
              throw new Error(`Selected backup path not found: ${rel}`);
            }
            const isDir = fs.statSync(src).isDirectory();
            // Гарантируем что родительская директория цели существует
            await this.executor.execute(
              'mkdir',
              ['-p', path.dirname(dst)],
              { timeout: 30_000 },
            );
            if (isDir) {
              if (cleanup) {
                await this.executor.execute(
                  'rsync',
                  ['-a', '--delete', `${src}/`, `${dst}/`],
                  { timeout: 600_000 },
                );
              } else {
                await this.executor.execute(
                  'rsync',
                  ['-a', `${src}/`, `${dst}/`],
                  { timeout: 600_000 },
                );
              }
            } else {
              await this.executor.execute(
                'cp',
                ['-a', src, dst],
                { timeout: 60_000 },
              );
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
      if (restoreTemp) {
        try {
          fs.rmSync(restoreTemp, { recursive: true, force: true });
        } catch {
          // A later restore uses a unique temp path, so stale data is isolated.
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Export-to-S3 — restic dump --archive tar | upload в exports/<id>.tar
  // Используется для скачивания бэкапа с pre-signed URL (без записи на диск VPS).
  // Только для S3-хранилищ.
  // ---------------------------------------------------------------------------

  async dumpToS3(params: {
    siteName: string;
    snapshotId: string;
    rootPath: string;
    storage: ResticStorage;
    targetKey: string;
  }, onProgress?: (p: { bytesRead: number; bytesUploaded: number; elapsedMs: number }) => void): Promise<{ success: boolean; error?: string; sizeBytes?: number }> {
    if (params.storage.type !== 'S3') {
      return { success: false, error: 'dump-to-s3 поддерживает только S3-хранилища' };
    }
    if (!/^[a-fA-F0-9]{6,64}$/.test(params.snapshotId)) {
      return { success: false, error: 'Некорректный snapshotId' };
    }
    if (!/^exports\/[a-zA-Z0-9._-]+\.tar$/.test(params.targetKey)) {
      return { success: false, error: 'Некорректный targetKey' };
    }

    try {
      console.log(`[restic.dumpToS3] start: site=${params.siteName} snap=${params.snapshotId.slice(0,8)} key=${params.targetKey}`);

      // Проверяем доступность S3 SDK ленивой загрузкой — модуль может
      // отсутствовать в старых сборках агента, но работать без него.
      const sdk: typeof import('@aws-sdk/client-s3') = require('@aws-sdk/client-s3');
      const { S3Client, PutObjectCommand } = sdk;
      let UploadCtor: typeof import('@aws-sdk/lib-storage').Upload | undefined;
      try {
        const libStorage: typeof import('@aws-sdk/lib-storage') = require('@aws-sdk/lib-storage');
        UploadCtor = libStorage.Upload;
        console.log('[restic.dumpToS3] @aws-sdk/lib-storage loaded — will use multipart upload');
      } catch (e) {
        console.warn(`[restic.dumpToS3] @aws-sdk/lib-storage missing: ${(e as Error).message}`);
      }

      const cfg = params.storage.config;
      const bucket = cfg.bucket;
      if (!bucket) return { success: false, error: 'S3 bucket не задан' };
      const region = cfg.region || S3_DEFAULTS.REGION;
      const isCustomEndpoint = !!cfg.endpoint && !/amazonaws\.com/i.test(cfg.endpoint);

      const client = new S3Client({
        region,
        endpoint: cfg.endpoint || undefined,
        forcePathStyle: isCustomEndpoint,
        credentials: {
          accessKeyId: cfg.accessKey || '',
          secretAccessKey: cfg.secretKey || '',
        },
      });

      // Спавним restic dump --archive tar.
      // env изолированно: только PATH/HOME/LANG + restic-специфичные креды.
      // Не пробрасываем весь process.env — снижаем риск утечки секретов
      // агента (AGENT_SECRET и т.п.) в /proc/<pid>/environ дочернего restic'а.
      const baseArgs = this.buildResticBaseArgs(params.siteName, params.storage);
      const env: Record<string, string> = {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || '',
        LANG: process.env.LANG || 'C',
        ...this.buildEnv(params.storage),
      };
      console.log(`[restic.dumpToS3] spawning restic dump: repo=${baseArgs[1]}`);
      // -o s3.connections=32 — параллельные коннекты к S3 backend.
      // Узкое место restic dump = TTFB на каждый range-запрос pack-блобов.
      // Прямой curl показал 8MB/s от S3 firstvds, restic dump — 100KB/s.
      // Подняли с 5 (default) до 32 для перекрытия RTT-задержек множеством
      // параллельных запросов. Память не страдает — connections дешёвые.
      const isS3Repo = params.storage.type === 'S3';
      const proc = spawn('restic', [
        ...baseArgs,
        ...(isS3Repo ? ['-o', 's3.connections=32'] : []),
        'dump', params.snapshotId,
        params.rootPath,
        '--archive', 'tar',
      ], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      // Регистрируем в реестре — на shutdown агента registry убьёт
      // restic SIGTERM'ом, чтобы не оставлять зомби-процессы.
      const procHandle = childProcessRegistry.track(
        proc,
        `restic-dump-to-s3:${params.targetKey.slice(0, 40)}`,
        { processGroup: true },
      );

      let stderrBuf = '';
      proc.stderr.on('data', (d) => {
        const s = d.toString();
        stderrBuf += s;
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
        // Логируем stderr restic'а сразу — чтобы видеть проблемы в реальном времени
        console.log(`[restic.dumpToS3] restic stderr: ${s.trim()}`);
      });

      // uploadedBytes объявлен ниже, но heartbeat читает его — поэтому
      // объявляем тут как closure-переменную.
      let uploadedBytes = 0;

      // Heartbeat: каждые 30s логируем сколько прочитано из stdout — чтобы
      // видеть жив ли pipe (зависший SDK не даст прогресса, и мы поймём это).
      let lastReadBytes = 0;
      let totalReadBytes = 0;
      const startedAt = Date.now();
      proc.stdout.on('data', (chunk: Buffer) => { totalReadBytes += chunk.length; });
      const heartbeat = setInterval(() => {
        const delta = totalReadBytes - lastReadBytes;
        const intervalSec = Math.max(1, Math.round(BACKUP_S3.HEARTBEAT_MS / 1000));
        console.log(
          `[restic.dumpToS3] heartbeat: read=${Math.round(totalReadBytes / 1024 / 1024)}MB (+${Math.round(delta / 1024 / 1024)}MB/${intervalSec}s), uploaded=${Math.round(uploadedBytes / 1024 / 1024)}MB`,
        );
        lastReadBytes = totalReadBytes;
      }, BACKUP_S3.HEARTBEAT_MS);

      // Прогресс-эмиттер каждые 5s — отдельный интервал, чтобы heartbeat-лог не дёргать чаще,
      // а UI не лагал. onProgress передаёт байты обратно к API → in-memory map для polling из UI.
      const progressTick = setInterval(() => {
        if (!onProgress) return;
        try {
          onProgress({
            bytesRead: totalReadBytes,
            bytesUploaded: uploadedBytes,
            elapsedMs: Date.now() - startedAt,
          });
        } catch {
          /* не валим dump из-за ошибки в emit'е */
        }
      }, 5000);

      // CRITICAL: всё, что после setInterval, заворачиваем в try/finally —
      // ранее три ветки (upload.done() failure, FALLBACK_MAX_BYTES, исключение
      // в outer catch) выходили мимо clearInterval(heartbeat) и оставляли
      // навечно живой setInterval, спамящий console каждые 30s.
      try {
        // Multipart upload через @aws-sdk/lib-storage (если доступен) — он сам
        // разруливает back-pressure и ретраи. Иначе — простой PutObject со
        // сборкой в Buffer, что нормально только для маленьких бэкапов.
        if (UploadCtor) {
          console.log(`[restic.dumpToS3] starting multipart upload to ${bucket}/${params.targetKey}`);
          const upload = new UploadCtor({
            client,
            params: {
              Bucket: bucket,
              Key: params.targetKey,
              Body: proc.stdout,
              ContentType: 'application/x-tar',
            },
            // partSize/queueSize конфигурируются через env (BACKUP_S3_PART_SIZE_BYTES,
            // BACKUP_S3_QUEUE_SIZE) — поднимать на быстрых каналах, опускать
            // на слабых VPS.
            partSize: BACKUP_S3.PART_SIZE_BYTES,
            queueSize: BACKUP_S3.QUEUE_SIZE,
          });
          upload.on('httpUploadProgress', (p) => {
            if (typeof p.loaded === 'number') {
              uploadedBytes = p.loaded;
              // Логируем прогресс каждые ~50MB чтобы видеть что не висит
              if (Math.floor(p.loaded / (50 * 1024 * 1024)) > Math.floor((uploadedBytes - (p.part || 1) * 1024 * 1024) / (50 * 1024 * 1024))) {
                console.log(`[restic.dumpToS3] uploaded ~${Math.round(p.loaded / 1024 / 1024)}MB`);
              }
            }
          });
          try {
            await upload.done();
            console.log(`[restic.dumpToS3] upload complete: ${uploadedBytes} bytes`);
          } catch (uErr) {
            console.error(`[restic.dumpToS3] upload failed: ${(uErr as Error).message}`);
            if (!proc.killed) try { proc.kill('SIGTERM'); } catch { /* ignore */ }
            return { success: false, error: `S3 upload failed: ${(uErr as Error).message}` };
          }
        } else {
          // Fallback: накапливаем в память. Для больших бэкапов плохо —
          // в проде установлен lib-storage. Этот путь подстрахует.
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of proc.stdout) {
            chunks.push(chunk as Buffer);
            total += (chunk as Buffer).length;
            if (total > BACKUP_S3.FALLBACK_MAX_BYTES) {
              try { proc.kill('SIGTERM'); } catch { /* ignore */ }
              return {
                success: false,
                error: `lib-storage отсутствует — fallback-ветка ограничена ${Math.round(BACKUP_S3.FALLBACK_MAX_BYTES / 1024 / 1024)}MB`,
              };
            }
          }
          const body = Buffer.concat(chunks);
          await client.send(new PutObjectCommand({
            Bucket: bucket,
            Key: params.targetKey,
            Body: body,
            ContentType: 'application/x-tar',
          }));
          uploadedBytes = total;
        }

        // Ждём завершения процесса restic. Если завершился с ошибкой — это уже
        // после успешного upload-а, странно но возможно (ошибка в самом конце
        // потока). Сообщаем об ошибке, но объект остаётся (оператор может
        // удалить через API).
        const exit: number = await new Promise((resolve) => {
          if (proc.exitCode !== null) resolve(proc.exitCode);
          else proc.on('exit', (code) => resolve(code ?? 1));
        });
        if (exit !== 0) {
          return {
            success: false,
            error: `restic dump exit ${exit}: ${stderrBuf.slice(0, 500)}`,
            sizeBytes: uploadedBytes,
          };
        }

        return { success: true, sizeBytes: uploadedBytes };
      } finally {
        clearInterval(heartbeat);
        clearInterval(progressTick);
        // Снимаем с реестра — process.on('exit') уже это делает,
        // но явный untrack защищает от race при упавшем upload (когда
        // proc не завершился, а мы ушли).
        procHandle.untrack();
        // Если процесс жив — добиваем его, чтобы не оставлять зомби.
        if (proc.exitCode === null && !proc.killed) {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        }
      }
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Listing tree (для UI selective restore — первый уровень rootPath)
  // ---------------------------------------------------------------------------

  /**
   * Возвращает листинг первого уровня rootPath внутри снапшота: имя, тип, размер.
   * Размер для директорий — сумма размеров всех файлов внутри (агрегируется здесь).
   * Используется для UI диалога восстановления с чекбоксами.
   */
  async listTopLevel(params: {
    siteName: string;
    snapshotId: string;
    rootPath: string;
    storage: ResticStorage;
  }): Promise<{
    success: boolean;
    error?: string;
    items?: Array<{ name: string; type: 'dir' | 'file'; size: number }>;
  }> {
    try {
      const { siteName, snapshotId, rootPath, storage } = params;
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      // restic ls --long --json --recursive — NDJSON листинг рекурсивно.
      // БЕЗ --recursive restic ls показывает только прямое содержимое
      // директории (файлы первого уровня, без вложенных), и тогда размеры
      // папок не агрегируются — они остаются 0. С --recursive получаем
      // ВСЕ файлы внутри rootPath, и наш агрегатор корректно суммирует.
      //
      // Стримим через executeStreaming с discardOutputBuffer:true, парсим NDJSON
      // построчно в onLine — иначе на больших репах stdout > 10 MB и execFile
      // падает с "stdout maxBuffer length exceeded".
      const rootPrefix = rootPath.replace(/\/+$/, '');
      // Map от имени первого уровня к { type, size }. type определяется по записи самого первого уровня.
      const byTop = new Map<string, { type: 'dir' | 'file'; size: number }>();

      const result = await this.executor.executeStreaming(
        'restic',
        [...base, 'ls', '--long', '--json', '--recursive', snapshotId, rootPath],
        {
          env,
          timeout: RESTIC_OPS.LS_TIMEOUT_MS,
          discardOutputBuffer: true,
          onLine: (line, stream) => {
            if (stream !== 'stdout') return;
            if (!line.trim()) return;
            let obj: { name?: string; type?: string; path?: string; size?: number };
            try { obj = JSON.parse(line); } catch { return; }
            // Snapshot-метадата идёт первой строкой (там нет path/name) — пропускаем.
            if (!obj.path || typeof obj.path !== 'string') return;
            if (!obj.name || typeof obj.name !== 'string') return;
            if (!obj.path.startsWith(rootPrefix + '/')) return;
            const rel = obj.path.slice(rootPrefix.length + 1);
            if (!rel) return;
            const top = rel.split('/')[0];
            if (!top) return;
            const isThisLevel = !rel.includes('/');
            const fileSize = typeof obj.size === 'number' ? obj.size : 0;
            const isFile = obj.type === 'file';
            const existing = byTop.get(top);
            if (isThisLevel) {
              const t = obj.type === 'dir' ? 'dir' : 'file';
              byTop.set(top, {
                type: t,
                size: (existing?.size || 0) + (t === 'file' ? fileSize : 0),
              });
            } else {
              if (!existing) {
                byTop.set(top, { type: 'dir', size: isFile ? fileSize : 0 });
              } else if (isFile) {
                existing.size += fileSize;
              }
            }
          },
        },
      );
      if (result.exitCode !== 0) {
        return { success: false, error: `restic ls failed: ${result.stderr.substring(0, 500)}` };
      }

      const items = Array.from(byTop.entries())
        .map(([name, v]) => ({ name, type: v.type, size: v.size }))
        .sort((a, b) => {
          // папки сначала, потом по имени
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      return { success: true, items };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Forget / Prune (retention)
  // ---------------------------------------------------------------------------

  async forget(
    siteName: string,
    storage: ResticStorage,
    policy: RetentionPolicy,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      const args = [
        ...base,
        'forget',
        '--no-cache',
        '--tag',
        `site:${siteName}`,
        '--host', os.hostname(),
        '--group-by', 'host,tags',
      ];

      // Если ни одного keep-* не задано — не запускаем, иначе restic удалит всё.
      if (!appendRetentionPolicyArgs(args, policy)) return { success: true };

      const r = await this.executor.execute('restic', args, {
        env,
        timeout: TIMEOUTS.RESTIC,
        allowFailure: true,
      });
      if (r.exitCode !== 0) {
        return { success: false, error: r.stderr.substring(0, 500) };
      }
      await this.sweepUnreferencedSiteDatabases(base, env, siteName);
      await this.pruneRepository(base, env);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  /**
   * `restic unlock` без --remove-all удаляет только протухшие локи: старше
   * 30 минут (живые процессы restic обновляют свои локи каждые 5 минут) или
   * принадлежащие мёртвому PID на этом же хосте. Живые операции не задеваются.
   */
  private async clearStaleLocks(base: string[], env: Record<string, string>): Promise<void> {
    const result = await this.executor.execute('restic', [...base, 'unlock', '--no-cache'], {
      env, timeout: 120_000, allowFailure: true,
    });
    if (result.exitCode !== 0) {
      console.warn(`[restic] unlock failed: ${result.stderr.slice(-300)}`);
    }
  }

  private async pruneRepository(base: string[], env: Record<string, string>): Promise<void> {
    const result = await this.executor.execute('restic', [...base, 'prune', '--no-cache'], {
      env, timeout: RESTIC_OPS.MAINTENANCE_TIMEOUT_MS, allowFailure: true,
    });
    if (result.exitCode !== 0) throw new Error(`Restic prune failed: ${result.stderr.slice(-500)}`);
  }

  /** DB streams use a distinct tag. Keep exactly those referenced by retained
   * site snapshots; a 24h grace period protects backups still in progress. */
  private async sweepUnreferencedSiteDatabases(
    base: string[], env: Record<string, string>, siteName: string,
  ): Promise<void> {
    const list = async (tag: string): Promise<ResticSnapshot[]> => {
      const result = await this.executor.execute('restic',
        [...base, 'snapshots', '--json', '--tag', tag],
        { env, timeout: 120_000, allowFailure: true });
      if (result.exitCode !== 0) throw new Error(`Restic database retention inventory failed: ${result.stderr.slice(-500)}`);
      const parsed: unknown = JSON.parse(result.stdout);
      if (!Array.isArray(parsed)) throw new Error('Restic database retention inventory is invalid');
      return parsed as ResticSnapshot[];
    };
    const dbSnapshots = await list(`site-db:${siteName}`);
    if (dbSnapshots.length === 0) return;
    const retained = new Set<string>();
    const siteSnapshots = await list(`site:${siteName}`);
    for (const snapshot of siteSnapshots) {
      if (!/^[a-f0-9]{64}$/.test(snapshot.id) || !Array.isArray(snapshot.paths)) {
        throw new Error('Site snapshot inventory is invalid');
      }
      for (const refPath of snapshot.paths.filter((p) =>
        typeof p === 'string' && /\/restic-dbrefs\/[0-9a-f-]{36}\.json$/.test(p))) {
        const dump = await this.executor.execute('restic',
          [...base, 'dump', '--no-cache', snapshot.id, refPath],
          { env, timeout: 120_000, allowFailure: true });
        if (dump.exitCode !== 0 || Buffer.byteLength(dump.stdout) > 64 * 1024) {
          throw new Error(`Cannot inspect database references in site snapshot ${snapshot.id}`);
        }
        const refs = JSON.parse(dump.stdout) as { version?: number; databases?: Record<string, string> };
        if (refs.version !== 1 || !refs.databases || typeof refs.databases !== 'object') {
          throw new Error(`Invalid database references in site snapshot ${snapshot.id}`);
        }
        for (const id of Object.values(refs.databases)) {
          if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
            throw new Error(`Invalid database snapshot id in site snapshot ${snapshot.id}`);
          }
          retained.add(id);
        }
      }
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const unused = dbSnapshots.filter((snapshot) => {
      if (!/^[a-f0-9]{64}$/.test(snapshot.id) || !Number.isFinite(Date.parse(snapshot.time))) {
        throw new Error('Database snapshot inventory is invalid');
      }
      return snapshot.hostname === os.hostname() && !retained.has(snapshot.id) && Date.parse(snapshot.time) < cutoff;
    }).map((snapshot) => snapshot.id);
    if (unused.length === 0) return;
    const removed = await this.executor.execute('restic',
      [...base, 'forget', ...unused, '--no-cache'],
      { env, timeout: TIMEOUTS.RESTIC, allowFailure: true });
    if (removed.exitCode !== 0) {
      throw new Error(`Restic database retention failed: ${removed.stderr.slice(-500)}`);
    }
  }

  async forgetRepository(
    repoName: string,
    storage: ResticStorage,
    policy: RetentionPolicy,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const base = this.buildResticBaseArgs(repoName, storage);
      const env = this.buildEnv(storage);
      const args = [
        ...base,
        'forget',
        '--no-cache',
        '--tag',
        `repo:${repoName}`,
        '--host', os.hostname(),
        '--group-by', 'host,tags',
      ];
      if (!appendRetentionPolicyArgs(args, policy)) return { success: true };

      await this.clearStaleLocks(base, env);
      const result = await this.executor.execute('restic', args, {
        env,
        timeout: TIMEOUTS.RESTIC,
        allowFailure: true,
      });
      if (result.exitCode !== 0) {
        return { success: false, error: result.stderr.substring(0, 500) };
      }
      await this.pruneRepository(base, env);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  /**
   * Какие из запрошенных снапшотов реально есть в репозитории (полные ID).
   * restic 0.16 на `forget <полный ID>` грузит файл снапшота напрямую и при
   * его отсутствии (снапшот уже удалила retention, а запись в панели осталась)
   * до 15 минут ретраит «The specified key does not exist» — операция упирается
   * в таймаут. Поэтому сначала сверяемся со списком и забываем только живые.
   */
  private async resolveExistingSnapshots(
    base: string[], env: Record<string, string>, requested: string[],
  ): Promise<string[]> {
    const result = await this.executor.execute('restic',
      [...base, 'snapshots', '--json', '--no-cache'],
      { env, timeout: 300_000, allowFailure: true });
    if (result.exitCode !== 0) {
      throw new Error(`Restic snapshot inventory failed: ${result.stderr.slice(-500)}`);
    }
    const parsed: unknown = JSON.parse(result.stdout || '[]');
    if (!Array.isArray(parsed)) throw new Error('Restic snapshot inventory is invalid');
    const present = parsed.map((snapshot) => {
      const id = (snapshot as { id?: unknown })?.id;
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) {
        throw new Error('Restic snapshot inventory is invalid');
      }
      return id;
    });
    const existing = new Set<string>();
    for (const wanted of requested) {
      const prefix = wanted.toLowerCase();
      const matches = present.filter((id) => id.startsWith(prefix));
      if (matches.length > 1) throw new Error(`Snapshot id ${wanted} is ambiguous`);
      if (matches.length === 1) existing.add(matches[0]);
    }
    return [...existing];
  }

  // ---------------------------------------------------------------------------
  // Delete single snapshot
  // ---------------------------------------------------------------------------

  async deleteSnapshot(
    siteName: string,
    snapshotId: string,
    storage: ResticStorage,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);
      if (!/^[a-f0-9]+$/i.test(snapshotId)) {
        return { success: false, error: 'Invalid snapshot id' };
      }

      await this.clearStaleLocks(base, env);
      const existing = await this.resolveExistingSnapshots(base, env, [snapshotId]);
      if (existing.length === 0) return { success: true };
      const r = await this.executor.execute(
        'restic',
        [...base, 'forget', ...existing, '--no-cache'],
        { env, timeout: 600_000, allowFailure: true },
      );
      if (r.exitCode !== 0 && !onlyMissingSnapshotErrors(r.stderr)) {
        return { success: false, error: r.stderr.substring(0, 500) };
      }
      await this.sweepUnreferencedSiteDatabases(base, env, siteName);
      await this.pruneRepository(base, env);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  /**
   * Удалить много снапшотов одного репозитория за один проход: forget пачками
   * и ОДИН prune в конце. deleteSnapshot() делает prune на каждый снапшот —
   * при удалении сайта с сотней снапшотов это часы и таймаут операции.
   * Снапшоты, которых уже нет (их убрала retention), не считаются ошибкой.
   */
  async deleteSnapshots(
    siteName: string,
    snapshotIds: string[],
    storage: ResticStorage,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const ids = [...new Set(snapshotIds)];
      if (ids.length === 0) return { success: true };
      if (ids.some((id) => !/^[a-f0-9]{8,64}$/i.test(id))) {
        return { success: false, error: 'Invalid snapshot id' };
      }
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);
      await this.clearStaleLocks(base, env);
      const existing = await this.resolveExistingSnapshots(base, env, ids);
      if (existing.length < ids.length) {
        console.warn(`[restic] ${siteName}: ${ids.length - existing.length} of ${ids.length} snapshots are already gone`);
      }
      for (let offset = 0; offset < existing.length; offset += RESTIC_FORGET_BATCH) {
        const chunk = existing.slice(offset, offset + RESTIC_FORGET_BATCH);
        const r = await this.executor.execute(
          'restic',
          [...base, 'forget', '--no-cache', ...chunk],
          { env, timeout: 600_000, allowFailure: true },
        );
        if (r.exitCode !== 0 && !onlyMissingSnapshotErrors(r.stderr)) {
          return { success: false, error: r.stderr.substring(0, 500) };
        }
      }
      await this.sweepUnreferencedSiteDatabases(base, env, siteName);
      await this.pruneRepository(base, env);
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Test connection / check
  // ---------------------------------------------------------------------------

  async testConnection(
    siteName: string,
    storage: ResticStorage,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Используем init-ensure: если репы нет, будет init; если есть — snapshots ok.
      const ensure = await this.ensureRepoInit(siteName, storage);
      return ensure;
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Check (verify repo integrity)
  //
  // `restic check` — обход структуры репы, проверка индексов и pack-файлов.
  // `--read-data` — читает и хэширует каждый pack (медленно и дорого по трафику).
  // `--read-data-subset=N%` — читает только часть (для S3/remote — экономит).
  //
  // По умолчанию запускаем без --read-data: только структурная проверка.
  // Подробный режим с subset включается отдельным флагом в scheduler.
  // ---------------------------------------------------------------------------

  async check(
    siteName: string,
    storage: ResticStorage,
    opts?: { readData?: boolean; readDataSubset?: string },
  ): Promise<{ success: boolean; output?: string; error?: string; durationMs: number }> {
    const start = Date.now();
    try {
      // Если репы нет — нечего проверять: считаем не-ошибкой, но success=false.
      // ensureRepoInit создаст пустую репу — тогда check пройдёт (по факту пустая).
      // Решаем проще: не зовём ensureRepoInit, а делаем сразу check — если репы нет,
      // `restic check` выдаст ошибку, которую мы и вернём.
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      const args = [...base, 'check'];
      if (opts?.readData) {
        if (opts.readDataSubset && /^\d{1,3}%?$/.test(opts.readDataSubset)) {
          args.push(`--read-data-subset=${opts.readDataSubset}`);
        } else {
          args.push('--read-data');
        }
      }

      // RESTIC_CHECK_TIMEOUT_MS — для огромных реп можно увеличить.
      const r = await this.executor.execute('restic', args, { env, timeout: RESTIC_OPS.CHECK_TIMEOUT_MS, allowFailure: true });
      const durationMs = Date.now() - start;

      if (r.exitCode === 0) {
        return { success: true, output: r.stdout.substring(0, 4000), durationMs };
      }
      return {
        success: false,
        error: (r.stderr || r.stdout || '').substring(0, 2000) || `restic check exit=${r.exitCode}`,
        output: r.stdout.substring(0, 4000),
        durationMs,
      };
    } catch (err) {
      return {
        success: false,
        error: (err as Error).message,
        durationMs: Date.now() - start,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers: streaming + DB dump (дубликат из BackupExecutor — shared helper мог
  // бы быть, но чтобы не трогать TAR — делаю локально)
  // ---------------------------------------------------------------------------

  private async runResticStreaming(
    args: string[],
    env: Record<string, string>,
    onLine: (line: string, stream: 'stdout' | 'stderr') => void,
    input?: (stdin: Writable) => Promise<void>,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve) => {
      // Изоляция env: только PATH (чтобы найти restic) + restic-специфика.
      // НЕ пробрасываем весь process.env, иначе AGENT_SECRET и др. попадут
      // в /proc/<pid>/environ дочернего restic'а.
      const child = spawn('restic', args, {
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || '',
          ...env,
          LC_ALL: 'C',
          LANG: 'C',
        },
        detached: true,
      });
      // Трекаем в реестре: shutdown агента прибьёт всех восставших.
      // Метка короткая — берём первый осмысленный аргумент (subcommand).
      const subcmd = args.find(
        (a) => !a.startsWith('-') && !/^[A-Za-z0-9+/=:._-]{20,}$/.test(a),
      ) || 'restic';
      const procHandle = childProcessRegistry.track(
        child,
        `restic-stream:${subcmd}`,
        { processGroup: true },
      );

      let stdoutBuf = '';
      let stderrBuf = '';
      let stdoutTail = '';
      let stderrTail = '';
      let inputError = '';
      let timedOut = false;
      let inputDone = !input;
      let childClosed = false;
      let closeCode = 1;
      const finish = () => {
        if (!childClosed || !inputDone) return;
        clearTimeout(timer);
        if (stdoutTail.trim()) onLine(stdoutTail.trim(), 'stdout');
        if (stderrTail.trim()) onLine(stderrTail.trim(), 'stderr');
        stdoutTail = ''; stderrTail = '';
        procHandle.untrack();
        resolve({ stdout: stdoutBuf,
          stderr: inputError || (timedOut ? 'restic operation timed out' : stderrBuf),
          exitCode: inputError ? 1 : closeCode });
      };

      const flush = (chunk: string, tail: string, kind: 'stdout' | 'stderr'): string => {
        const combined = (tail + chunk).slice(-64 * 1024);
        const lines = combined.split('\n');
        const newTail = lines.pop() || '';
        for (const raw of lines) {
          const line = raw.replace(/\r$/, '').trim();
          if (line) onLine(line, kind);
        }
        return newTail;
      };

      child.stdout.on('data', (chunk: Buffer) => {
        const s = chunk.toString('utf8');
        stdoutBuf = (stdoutBuf + s).slice(-64 * 1024);
        stdoutTail = flush(s, stdoutTail, 'stdout');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const s = chunk.toString('utf8');
        stderrBuf = (stderrBuf + s).slice(-64 * 1024);
        stderrTail = flush(s, stderrTail, 'stderr');
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try { if (!childClosed && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
      }, RESTIC_OPS.CHECK_TIMEOUT_MS);

      if (input) {
        input(child.stdin).catch((error: Error) => {
          inputError = error.message;
          try { if (!childClosed && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* ignore */ }
        }).finally(() => { inputDone = true; finish(); });
      } else {
        child.stdin.end();
      }

      child.on('error', (error) => {
        stderrBuf = (stderrBuf + error.message).slice(-64 * 1024);
        childClosed = true;
        finish();
      });

      child.on('close', (code) => {
        closeCode = typeof code === 'number' ? code : 1;
        childClosed = true;
        finish();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Diff: snapshot ↔ snapshot, snapshot ↔ live files
  // ---------------------------------------------------------------------------

  /**
   * Diff между двумя снапшотами одного сайта/репы.
   * Использует `restic diff --json snapA snapB` — поток JSON-событий по файлам:
   *   {"message_type":"change","path":"/...","modifier":"+|-|M|T|U"}
   *   modifier: + добавлен, - удалён, M изменён, T тип изменился, U umask
   *   {"message_type":"statistics", ...}
   *
   * Возвращает плоский список изменений (агрегированный) + статистика.
   * Для файлов с modifier='M' вызывающий может потом запросить content-diff
   * через diffFileBetweenSnapshots().
   */
  async diffSnapshots(params: {
    siteName: string;
    storage: ResticStorage;
    snapshotIdA: string;
    snapshotIdB: string;
  }): Promise<{
    success: boolean;
    error?: string;
    items?: Array<{ path: string; modifier: string }>;
    stats?: {
      changedFiles: number;
      addedFiles: number;
      removedFiles: number;
      addedBytes: number;
      removedBytes: number;
    };
  }> {
    try {
      const { siteName, storage, snapshotIdA, snapshotIdB } = params;
      if (!/^[a-f0-9]+$/i.test(snapshotIdA) || !/^[a-f0-9]+$/i.test(snapshotIdB)) {
        return { success: false, error: 'Invalid snapshot id' };
      }
      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      const r = await this.executor.execute(
        'restic',
        [...base, 'diff', '--json', snapshotIdA, snapshotIdB],
        { env, timeout: RESTIC_OPS.LS_TIMEOUT_MS, allowFailure: true },
      );
      if (r.exitCode !== 0) {
        return { success: false, error: `restic diff failed: ${r.stderr.substring(0, 500)}` };
      }

      const items: Array<{ path: string; modifier: string }> = [];
      let stats = {
        changedFiles: 0,
        addedFiles: 0,
        removedFiles: 0,
        addedBytes: 0,
        removedBytes: 0,
      };

      for (const line of r.stdout.split('\n')) {
        if (!line.trim()) continue;
        let obj: {
          message_type?: string;
          path?: string;
          modifier?: string;
          changed_files?: number;
          added?: { files?: number; bytes?: number };
          removed?: { files?: number; bytes?: number };
        };
        try { obj = JSON.parse(line); } catch { continue; }

        if (obj.message_type === 'change' && obj.path && obj.modifier) {
          items.push({ path: obj.path, modifier: obj.modifier });
        } else if (obj.message_type === 'statistics') {
          stats = {
            changedFiles: obj.changed_files || 0,
            addedFiles: obj.added?.files || 0,
            removedFiles: obj.removed?.files || 0,
            addedBytes: obj.added?.bytes || 0,
            removedBytes: obj.removed?.bytes || 0,
          };
        }
      }

      return { success: true, items, stats };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  /**
   * Diff: снапшот vs текущие live-файлы сайта.
   * Делаем рекурсивный обход: тянем `restic ls --recursive --long --json` по
   * указанному rootPath снапшота, сравниваем с реальной ФС по {liveRoot}/{rel}.
   *
   * Алгоритм:
   *   1) Собираем мапу snapshot {relPath → {type, size}} из restic ls.
   *   2) Идём по реальной ФС (rsync-like walker) — считаем live-файлы.
   *   3) Сравниваем:
   *        - есть в снапе, нет вживую → '-'
   *        - нет в снапе, есть вживую → '+'
   *        - размер отличается → 'M' (более глубокое сравнение по размеру/mtime)
   *        - совпадает по размеру → пропускаем (файлы скорее всего идентичны)
   *
   * Это быстрая эвристика. Для точного content-diff конкретного файла →
   * diffFileWithLive().
   */
  async diffSnapshotWithLive(params: {
    siteName: string;
    storage: ResticStorage;
    snapshotId: string;
    snapshotRoot: string; // путь внутри снапа, относительно которого diff
    liveRoot: string;     // соответствующий путь в реальной ФС
  }): Promise<{
    success: boolean;
    error?: string;
    items?: Array<{ path: string; modifier: string }>;
    stats?: {
      changedFiles: number;
      addedFiles: number;
      removedFiles: number;
    };
  }> {
    try {
      const { siteName, storage, snapshotId, snapshotRoot, liveRoot } = params;
      if (!/^[a-f0-9]+$/i.test(snapshotId)) {
        return { success: false, error: 'Invalid snapshot id' };
      }
      // Безопасность: liveRoot — должен быть под SITES_BASE (валидируем по фикс. префиксу).
      // restic dump на бэк не пишет, но live-walker читает реальные файлы — паранойя
      // защищает от случайного '/etc' от баги выше по стеку.
      if (!liveRoot.startsWith('/') || liveRoot.includes('..')) {
        return { success: false, error: 'Invalid liveRoot' };
      }

      const base = this.buildResticBaseArgs(siteName, storage);
      const env = this.buildEnv(storage);

      // 1) Снапшот → мапа. Стримим NDJSON, чтоб не упереться в maxBuffer.
      const snapPrefix = snapshotRoot.replace(/\/+$/, '');
      const snapMap = new Map<string, { type: 'file' | 'dir'; size: number }>();
      const ls = await this.executor.executeStreaming(
        'restic',
        [...base, 'ls', '--long', '--json', '--recursive', snapshotId, snapshotRoot],
        {
          env,
          timeout: RESTIC_OPS.LS_TIMEOUT_MS,
          discardOutputBuffer: true,
          onLine: (line, stream) => {
            if (stream !== 'stdout') return;
            if (!line.trim()) return;
            let obj: { name?: string; type?: string; path?: string; size?: number };
            try { obj = JSON.parse(line); } catch { return; }
            if (!obj.path || !obj.path.startsWith(snapPrefix + '/')) return;
            const rel = obj.path.slice(snapPrefix.length + 1);
            if (!rel) return;
            if (obj.type !== 'file' && obj.type !== 'dir') return;
            snapMap.set(rel, {
              type: obj.type as 'file' | 'dir',
              size: typeof obj.size === 'number' ? obj.size : 0,
            });
          },
        },
      );
      if (ls.exitCode !== 0) {
        return { success: false, error: `restic ls failed: ${ls.stderr.substring(0, 500)}` };
      }

      // 2) Live → мапа.
      const liveMap = new Map<string, { type: 'file' | 'dir'; size: number }>();
      const walk = async (absDir: string, relDir: string): Promise<void> => {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(absDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const abs = path.join(absDir, e.name);
          const rel = relDir ? `${relDir}/${e.name}` : e.name;
          if (e.isDirectory()) {
            liveMap.set(rel, { type: 'dir', size: 0 });
            await walk(abs, rel);
          } else if (e.isFile()) {
            try {
              const st = await fs.promises.stat(abs);
              liveMap.set(rel, { type: 'file', size: st.size });
            } catch {
              /* skip — может быть удалён в гонке */
            }
          }
          // симлинки/прочее игнорируем — restic их тоже не сравнивает корректно с ФС
        }
      };
      try {
        await walk(liveRoot, '');
      } catch (err) {
        return { success: false, error: `live walk failed: ${(err as Error).message}` };
      }

      // 3) Сравнение.
      const items: Array<{ path: string; modifier: string }> = [];
      let changedFiles = 0;
      let addedFiles = 0;
      let removedFiles = 0;

      // a) что есть в снапе но нет вживую → '-' (удалён)
      for (const [rel, snapVal] of snapMap) {
        const liveVal = liveMap.get(rel);
        if (!liveVal) {
          items.push({ path: rel, modifier: '-' });
          if (snapVal.type === 'file') removedFiles++;
        } else if (snapVal.type === 'file' && liveVal.type === 'file') {
          // разный размер → M (грубая эвристика)
          if (snapVal.size !== liveVal.size) {
            items.push({ path: rel, modifier: 'M' });
            changedFiles++;
          }
          // одинаковый размер — мы НЕ читаем содержимое (дорого);
          // если юзер захочет content-diff — diffFileWithLive() для конкретного файла
        } else if (snapVal.type !== liveVal.type) {
          items.push({ path: rel, modifier: 'T' });
        }
      }

      // b) что есть вживую но нет в снапе → '+' (добавлен)
      for (const [rel, liveVal] of liveMap) {
        if (!snapMap.has(rel)) {
          items.push({ path: rel, modifier: '+' });
          if (liveVal.type === 'file') addedFiles++;
        }
      }

      // Сортируем: изменённые/добавленные/удалённые по алфавиту.
      items.sort((a, b) => a.path.localeCompare(b.path));

      return {
        success: true,
        items,
        stats: { changedFiles, addedFiles, removedFiles },
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  /**
   * Текстовый diff конкретного файла между двумя снапшотами.
   * - Тянет содержимое обоих через `restic dump <snap> <path>` в tmp-файлы.
   * - Если хотя бы один — бинарный (NUL внутри первых 8KB) → отдаём { binary: true }.
   * - Иначе зовём `diff -u` и возвращаем unified-diff.
   * - Лимит размера файла — 2 МБ (защита от загрузки гигабайтного дампа в RAM).
   */
  async diffFileBetweenSnapshots(params: {
    siteName: string;
    storage: ResticStorage;
    snapshotIdA: string;
    snapshotIdB: string;
    filePath: string;
  }): Promise<{
    success: boolean;
    error?: string;
    binary?: boolean;
    sizeA?: number;
    sizeB?: number;
    unifiedDiff?: string;
    truncated?: boolean;
  }> {
    const { siteName, storage, snapshotIdA, snapshotIdB, filePath } = params;
    if (!/^[a-f0-9]+$/i.test(snapshotIdA) || !/^[a-f0-9]+$/i.test(snapshotIdB)) {
      return { success: false, error: 'Invalid snapshot id' };
    }

    const tmpA = await this.makeTempFile('restic-diff-a-');
    const tmpB = await this.makeTempFile('restic-diff-b-');
    try {
      await this.dumpToFile(siteName, storage, snapshotIdA, filePath, tmpA);
      await this.dumpToFile(siteName, storage, snapshotIdB, filePath, tmpB);
      return await this.computeUnifiedDiff(tmpA, tmpB);
    } catch (err) {
      return { success: false, error: (err as Error).message };
    } finally {
      await fs.promises.unlink(tmpA).catch(() => {});
      await fs.promises.unlink(tmpB).catch(() => {});
    }
  }

  /**
   * Текстовый diff: версия из снапа vs текущий live-файл.
   * filePath — путь внутри снапа (абсолютный, так как restic так хранит);
   * livePath — реальный путь на ФС.
   */
  async diffFileWithLive(params: {
    siteName: string;
    storage: ResticStorage;
    snapshotId: string;
    snapshotFilePath: string;
    livePath: string;
  }): Promise<{
    success: boolean;
    error?: string;
    binary?: boolean;
    sizeA?: number;
    sizeB?: number;
    unifiedDiff?: string;
    truncated?: boolean;
  }> {
    const { siteName, storage, snapshotId, snapshotFilePath, livePath } = params;
    if (!/^[a-f0-9]+$/i.test(snapshotId)) {
      return { success: false, error: 'Invalid snapshot id' };
    }
    if (!livePath.startsWith('/') || livePath.includes('..')) {
      return { success: false, error: 'Invalid livePath' };
    }

    const tmpSnap = await this.makeTempFile('restic-diff-snap-');
    try {
      await this.dumpToFile(siteName, storage, snapshotId, snapshotFilePath, tmpSnap);

      // live может не существовать — это валидный кейс ("файл удалён локально")
      let liveExists = true;
      try {
        await fs.promises.access(livePath, fs.constants.F_OK);
      } catch {
        liveExists = false;
      }

      if (!liveExists) {
        const stA = await fs.promises.stat(tmpSnap);
        return {
          success: true,
          binary: false,
          sizeA: stA.size,
          sizeB: 0,
          unifiedDiff: `--- ${snapshotFilePath} (snapshot)\n+++ ${livePath} (live, missing)\n@@ file removed live @@\n`,
        };
      }

      return await this.computeUnifiedDiff(tmpSnap, livePath);
    } catch (err) {
      return { success: false, error: (err as Error).message };
    } finally {
      await fs.promises.unlink(tmpSnap).catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Diff helpers
  // ---------------------------------------------------------------------------

  private static readonly DIFF_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2MB

  private async makeTempFile(prefix: string): Promise<string> {
    const name = `${prefix}${randomBytes(8).toString('hex')}`;
    return path.join(os.tmpdir(), name);
  }

  /**
   * Стримит `restic dump <snap> <path>` в файл, ограничивая размер.
   * Если файл больше DIFF_MAX_FILE_BYTES — обрезается, и помечается truncated.
   */
  private async dumpToFile(
    siteName: string,
    storage: ResticStorage,
    snapshotId: string,
    filePath: string,
    outputPath: string,
  ): Promise<{ truncated: boolean; size: number }> {
    const base = this.buildResticBaseArgs(siteName, storage);
    const env = this.buildEnv(storage);

    return new Promise((resolve, reject) => {
      const child = spawn('restic', [...base, 'dump', snapshotId, filePath], {
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || '',
          ...env,
          LC_ALL: 'C',
          LANG: 'C',
        },
        detached: true,
      });
      const procHandle = childProcessRegistry.track(
        child,
        `restic-dump:${snapshotId.substring(0, 8)}`,
        { processGroup: true },
      );

      const out = fs.createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
      let written = 0;
      let truncated = false;
      let stderrBuf = '';

      child.stdout.on('data', (chunk: Buffer) => {
        if (truncated) return;
        const remaining = ResticExecutor.DIFF_MAX_FILE_BYTES - written;
        if (remaining <= 0) {
          truncated = true;
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          return;
        }
        if (chunk.length > remaining) {
          out.write(chunk.subarray(0, remaining));
          written += remaining;
          truncated = true;
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        } else {
          out.write(chunk);
          written += chunk.length;
        }
      });
      child.stderr.on('data', (c: Buffer) => { stderrBuf += c.toString('utf8'); });

      const finalize = (code: number | null) => {
        out.end(() => {
          procHandle.untrack();
          if (truncated || code === 0) {
            resolve({ truncated, size: written });
          } else {
            reject(new Error(`restic dump exit=${code}: ${stderrBuf.substring(0, 500)}`));
          }
        });
      };
      child.on('error', (err) => {
        procHandle.untrack();
        out.end();
        reject(err);
      });
      child.on('close', finalize);

      // hard timeout — 60s на дамп одного файла должно хватать
      setTimeout(() => {
        if (!child.killed) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, 60_000);
    });
  }

  /**
   * Запускает `diff -u a b`. Перед этим определяет binary (NUL в первых 8KB)
   * и ограничивает по размеру.
   */
  private async computeUnifiedDiff(
    pathA: string,
    pathB: string,
  ): Promise<{
    success: boolean;
    binary?: boolean;
    sizeA?: number;
    sizeB?: number;
    unifiedDiff?: string;
    truncated?: boolean;
    error?: string;
  }> {
    const stA = await fs.promises.stat(pathA).catch(() => null);
    const stB = await fs.promises.stat(pathB).catch(() => null);
    const sizeA = stA?.size || 0;
    const sizeB = stB?.size || 0;

    const truncated =
      sizeA >= ResticExecutor.DIFF_MAX_FILE_BYTES ||
      sizeB >= ResticExecutor.DIFF_MAX_FILE_BYTES;

    // Бинарь-чек: читаем первые 8KB из каждого, ищем NUL.
    const isBinary = async (p: string): Promise<boolean> => {
      try {
        const fd = await fs.promises.open(p, 'r');
        try {
          const buf = Buffer.alloc(8192);
          const { bytesRead } = await fd.read(buf, 0, 8192, 0);
          for (let i = 0; i < bytesRead; i++) {
            if (buf[i] === 0) return true;
          }
          return false;
        } finally {
          await fd.close();
        }
      } catch {
        return false;
      }
    };

    if ((await isBinary(pathA)) || (await isBinary(pathB))) {
      return { success: true, binary: true, sizeA, sizeB, truncated };
    }

    // diff -u: exit 0 = идентичны, 1 = разные (норма), 2+ = реальная ошибка.
    // allowFailure обязателен — иначе CommandError бросится на любых различиях.
    const r = await this.executor.execute('diff', ['-u', pathA, pathB], {
      timeout: 30_000,
      allowFailure: true,
    });
    if (r.exitCode > 1) {
      return {
        success: false,
        error: `diff exit=${r.exitCode}: ${r.stderr.substring(0, 500)}`,
      };
    }
    return {
      success: true,
      binary: false,
      sizeA,
      sizeB,
      unifiedDiff: r.stdout,
      truncated,
    };
  }

  // ---------------------------------------------------------------------------
  // dumpDatabase (legacy — for backup execution)
  // ---------------------------------------------------------------------------

  private async dumpDatabase(
    name: string,
    type: string,
    outputPath: string,
    excludeTableData?: string[],
  ): Promise<void> {
    // Логика дампа (вкл. двухпроходную схему «пропуск данных, но не CREATE»)
    // вынесена в shared-хелпер — общий с BackupExecutor (DRY).
    await dumpDatabaseToFile(this.executor, name, type, outputPath, excludeTableData);
  }
}
