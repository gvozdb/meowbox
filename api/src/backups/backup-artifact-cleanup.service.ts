import { Injectable, Logger } from '@nestjs/common';
import { safeErrorMessage } from '@meowbox/shared';
import { AgentRelayService } from '../gateway/agent-relay.service';
import { PrismaService } from '../common/prisma.service';
import { BackupStorageType } from '../common/enums';
import { parseJsonObject } from '../common/json-array';
import { StorageLocationsService } from '../storage-locations/storage-locations.service';
import { BackupExportsService } from './backup-exports.service';
import { RESTIC_RETENTION_TIMEOUT_MS } from './restic-retention.constants';

export interface SiteBackupArtifactCleanupOptions {
  removeLocal: boolean;
  removeRestic: boolean;
  removeRemote: boolean;
  strict: boolean;
}

export interface BackupArtifactRow {
  id: string;
  engine: string;
  filePath: string;
  storageType: string | null;
  resticSnapshotId: string | null;
  storageLocationId: string | null;
  storageLocation: { id: string; type: string } | null;
  config: { storageType: string | null; storageConfig: string | null } | null;
}

type BackupAgentStorage = {
  type: string;
  config: Record<string, string>;
  resticPassword: string | null;
};

@Injectable()
export class BackupArtifactCleanupService {
  private readonly logger = new Logger(BackupArtifactCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentRelay: AgentRelayService,
    private readonly storageLocations: StorageLocationsService,
    private readonly backupExports: BackupExportsService,
  ) {}

  private storageType(backup: BackupArtifactRow): string | null {
    return (
      backup.storageLocation?.type ||
      backup.storageType ||
      backup.config?.storageType ||
      null
    );
  }

  private async storageForAgent(
    backup: BackupArtifactRow,
    cache?: Map<string, BackupAgentStorage>,
  ): Promise<BackupAgentStorage | null> {
    const locationId = backup.storageLocationId || backup.storageLocation?.id;
    if (locationId) {
      const cached = cache?.get(locationId);
      if (cached) return cached;
      const storage = await this.storageLocations.getFullConfigForAgent(locationId);
      cache?.set(locationId, storage);
      return storage;
    }
    const type = this.storageType(backup);
    if (!type) return null;
    return {
      type,
      config: parseJsonObject<Record<string, string>>(
        backup.config?.storageConfig,
        {},
      ),
      resticPassword: null,
    };
  }

  private async step(
    subjectId: string,
    label: string,
    strict: boolean,
    action: () => Promise<void | {
      success: boolean;
      error?: string;
      data?: { success?: boolean; error?: string };
    }>,
  ): Promise<boolean> {
    try {
      const result = await action();
      if (result && (result.success !== true || result.data?.success === false)) {
        throw new Error(result.error || result.data?.error || `${label} cleanup failed`);
      }
      return true;
    } catch (error) {
      const message = safeErrorMessage(error, `${label} cleanup failed`);
      if (strict) throw new Error(`Backup ${subjectId}: ${message}`);
      this.logger.warn(`Backup ${subjectId} ${label} cleanup failed: ${message}`);
      return false;
    }
  }

  async cleanupBackupArtifacts(
    backup: BackupArtifactRow,
    siteName: string,
    options: SiteBackupArtifactCleanupOptions,
    storageCache?: Map<string, BackupAgentStorage>,
    cleanupExports = true,
    resticAlreadyRemoved = false,
  ): Promise<{ allArtifactsSelected: boolean }> {
    const storageType = this.storageType(backup);
    // Restic filePath is a snapshot reference, not an archive path.
    const hasFile = backup.engine !== 'RESTIC' && backup.filePath.trim().length > 0;
    const localFile =
      hasFile &&
      (storageType === BackupStorageType.LOCAL ||
        (!storageType && backup.filePath.startsWith('/')));
    const remoteFile = hasFile && !localFile;
    let allArtifactsSelected = options.removeRemote;

    if (backup.resticSnapshotId && !resticAlreadyRemoved) {
      if (!options.removeRestic) {
        allArtifactsSelected = false;
      } else {
        await this.step(
          backup.id,
          'Restic snapshot',
          options.strict,
          async () => {
            if (!this.agentRelay.isAgentConnected()) {
              throw new Error('Agent is offline');
            }
            const storage = await this.storageForAgent(backup, storageCache);
            if (!storage?.resticPassword) {
              throw new Error('Restic storage credentials are unavailable');
            }
            return this.agentRelay.emitToAgent(
              'restic:delete-snapshot',
              {
                siteName,
                snapshotId: backup.resticSnapshotId,
                storage: {
                  type: storage.type,
                  config: storage.config,
                  password: storage.resticPassword,
                },
              },
              RESTIC_RETENTION_TIMEOUT_MS,
            );
          },
        );
      }
    }

    if (localFile) {
      if (!options.removeLocal) {
        allArtifactsSelected = false;
      } else {
        await this.step(
          backup.id,
          'local file',
          options.strict,
          async () => {
            if (!this.agentRelay.isAgentConnected()) {
              throw new Error('Agent is offline');
            }
            return this.agentRelay.emitToAgent('backup:delete-file', {
              filePath: backup.filePath,
            });
          },
        );
      }
    }

    if (remoteFile) {
      if (!options.removeRemote) {
        allArtifactsSelected = false;
      } else {
        await this.step(
          backup.id,
          'remote file',
          options.strict,
          async () => {
            if (!this.agentRelay.isAgentConnected()) {
              throw new Error('Agent is offline');
            }
            const storage = await this.storageForAgent(backup, storageCache);
            if (!storage) {
              throw new Error('Remote storage configuration is unavailable');
            }
            return this.agentRelay.emitToAgent(
              'backup:delete-remote',
              {
                filePath: backup.filePath,
                storageConfig: storage.config,
              },
              60_000,
            );
          },
        );
      }
    }

    if (options.removeRemote && cleanupExports) {
      await this.step(backup.id, 'export', options.strict, () =>
        this.backupExports.cleanupArtifactsForBackup(backup.id),
      );
    }

    return { allArtifactsSelected };
  }

  async cleanupSiteBackupArtifacts(
    siteId: string,
    siteName: string,
    options: SiteBackupArtifactCleanupOptions,
  ): Promise<{ backups: number; removedRecords: number }> {
    const backups = await this.prisma.backup.findMany({
      where: { siteId },
      include: {
        storageLocation: true,
        config: {
          select: { storageType: true, storageConfig: true },
        },
      },
    });
    let removedRecords = 0;
    const storageCache = new Map<string, BackupAgentStorage>();

    if (options.removeRemote) {
      await this.step(siteId, 'exports', options.strict, () =>
        this.backupExports.cleanupArtifactsForBackups(
          backups.map((backup) => backup.id),
        ),
      );
    }

    const resticRemoved = options.removeRestic
      ? await this.removeSiteResticSnapshotsInBatches(
          siteId,
          siteName,
          backups,
          options.strict,
          storageCache,
        )
      : new Set<string>();

    for (const backup of backups) {
      const cleanup = await this.cleanupBackupArtifacts(
        backup,
        siteName,
        options,
        storageCache,
        false,
        resticRemoved.has(backup.id),
      );
      if (!cleanup.allArtifactsSelected) continue;
      await this.prisma.backup.delete({ where: { id: backup.id } });
      removedRecords += 1;
    }

    return { backups: backups.length, removedRecords };
  }

  /**
   * Restic-снапшоты сайта удаляем пачкой на каждое хранилище: один forget по
   * всем ID и один prune. Поштучный restic:delete-snapshot делает prune на
   * КАЖДЫЙ снапшот — на сотне снапшотов в S3 удаление сайта не укладывалось
   * в дедлайн операции. Возвращает id бэкапов, чьи снапшоты уже удалены.
   */
  private async removeSiteResticSnapshotsInBatches(
    siteId: string,
    siteName: string,
    backups: BackupArtifactRow[],
    strict: boolean,
    storageCache: Map<string, BackupAgentStorage>,
  ): Promise<Set<string>> {
    const groups = new Map<string, BackupArtifactRow[]>();
    for (const backup of backups) {
      // Legacy-бэкапы без storageLocation остаются на поштучном пути.
      const locationId = backup.storageLocationId || backup.storageLocation?.id;
      if (!backup.resticSnapshotId || !locationId) continue;
      const group = groups.get(locationId) ?? [];
      group.push(backup);
      groups.set(locationId, group);
    }

    const removed = new Set<string>();
    for (const [locationId, group] of groups) {
      const ok = await this.step(
        siteId,
        `Restic snapshots (${locationId})`,
        strict,
        async () => {
          if (!this.agentRelay.isAgentConnected()) {
            throw new Error('Agent is offline');
          }
          const storage = await this.storageForAgent(group[0], storageCache);
          if (!storage?.resticPassword) {
            throw new Error('Restic storage credentials are unavailable');
          }
          return this.agentRelay.emitToAgent(
            'restic:delete-snapshots',
            {
              siteName,
              snapshotIds: group.map((backup) => backup.resticSnapshotId),
              storage: {
                type: storage.type,
                config: storage.config,
                password: storage.resticPassword,
              },
            },
            RESTIC_RETENTION_TIMEOUT_MS,
          );
        },
      );
      if (ok) group.forEach((backup) => removed.add(backup.id));
    }
    return removed;
  }
}
