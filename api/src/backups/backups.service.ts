import { traceBackupMemory } from './backup-memory-trace';
import { RetentionSweepState } from './retention-sweep-state';
import { backupCompletionWhere, backupDispatchFailure } from './backup-completion';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  BackupType,
  BackupStatus,
  BackupStorageType,
  BackupEngine,
  DatabasePurpose,
  DomainApplicationStatus,
} from '../common/enums';
import { PrismaService } from '../common/prisma.service';
import { AgentRelayService } from '../gateway/agent-relay.service';
import { NotificationDispatcherService } from '../notifications/notification-dispatcher.service';
import {
  NotificationDigestService,
  DigestNotificationMode,
} from '../notifications/notification-digest.service';
import { StorageLocationsService } from '../storage-locations/storage-locations.service';
import { PanelSettingsService } from '../panel-settings/panel-settings.service';
import {
  BackupArtifactCleanupService,
  type BackupArtifactRow,
} from './backup-artifact-cleanup.service';
import {
  CreateBackupConfigDto,
  TriggerBackupDto,
  UpdateAutoBackupSettingsDto,
} from './backups.dto';
import {
  parseJsonObject,
  parseSiteAliases,
  parseStringArray,
  stringifyStringArray,
} from '../common/json-array';
import {
  buildSiteBackupManifest,
  parseSiteBackupManifest,
  stringifySiteBackupManifest,
  type SiteBackupManifestV2,
} from './site-backup-manifest';
import { OperationsService } from '../operations/operations.service';
import { SiteDomainsService } from '../sites/site-domains.service';
import {
  createHostnameClaims,
  HOSTNAME_REGISTRY_LOCK,
  rethrowHostnameClaimConflict,
} from '../sites/hostname-registry';
import {
  normalizeRestoreIncludePaths,
  safeErrorMessage,
} from '@meowbox/shared';
import { createHash, randomUUID } from 'crypto';
import { RESTIC_RETENTION_TIMEOUT_MS } from './restic-retention.constants';

export interface UnifiedBackupRow {
  id: string;
  kind: 'SITE' | 'SERVER_PATH' | 'PANEL_DATA';
  type: string;
  status: string;
  engine: string;
  sourceName: string;
  sourceSubtitle: string;
  sourceId: string | null;
  sizeBytes: bigint | number | null;
  progress: number;
  errorMessage: string | null;
  resticSnapshotId: string | null;
  filePath: string;
  storageLocation: { id: string; name: string; type: string } | null;
  createdAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
}

// ============================================================================
// Нюансы движков:
//
// TAR (legacy, совместим со всеми storageType):
//   - На агент идёт `backup:execute` с storageType + storageConfig (JSON).
//   - Backup.filePath хранит полный путь к .tar.gz (локальный или remote-prefix).
//
// RESTIC (новый, дедупликация):
//   - На агент идёт `restic:backup` с { storage: {type,config,password} }.
//   - Backup.resticSnapshotId хранит id снапшота в репе.
//   - После успешного бэкапа вызывается restic:forget с retention-policy из config.
//   - Multi-target: создаётся по одной Backup-записи на каждое выбранное хранилище.
// ============================================================================

// Агент принимает `storage` только для LOCAL/S3 (остальные — не поддерживаются Restic'ом).
const RESTIC_COMPATIBLE = new Set(['LOCAL', 'S3']);
// The agent gives a snapshot listing up to 4 minutes (slow S3 providers);
// retention must not abandon its inventory before that.
const RESTIC_INVENTORY_TIMEOUT_MS = 270_000;

interface LocationFull {
  id: string;
  name: string;
  type: string;
  config: Record<string, string>;
  resticPassword: string | null;
}

interface PreparedBackup {
  id: string;
  locationName?: string;
  location?: LocationFull;
  data: Prisma.BackupCreateManyInput;
}

function isTransactionContention(error: unknown): boolean {
  return ['P1008', 'P2028', 'P2034'].includes(
    String((error as { code?: unknown }).code || ''),
  );
}

function isResticSnapshotList(value: unknown): value is Array<{ id: string }> {
  return Array.isArray(value) && value.every((snapshot: unknown) => {
    if (!snapshot || typeof snapshot !== 'object') return false;
    const id = (snapshot as { id?: unknown }).id;
    return typeof id === 'string' && id.trim().length > 0;
  });
}

type RestorePhase =
  | 'AWAITING_AGENT'
  | 'APPLYING_METADATA'
  | 'APPLYING_RUNTIME'
  | 'ROLLING_BACK'
  | 'ROLLBACK_FAILED';

interface BackupRestoreContext {
  version: 1;
  restoreId: string;
  operationId: string;
  phase: RestorePhase;
  exactMapping: boolean;
  manifestChecksum: string | null;
  rollbackManifest: string | null;
  domainTargets: Array<{ sourceId: string; targetId: string }>;
  databaseTargets: Array<{ sourceId: string; targetId: string }>;
  startedAt: string;
}

interface ExactRestorePlan {
  rollbackManifest: string;
  domainTargets: BackupRestoreContext['domainTargets'];
  databaseTargets: BackupRestoreContext['databaseTargets'];
  databasesForAgent: Array<{
    name: string;
    sourceName: string;
    type: string;
  }>;
}

@Injectable()
export class BackupsService {
  private readonly logger = new Logger('BackupsService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentRelay: AgentRelayService,
    private readonly notifier: NotificationDispatcherService,
    private readonly digest: NotificationDigestService,
    private readonly storageLocations: StorageLocationsService,
    private readonly panelSettings: PanelSettingsService,
    private readonly backupArtifacts: BackupArtifactCleanupService,
    private readonly operations: OperationsService,
    private readonly siteDomains: SiteDomainsService,
  ) {}

  // ===========================================================================
  // Backup Configs (per-site)
  // ===========================================================================

  async getConfigs(siteId: string, userId: string, role: string) {
    await this.assertSiteAccess(siteId, userId, role);

    const configs = await this.prisma.backupConfig.findMany({
      where: { siteId },
      orderBy: { createdAt: 'desc' },
    });
    return configs.map((c) => ({
      ...c,
      excludePaths: parseStringArray(c.excludePaths),
      excludeTableData: parseStringArray(c.excludeTableData),
      storageLocationIds: parseStringArray(c.storageLocationIds),
      storageConfig: parseJsonObject(c.storageConfig, {}),
    }));
  }

  async createConfig(dto: CreateBackupConfigDto, userId: string, role: string) {
    await this.assertSiteAccess(dto.siteId, userId, role);

    const engine = (dto.engine as BackupEngine) || BackupEngine.TAR;

    // Если указаны storageLocationIds — проверяем, что они существуют
    const locationIds = dto.storageLocationIds || [];
    if (locationIds.length > 0) {
      const found = await this.prisma.storageLocation.findMany({
        where: { id: { in: locationIds } },
        select: { id: true, resticEnabled: true },
      });
      if (found.length !== locationIds.length) {
        throw new BadRequestException('Некоторые StorageLocation не найдены');
      }
      if (engine === BackupEngine.RESTIC) {
        const incompatible = found.filter((l) => !l.resticEnabled);
        if (incompatible.length > 0) {
          throw new BadRequestException(
            `Хранилища ${incompatible.map((l) => l.id).join(', ')} не поддерживают Restic`,
          );
        }
      }
    } else if (!dto.storageType) {
      // Legacy-путь требует storageType
      throw new BadRequestException('Укажите storageLocationIds или storageType');
    }

    const created = await this.prisma.backupConfig.create({
      data: {
        siteId: dto.siteId,
        type: dto.type as BackupType,
        engine,
        storageLocationIds: stringifyStringArray(locationIds),
        storageType: (dto.storageType as BackupStorageType) || null,
        schedule: dto.schedule || null,
        retention: dto.retention || 7,
        keepDaily: dto.keepDaily ?? 7,
        keepWeekly: dto.keepWeekly ?? 4,
        keepMonthly: dto.keepMonthly ?? 6,
        keepYearly: dto.keepYearly ?? 1,
        excludePaths: stringifyStringArray(dto.excludePaths || []),
        excludeTableData: stringifyStringArray(dto.excludeTableData || []),
        storageConfig: JSON.stringify(dto.storageConfig || {}),
        keepLocalCopy: dto.keepLocalCopy ?? false,
        enabled: dto.enabled ?? true,
      },
    });
    return {
      ...created,
      excludePaths: parseStringArray(created.excludePaths),
      excludeTableData: parseStringArray(created.excludeTableData),
      storageLocationIds: parseStringArray(created.storageLocationIds),
      storageConfig: parseJsonObject(created.storageConfig, {}),
    };
  }

  async deleteConfig(configId: string, userId: string, role: string) {
    const config = await this.prisma.backupConfig.findUnique({
      where: { id: configId },
      include: { site: { select: { userId: true } } },
    });

    if (!config) throw new NotFoundException('Backup config not found');
    if (role !== 'ADMIN' && config.site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }

    await this.prisma.backupConfig.delete({ where: { id: configId } });
  }

  // ===========================================================================
  // Auto-Backup Settings (глобальные)
  // ===========================================================================

  async getAutoBackupSettings() {
    return this.panelSettings.getBackupDefaults();
  }

  async updateAutoBackupSettings(dto: UpdateAutoBackupSettingsDto) {
    const current = await this.panelSettings.getBackupDefaults();
    const merged = { ...current, ...dto, retention: { ...current.retention, ...(dto.retention || {}) } };

    // Валидация: если выбран RESTIC и storageLocationIds не пустые — все должны быть Restic-compatible
    if (merged.engine === 'RESTIC' && merged.storageLocationIds.length > 0) {
      const locations = await this.prisma.storageLocation.findMany({
        where: { id: { in: merged.storageLocationIds } },
        select: { id: true, resticEnabled: true, name: true },
      });
      const bad = locations.filter((l) => !l.resticEnabled);
      if (bad.length > 0) {
        throw new BadRequestException(
          `Для движка RESTIC нельзя выбрать: ${bad.map((l) => l.name).join(', ')} (поддерживаются только LOCAL и S3)`,
        );
      }
    }
    await this.panelSettings.set('backup-defaults', merged);
    return merged;
  }

  // ===========================================================================
  // Trigger Backup (ручной или из scheduler)
  // ===========================================================================

  async triggerBackup(dto: TriggerBackupDto, userId: string, role: string) {
    const site = await this.prisma.site.findUnique({
      where: { id: dto.siteId },
      include: {
        domains: { orderBy: { position: 'asc' } },
        databases: true,
      },
    });

    if (!site) throw new NotFoundException('Site not found');
    if (role !== 'ADMIN' && site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }

    // ---- Сбор параметров: из config | из глобальных настроек | из dto ----
    let backupType: BackupType = BackupType.FULL;
    let engine: BackupEngine = BackupEngine.TAR;
    let excludePaths: string[] = [];
    let excludeTableData: string[] = [];
    let keepLocalCopy = false;
    let locationIds: string[] = [];
    let legacyStorageType: BackupStorageType | null = null;
    let legacyStorageConfig: Record<string, string> = {};
    let configId: string | null = null;
    let retentionPolicy = { keepDaily: 7, keepWeekly: 4, keepMonthly: 6, keepYearly: 1 };

    if (dto.configId) {
      // Используем явно указанный BackupConfig
      const config = await this.prisma.backupConfig.findUnique({
        where: { id: dto.configId },
      });
      if (!config) throw new NotFoundException('Backup config not found');
      backupType = config.type as BackupType;
      engine = (config.engine as BackupEngine) || BackupEngine.TAR;
      excludePaths = parseStringArray(config.excludePaths);
      excludeTableData = parseStringArray(config.excludeTableData);
      locationIds = parseStringArray(config.storageLocationIds);
      legacyStorageType = (config.storageType as BackupStorageType | null) || null;
      legacyStorageConfig = parseJsonObject<Record<string, string>>(config.storageConfig, {});
      keepLocalCopy = config.keepLocalCopy;
      configId = config.id;
      retentionPolicy = {
        keepDaily: config.keepDaily,
        keepWeekly: config.keepWeekly,
        keepMonthly: config.keepMonthly,
        keepYearly: config.keepYearly,
      };
    } else {
      // Ручной запуск — берём параметры из dto, дефолты из глобальных settings
      const defaults = await this.panelSettings.getBackupDefaults();
      backupType = (dto.type as BackupType) || (defaults.type as BackupType);
      engine = (dto.engine as BackupEngine) || (defaults.engine as BackupEngine);
      // Иерархия excludes: dto > site.backupExcludes > global defaults.
      // Пустой массив в dto — явное "без excludes", undefined — fallback по цепочке.
      const siteExcludes = parseStringArray(site.backupExcludes as string | null | undefined);
      const siteExcludeTables = parseStringArray(site.backupExcludeTables as string | null | undefined);
      excludePaths = dto.excludePaths !== undefined
        ? dto.excludePaths
        : (siteExcludes.length > 0 ? siteExcludes : defaults.excludePaths);
      excludeTableData = dto.excludeTableData !== undefined
        ? dto.excludeTableData
        : (siteExcludeTables.length > 0 ? siteExcludeTables : defaults.excludeTableData);
      retentionPolicy = defaults.retention;

      if (dto.storageLocationIds && dto.storageLocationIds.length > 0) {
        // Запуск из SiteBackupSchedule — список хранилищ передан явно
        locationIds = dto.storageLocationIds;
      } else if (dto.storageLocationId) {
        // Юзер выбрал одно конкретное хранилище
        locationIds = [dto.storageLocationId];
      } else if (dto.storageType) {
        // Legacy: прямо задан storageType + config
        legacyStorageType = dto.storageType as BackupStorageType;
        legacyStorageConfig = dto.storageConfig || {};
      } else if (defaults.storageLocationIds.length > 0) {
        // Fallback на глобальные дефолты
        locationIds = defaults.storageLocationIds;
      } else {
        throw new BadRequestException('Не выбрано хранилище бэкапа');
      }
    }

    // ---- Селективный выбор БД ----
    // Применяется только если backupType включает БД (FULL/DIFFERENTIAL/DB_ONLY).
    // FILES_ONLY игнорирует выбор полностью — БД и так не бэкапятся.
    const backupIncludesDb =
      backupType === BackupType.FULL ||
      backupType === BackupType.DIFFERENTIAL ||
      backupType === BackupType.DB_ONLY;
    let selectedDatabases = site.databases;
    if (backupIncludesDb && Array.isArray(dto.databaseIds)) {
      const allowed = new Set(site.databases.map((d) => d.id));
      const requested = dto.databaseIds.filter((id) => allowed.has(id));
      if (requested.length === 0) {
        throw new BadRequestException(
          'Не выбрано ни одной БД для бэкапа (databaseIds пуст или не принадлежат сайту)',
        );
      }
      selectedDatabases = site.databases.filter((d) => requested.includes(d.id));
    }
    if (backupType === BackupType.DB_ONLY && selectedDatabases.length === 0) {
      throw new BadRequestException('У сайта нет БД — DB_ONLY бэкап невозможен');
    }
    // Полезный список для нижестоящих вызовов агента: { name, type } — только то,
    // что реально надо дампить. site.databases используется тут только для проверок.
    const domainRoots = Array.from(
      new Map(
        site.domains.map((domain) => [
          domain.filesRelPath,
          {
            domainId: domain.id,
            domain: domain.domain,
            filesRelPath: domain.filesRelPath,
            isPrimary: domain.isPrimary,
            position: domain.position,
          },
        ]),
      ).values(),
    );
    const dbsForAgent = selectedDatabases.map((d) => ({
      id: d.id,
      name: d.name,
      type: d.type,
      siteDomainId: d.siteDomainId,
      purpose: d.purpose,
    }));
    const manifest = buildSiteBackupManifest({
      site,
      backupType,
      includedDatabaseIds: backupIncludesDb
        ? selectedDatabases.map((database) => database.id)
        : [],
    });
    const serializedManifest = stringifySiteBackupManifest(manifest);

    // =========================================================================
    // Режим: либо через StorageLocation-id (новая схема), либо legacy
    // =========================================================================

    if (engine === BackupEngine.RESTIC && locationIds.length === 0) {
      throw new BadRequestException('Restic требует явно выбранного StorageLocation');
    }

    const preparedBackups: PreparedBackup[] = [];

    if (locationIds.length > 0) {
      // Новая схема: резервируем по одной Backup-записи на каждое хранилище.
      const locations = await this.prisma.storageLocation.findMany({
        where: { id: { in: locationIds } },
      });
      const byId = new Map(locations.map((l) => [l.id, l]));

      for (const locId of new Set(locationIds)) {
        const loc = byId.get(locId);
        if (!loc) continue;

        // Restic: хранилище должно поддерживать
        if (engine === BackupEngine.RESTIC && !loc.resticEnabled) {
          this.logger.warn(
            `Пропускаю ${loc.name}: не поддерживает Restic (type=${loc.type})`,
          );
          continue;
        }

        const id = randomUUID();
        preparedBackups.push({
          id,
          locationName: loc.name,
          location: {
            id: loc.id,
            name: loc.name,
            type: loc.type,
            config: parseJsonObject<Record<string, string>>(loc.config, {}),
            resticPassword: loc.resticPassword,
          },
          data: {
            id,
            siteId: dto.siteId,
            configId,
            scheduleId: dto.scheduleId ?? null,
            type: backupType,
            engine,
            status: BackupStatus.PENDING,
            storageType: loc.type,
            storageLocationId: loc.id,
            manifest: serializedManifest,
          },
        });
      }
    } else {
      const id = randomUUID();
      preparedBackups.push({
        id,
        data: {
          id,
          siteId: dto.siteId,
          configId,
          scheduleId: dto.scheduleId ?? null,
          type: backupType,
          engine,
          status: BackupStatus.PENDING,
          storageType: legacyStorageType as string,
          manifest: serializedManifest,
        },
      });
    }

    if (preparedBackups.length === 0) {
      throw new BadRequestException(
        'Не найдено ни одного совместимого хранилища бэкапа',
      );
    }

    await this.reserveSiteBackupRows(dto.siteId, preparedBackups);

    for (const backup of preparedBackups) {
      if (backup.location) {
        this.dispatchBackup({
          backupId: backup.id,
          site: {
            id: site.id,
            name: site.name,
            rootPath: site.rootPath,
            domainRoots,
          },
          databases: dbsForAgent,
          engine,
          backupType,
          location: backup.location,
          excludePaths,
          excludeTableData,
          keepLocalCopy,
          retention: retentionPolicy,
          manifest: serializedManifest,
        }).catch((err) => {
          const message = safeErrorMessage(err, 'Backup dispatch failed');
          this.logger.error(
            `Failed to dispatch backup ${backup.id}: ${message}`,
          );
          this.prisma.backup
            .updateMany({
              where: { id: backup.id, status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] } },
              data: backupDispatchFailure(err),
            })
            .catch(() => {});
        });
        continue;
      }

      try {
        await this.agentRelay.enqueueBackup('backup:execute', {
          backupId: backup.id,
          siteId: site.id,
          siteName: site.name,
          rootPath: site.rootPath,
          domainRoots,
          type: backupType,
          storageType: legacyStorageType,
          excludePaths,
          excludeTableData,
          storageConfig: legacyStorageConfig,
          keepLocalCopy,
          databases: dbsForAgent,
          manifest: serializedManifest,
        });
      } catch (err) {
        const message = safeErrorMessage(err, 'Backup dispatch failed');
        this.logger.error(`Failed to dispatch backup: ${message}`);
        await this.prisma.backup.updateMany({
          where: { id: backup.id, status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] } },
          data: backupDispatchFailure(err),
        });
      }
    }

    this.logger.log(
      `Triggered ${preparedBackups.length} backup(s) for "${site.name}" (engine=${engine}, type=${backupType})`,
    );

    return {
      backups: preparedBackups.map(({ id, locationName }) => ({
        id,
        ...(locationName ? { locationName } : {}),
      })),
      site: { id: site.id, name: site.name },
    };
  }

  private async reserveSiteBackupRows(
    siteId: string,
    preparedBackups: PreparedBackup[],
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const activeOperation = await tx.operation.findFirst({
          where: {
            status: { in: ['PENDING', 'RUNNING'] },
            OR: [
              { siteId },
              {
                locks: {
                  some: { resourceKey: `site:${siteId}` },
                },
              },
            ],
          },
          select: { id: true, type: true, status: true, currentStep: true },
        });
        if (activeOperation) {
          throw new ConflictException({
            message: 'Site operation is active',
            operation: activeOperation,
          });
        }

        await tx.backup.updateMany({
          where: {
            siteId,
            status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
            engine: BackupEngine.RESTIC,
            storageLocationId: null,
          },
          data: {
            status: BackupStatus.FAILED,
            errorMessage:
              'Некорректный legacy Restic backup без StorageLocation',
            completedAt: new Date(),
          },
        });

        const activeBackup = await tx.backup.findFirst({
          where: {
            siteId,
            status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
          },
          select: { id: true, status: true },
        });
        if (activeBackup) {
          throw new ConflictException({
            message: 'A backup is already in progress for this site',
            backup: activeBackup,
          });
        }

        await tx.backup.createMany({
          data: preparedBackups.map((backup) => backup.data),
        });
      });
    } catch (error) {
      if (isTransactionContention(error)) {
        throw new ConflictException('Site backup scope is busy');
      }
      throw error;
    }
  }

  // ===========================================================================
  // Dispatch backup to agent (поддерживает TAR и RESTIC)
  // ===========================================================================

  private async dispatchBackup(params: {
    backupId: string;
    site: {
      id: string;
      name: string;
      rootPath: string;
      domainRoots: {
        domainId: string;
        domain: string;
        filesRelPath: string;
        isPrimary: boolean;
        position: number;
      }[];
    };
    databases: {
      id: string;
      name: string;
      type: string;
      siteDomainId: string;
      purpose: string;
    }[];
    engine: BackupEngine;
    backupType: BackupType;
    location: LocationFull;
    excludePaths: string[];
    excludeTableData: string[];
    keepLocalCopy: boolean;
    retention: { keepDaily: number; keepWeekly: number; keepMonthly: number; keepYearly: number };
    manifest: string;
  }): Promise<void> {
    traceBackupMemory();
    const { backupId, site, engine, backupType, location, excludePaths, excludeTableData, retention } = params;

  if (engine === BackupEngine.RESTIC) {
      if (!RESTIC_COMPATIBLE.has(location.type) || !location.resticPassword) {
        throw new Error(`Restic not supported for location ${location.name} (type=${location.type})`);
      }

      await this.agentRelay.enqueueBackup('restic:backup', {
        backupId,
        siteName: site.name,
        rootPath: site.rootPath,
        domainRoots: site.domainRoots,
        type: backupType,
        excludePaths,
        excludeTableData,
        databases: params.databases.map((db) => ({ name: db.name, type: db.type })),
        manifest: params.manifest,
        storage: {
          type: location.type,
          config: location.config,
          password: location.resticPassword,
        },
      });

      // После ответа о бэкапе scheduler пнёт retention; здесь не вызываем напрямую,
      // т.к. backup ещё не завершён. Forget вызывается в completeBackup.
      return;
    }

    // TAR
      await this.agentRelay.enqueueBackup('backup:execute', {
        backupId,
        siteId: site.id,
        siteName: site.name,
        rootPath: site.rootPath,
        domainRoots: site.domainRoots,
        type: backupType,
        storageType: location.type,
        excludePaths,
        excludeTableData,
        storageConfig: location.config,
        keepLocalCopy: params.keepLocalCopy,
        databases: params.databases.map((db) => ({ name: db.name, type: db.type })),
        manifest: params.manifest,
      });
    }

  // ===========================================================================
  // Progress + Completion callbacks
  // ===========================================================================

  async updateBackupProgress(backupId: string, progress: number) {
    await this.prisma.backup.updateMany({
      where: {
        id: backupId,
        status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
      },
      data: {
        progress: Math.min(progress, 100),
        status: BackupStatus.IN_PROGRESS,
        ...(progress === 0 ? { startedAt: new Date() } : {}),
      },
    });
  }

  async completeBackup(
    backupId: string,
    success: boolean,
    filePath?: string,
    sizeBytes?: number,
    errorMessage?: string,
    snapshotId?: string,
  ) {
    const safeBackupError = success
      ? undefined
      : safeErrorMessage(errorMessage, 'Backup failed', 2_000);
    const updated = await this.prisma.backup.updateMany({
      where: backupCompletionWhere(backupId),
      data: {
        status: success ? BackupStatus.COMPLETED : BackupStatus.FAILED,
        filePath: filePath || '',
        resticSnapshotId: snapshotId || null,
        sizeBytes: sizeBytes ? BigInt(sizeBytes) : null,
        errorMessage: success ? null : safeBackupError,
        completedAt: new Date(),
        progress: success ? 100 : 0,
      },
    });

    if (!updated.count) return false;

    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      select: {
        site: { select: { name: true } },
        type: true,
        engine: true,
        scheduleId: true,
        schedule: { select: { id: true, name: true, notificationMode: true } },
      },
    });

    // Запуск был из SiteBackupSchedule — отдаём событие в дайджест-сервис,
    // который сам решит (INSTANT / DIGEST / FAILURES_ONLY) на основе
    // notificationMode шедуля. В режиме DIGEST все события одного cron-запуска
    // шедуля копятся в очереди и шлются одним сообщением по digestSchedule.
    if (backup?.schedule) {
      const mode = (backup.schedule.notificationMode || 'INSTANT') as DigestNotificationMode;
      this.digest
        .handleCompletion(
          {
            configType: 'SITE_SCHEDULE',
            configId: backup.schedule.id,
            configName: backup.schedule.name,
            resourceLabel: backup.site?.name || '—',
            success,
            sizeBytes,
            errorMessage: safeBackupError,
          },
          mode,
        )
        .catch((err) =>
          this.logger.error(`Digest dispatch failed: ${(err as Error).message}`),
        );
      return true;
    }

    // Без шедуля (ручной запуск, per-site BackupConfig) — старое поведение: instant-нотификация.
    this.notifier.dispatch({
      event: success ? 'BACKUP_COMPLETED' : 'BACKUP_FAILED',
      title: success ? 'Backup Completed' : 'Backup Failed',
      message: success
        ? `${backup?.engine || 'TAR'} / ${backup?.type || 'FULL'} backup completed${sizeBytes ? ` (${(sizeBytes / 1048576).toFixed(1)} MB)` : ''}`
        : `Backup failed: ${safeBackupError || 'unknown error'}`,
      siteName: backup?.site?.name,
      timestamp: new Date(),
    }).catch((err) => this.logger.error(`Notification failed: ${(err as Error).message}`));
    return true;
  }

  async sweepSiteRetention(now = new Date(), limit = 2): Promise<void> {
    const state = new RetentionSweepState(this.prisma);
    const repositories = await this.prisma.backup.findMany({
      where: { engine: BackupEngine.RESTIC, storageLocationId: { not: null } },
      select: { siteId: true, storageLocationId: true },
      distinct: ['siteId', 'storageLocationId'],
    });
    let attempted = 0;
    for (const repo of repositories) {
      if (attempted >= limit) break;
      const active = await this.prisma.backup.findFirst({ where: {
        ...repo, status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
      } });
      if (active) continue;
      const sources = await this.prisma.backup.findMany({
        where: { ...repo, engine: BackupEngine.RESTIC },
        distinct: ['scheduleId', 'configId'],
        orderBy: { createdAt: 'desc' },
        include: { site: { select: { name: true } }, schedule: true, config: true },
      });
      if (!sources.length || !repo.storageLocationId) continue;
      const defaults = (await this.panelSettings.getBackupDefaults()).retention;
      const policies = new Set(sources.map((source) => {
        const p = source.schedule || source.config || defaults;
        return JSON.stringify([p.keepDaily, p.keepWeekly, p.keepMonthly, p.keepYearly]);
      }));
      if (policies.size !== 1) {
        this.logger.warn(`Retention skipped: conflicting policies share site repository ${repo.siteId}`);
        continue;
      }
      const lease = await state.claim(repo.storageLocationId, sources[0].site.name, now);
      if (!lease) continue;
      attempted++;
      try {
        await this.applyResticRetentionIfNeeded(sources[0].id);
        await state.finish(lease, true);
      } catch (error) {
        await state.finish(lease, false);
        this.logger.warn(`Site retention failed: ${(error as Error).message}`);
      }
    }
  }

  // Вычисляет retention-policy для этого бэкапа и зовёт restic:forget.
  private async applyResticRetentionIfNeeded(backupId: string) {
    const b = await this.prisma.backup.findUnique({
      where: { id: backupId },
      include: {
        site: { select: { name: true } },
        config: { select: { keepDaily: true, keepWeekly: true, keepMonthly: true, keepYearly: true } },
        schedule: { select: { keepDaily: true, keepWeekly: true, keepMonthly: true, keepYearly: true } },
      },
    });
    if (!b || b.engine !== BackupEngine.RESTIC || !b.storageLocationId) return;

    const loc = await this.storageLocations.getFullConfigForAgent(b.storageLocationId);
    if (!loc.resticPassword || !RESTIC_COMPATIBLE.has(loc.type)) return;

    // Retention follows the source that launched this backup. Keep explicit
    // zeros from the schedule/config instead of treating them as missing.
    const policy = b.schedule
      ? {
          keepDaily: b.schedule.keepDaily,
          keepWeekly: b.schedule.keepWeekly,
          keepMonthly: b.schedule.keepMonthly,
          keepYearly: b.schedule.keepYearly,
        }
      : b.config
        ? {
            keepDaily: b.config.keepDaily,
            keepWeekly: b.config.keepWeekly,
            keepMonthly: b.config.keepMonthly,
            keepYearly: b.config.keepYearly,
          }
        : (await this.panelSettings.getBackupDefaults()).retention;

    if ([policy.keepDaily, policy.keepWeekly, policy.keepMonthly, policy.keepYearly].every((n) => n === 0)) return;

    const before = await this.agentRelay.emitToAgent<{ success?: boolean; snapshots?: unknown }>(
      'restic:snapshots',
      { siteName: b.site.name, storage: { type: loc.type, config: loc.config, password: loc.resticPassword } },
      RESTIC_INVENTORY_TIMEOUT_MS,
    );
    if (before.success !== true ||
      (before.data?.success !== undefined && before.data.success !== true) ||
      !isResticSnapshotList(before.data?.snapshots)) throw new Error('Cannot inventory repository before retention');
    const beforeIds = before.data.snapshots.map((snapshot) => snapshot.id);

    // Вызываем forget на агенте
    const res = await this.agentRelay.emitToAgent<{ success?: boolean; error?: string }>(
      'restic:forget',
      {
        siteName: b.site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
        policy,
      },
      RESTIC_RETENTION_TIMEOUT_MS,
    );
    if (
      res?.success !== true ||
      (res.data?.success !== undefined && res.data.success !== true)
    ) {
      const error = res?.data?.error || res?.error || 'agent reported failure';
      throw new Error(`restic:forget failed: ${error}`);
    }

    // Синхронизация БД: получаем актуальный список snapshots и помечаем
    // Backup-записи, чьи resticSnapshotId больше не присутствуют в репе.
    const listRes = await this.agentRelay.emitToAgent<{
      success?: boolean;
      error?: string;
      snapshots?: unknown;
    }>(
      'restic:snapshots',
      {
        siteName: b.site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
      },
      RESTIC_INVENTORY_TIMEOUT_MS,
    );
    const snapshots = listRes?.data?.snapshots;
    if (
      listRes?.success !== true ||
      (listRes.data?.success !== undefined && listRes.data.success !== true) ||
      !isResticSnapshotList(snapshots)
    ) {
      const error = listRes?.data?.error || listRes?.error || 'invalid snapshot list response';
      throw new Error(`restic:snapshots reconciliation skipped: ${error}`);
    }

    const aliveIds = new Set(snapshots.map((snapshot) => snapshot.id));
    const removedIds = beforeIds.filter((id) => !aliveIds.has(id));
    if (!removedIds.length) return;
    await this.prisma.backup.updateMany({
      where: {
        siteId: b.siteId,
        storageLocationId: b.storageLocationId,
        engine: BackupEngine.RESTIC,
        resticSnapshotId: { in: removedIds },
        status: BackupStatus.COMPLETED,
      },
      data: {
        status: BackupStatus.COMPLETED, // оставим completed, но пометим файл удалённым
        errorMessage: 'Snapshot удалён из репозитория (retention)',
        filePath: '',
      },
    });
    // Альтернатива — удалить записи совсем. Пока что помечаем как "прибранные".
    // Если пользователь захочет — можно добавить полное удаление.
  }

  // ===========================================================================
  // Restore
  // ===========================================================================

  async restoreBackup(
    backupId: string,
    userId: string,
    role: string,
    cleanup = false,
    scope?: string,
    includePaths?: string[],
    databaseIds?: string[],
    idempotencyKey?: string,
  ) {
    const safeScope = (scope === 'FILES_AND_DB' || scope === 'FILES_ONLY' || scope === 'DB_ONLY')
      ? scope
      : 'FILES_AND_DB';
    let safeInclude: string[];
    try {
      safeInclude = normalizeRestoreIncludePaths(includePaths);
    } catch (error) {
      throw new BadRequestException(
        safeErrorMessage(error, 'Invalid restore include paths'),
      );
    }
    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      include: {
        site: {
          include: {
            domains: { orderBy: { position: 'asc' } },
            databases: true,
          },
        },
        storageLocation: true,
        config: { select: { storageConfig: true, storageType: true } },
        baseBackup: {
          select: {
            id: true,
            filePath: true,
            storageType: true,
            status: true,
            config: { select: { storageConfig: true } },
          },
        },
      },
    });

    if (!backup) throw new NotFoundException('Backup not found');
    if (role !== 'ADMIN' && backup.site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }
    if (backup.status !== BackupStatus.COMPLETED) {
      throw new BadRequestException('Only completed backups can be restored');
    }

    let manifest: SiteBackupManifestV2 | null = null;
    if (backup.manifest) {
      try {
        manifest = parseSiteBackupManifest(backup.manifest);
      } catch (error) {
        throw new BadRequestException(
          safeErrorMessage(error, 'Backup manifest is invalid'),
        );
      }
    }
    const exactMapping =
      manifest !== null &&
      (backup.type === BackupType.FULL ||
        backup.type === BackupType.DIFFERENTIAL) &&
      safeScope === 'FILES_AND_DB' &&
      safeInclude.length === 0 &&
      databaseIds === undefined &&
      manifest.content.includedDatabaseIds.length ===
        manifest.databases.length;

    const operation = await this.operations.begin({
      idempotencyKey,
      type: 'BACKUP_RESTORE',
      siteId: backup.site.id,
      globalLockKey: exactMapping ? HOSTNAME_REGISTRY_LOCK : null,
      userId,
      request: {
        backupId: backup.id,
        cleanup,
        scope: safeScope,
        includePaths: safeInclude,
        databaseIds: databaseIds || null,
        exactMapping,
      },
    });
    if (operation.replayed) {
      return {
        id: backup.id,
        operationId: operation.id,
        operationStatus: operation.status,
        result: operation.result,
      };
    }
    try {
      await this.assertRestoreSlotAvailable(backup);
    } catch (error) {
      await this.operations.fail(operation.id, error);
      throw error;
    }
    await this.operations.start(operation.id, 'preflight');

    let contextStored = false;
    try {
      const exactPlan =
        exactMapping && manifest
          ? await this.planExactRestore(backup.site, manifest)
          : null;

    // ---- Селективный выбор БД для restore ----
    // Применяется только когда scope включает БД (FILES_AND_DB | DB_ONLY).
    // undefined → все БД (back-compat). Пустой массив с DB_ONLY → ошибка.
    const restoreIncludesDb = safeScope === 'FILES_AND_DB' || safeScope === 'DB_ONLY';
      let dbsToRestore = backup.site.databases;
      if (restoreIncludesDb && Array.isArray(databaseIds)) {
        const allowed = new Set(backup.site.databases.map((d) => d.id));
        const requested = databaseIds.filter((id) => allowed.has(id));
        if (safeScope === 'DB_ONLY' && requested.length === 0) {
          throw new BadRequestException(
            'Не выбрано ни одной БД для восстановления (DB_ONLY с пустым databaseIds)',
          );
        }
        dbsToRestore = backup.site.databases.filter((d) =>
          requested.includes(d.id),
        );
      }
      const dbsForAgent =
        exactPlan?.databasesForAgent ||
        dbsToRestore.map((database) => ({
          name: database.name,
          sourceName: database.name,
          type: database.type,
        }));
      const restoreId = randomUUID();
      const restoreContext: BackupRestoreContext = {
        version: 1,
        restoreId,
        operationId: operation.id,
        phase: 'AWAITING_AGENT',
        exactMapping,
        manifestChecksum: manifest?.checksum || null,
        rollbackManifest: exactPlan?.rollbackManifest || null,
        domainTargets: exactPlan?.domainTargets || [],
        databaseTargets: exactPlan?.databaseTargets || [],
        startedAt: new Date().toISOString(),
      };
      await this.prisma.backup.update({
        where: { id: backup.id },
        data: { restoreContext: JSON.stringify(restoreContext) },
      });
      contextStored = true;
      await this.operations.step(operation.id, 'restoring-content', 5);

    // ---- Restic-ветка ----
      if (backup.engine === BackupEngine.RESTIC) {
        if (!backup.resticSnapshotId) {
          throw new BadRequestException('У этого Restic-бэкапа нет snapshotId');
        }
        if (!backup.storageLocation) {
          throw new BadRequestException(
            'Хранилище этого бэкапа удалено — восстановление невозможно',
          );
        }
        const loc = await this.storageLocations.getFullConfigForAgent(
          backup.storageLocation.id,
        );
        if (!loc.resticPassword) {
          throw new BadRequestException('У хранилища нет пароля Restic');
        }

        this.agentRelay.emitToAgentAsync('restic:restore', {
          backupId: backup.id,
          restoreId,
          siteName: backup.site.name,
          snapshotId: backup.resticSnapshotId,
          rootPath: backup.site.rootPath,
          cleanup,
          databases: dbsForAgent,
          scope: safeScope,
          includePaths: safeInclude,
          storage: {
            type: loc.type,
            config: loc.config,
            password: loc.resticPassword,
          },
        });
        this.logger.log(`Restic restore triggered for backup ${backup.id}`);
        return { id: backup.id, operationId: operation.id };
      }

    // ---- TAR-ветка (legacy) ----
    // DIFFERENTIAL: base backup должен быть completed
      if (backup.type === BackupType.DIFFERENTIAL) {
        if (!backup.baseBackup) {
          throw new BadRequestException(
            'Base backup not found — differential restore is impossible',
          );
        }
        if (backup.baseBackup.status !== BackupStatus.COMPLETED) {
          throw new BadRequestException('Base backup is not completed');
        }
      }

      let storageConfig: Record<string, string> = parseJsonObject(
        backup.config?.storageConfig,
        {},
      );
      let storageType = backup.storageType;

    // Если бэкап привязан к StorageLocation (новая схема) — используем её креды
      if (backup.storageLocation) {
        const loc = await this.storageLocations.getFullConfigForAgent(
          backup.storageLocation.id,
        );
        storageConfig = loc.config;
        storageType = loc.type;
      }

      const restoreParams: Record<string, unknown> = {
        backupId: backup.id,
        restoreId,
        siteId: backup.site.id,
        siteName: backup.site.name,
        rootPath: backup.site.rootPath,
        sourceRootPath: exactMapping ? manifest?.site.rootPath : undefined,
        filePath: backup.filePath,
        storageType,
        storageConfig,
        cleanup,
        databases: dbsForAgent,
        scope: safeScope,
        includePaths: safeInclude,
      };

      if (backup.type === BackupType.DIFFERENTIAL && backup.baseBackup) {
        restoreParams.baseFilePath = backup.baseBackup.filePath;
        restoreParams.baseStorageType = backup.baseBackup.storageType;
        restoreParams.baseStorageConfig = backup.baseBackup.config?.storageConfig
          ? parseJsonObject<Record<string, string>>(
              backup.baseBackup.config.storageConfig,
              storageConfig,
            )
          : storageConfig;
      }

      this.agentRelay.emitToAgentAsync('backup:restore', restoreParams);
      this.logger.log(`TAR restore triggered for backup ${backup.id}`);
      return { id: backup.id, operationId: operation.id };
    } catch (error) {
      if (contextStored) {
        await this.prisma.backup
          .update({
            where: { id: backup.id },
            data: { restoreContext: null },
          })
          .catch(() => undefined);
      }
      await this.operations.fail(operation.id, error);
      throw error;
    }
  }

  async updateRestoreProgress(
    backupId: string,
    restoreId: string,
    progress: number,
  ): Promise<void> {
    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      select: { restoreContext: true },
    });
    const context = this.readRestoreContext(backup?.restoreContext);
    if (!context || context.restoreId !== restoreId) return;
    await this.operations
      .step(
        context.operationId,
        'restoring-content',
        Math.max(5, Math.min(85, Math.trunc(progress * 0.8))),
      )
      .catch(() => undefined);
  }

  async completeRestore(data: {
    backupId: string;
    restoreId: string;
    success: boolean;
    error?: string;
  }): Promise<{ success: boolean; error?: string }> {
    const backup = await this.prisma.backup.findUnique({
      where: { id: data.backupId },
      select: {
        id: true,
        siteId: true,
        manifest: true,
        restoreContext: true,
      },
    });
    const context = this.readRestoreContext(backup?.restoreContext);
    if (!backup || !context || context.restoreId !== data.restoreId) {
      return {
        success: false,
        error: 'Stale or unknown restore completion event',
      };
    }
    if (!data.success) {
      const message = safeErrorMessage(data.error, 'Backup restore failed');
      await this.operations.fail(context.operationId, message);
      await this.prisma.backup.update({
        where: { id: backup.id },
        data: { restoreContext: null },
      });
      return { success: false, error: message };
    }

    let metadataApplied = false;
    let restoredManifest: SiteBackupManifestV2 | null = null;
    let rollbackManifest: SiteBackupManifestV2 | null = null;
    try {
      await this.operations.step(
        context.operationId,
        'applying-metadata',
        88,
      );
      if (context.exactMapping) {
        if (!backup.manifest || !context.rollbackManifest) {
          throw new Error('Restore mapping context is incomplete');
        }
        restoredManifest = parseSiteBackupManifest(backup.manifest);
        rollbackManifest = parseSiteBackupManifest(context.rollbackManifest);
        if (restoredManifest.checksum !== context.manifestChecksum) {
          throw new Error('Backup manifest changed during restore');
        }
        await this.writeRestoreContext(backup.id, {
          ...context,
          phase: 'APPLYING_METADATA',
        });
        await this.applyManifestMapping(
          backup.siteId,
          restoredManifest,
          context,
        );
        metadataApplied = true;
      }

      await this.writeRestoreContext(backup.id, {
        ...context,
        phase: 'APPLYING_RUNTIME',
      });
      await this.operations.step(
        context.operationId,
        'regenerating-runtime',
        94,
      );
      await this.siteDomains.regenerateRuntime(backup.siteId);
      if (restoredManifest && rollbackManifest) {
        await this.removeStalePools(
          context,
          rollbackManifest,
          restoredManifest,
        );
      }

      await this.operations.succeed(context.operationId, {
        backupId: backup.id,
        exactMapping: context.exactMapping,
      });
      await this.prisma.backup.update({
        where: { id: backup.id },
        data: { restoreContext: null },
      });
      return { success: true };
    } catch (error) {
      const message = safeErrorMessage(
        error,
        'Backup restore finalization failed',
      );
      let rollbackError: string | null = null;
      if (metadataApplied && rollbackManifest && restoredManifest) {
        try {
          await this.writeRestoreContext(backup.id, {
            ...context,
            phase: 'ROLLING_BACK',
          });
          await this.applyManifestMapping(
            backup.siteId,
            rollbackManifest,
            context,
          );
          await this.siteDomains.regenerateRuntime(backup.siteId);
          await this.removeStalePools(
            context,
            restoredManifest,
            rollbackManifest,
          );
        } catch (rollbackFailure) {
          rollbackError = safeErrorMessage(
            rollbackFailure,
            'Runtime rollback failed',
          );
          await this.writeRestoreContext(backup.id, {
            ...context,
            phase: 'ROLLBACK_FAILED',
          }).catch(() => undefined);
        }
      }
      const finalMessage = rollbackError
        ? `${message}; rollback failed: ${rollbackError}`
        : message;
      await this.operations.fail(context.operationId, finalMessage);
      if (!rollbackError) {
        await this.prisma.backup.update({
          where: { id: backup.id },
          data: { restoreContext: null },
        });
      }
      return { success: false, error: finalMessage };
    }
  }

  private async assertRestoreSlotAvailable(backup: {
    id: string;
    restoreContext: string | null;
  }): Promise<void> {
    const context = this.readRestoreContext(backup.restoreContext);
    if (!backup.restoreContext) return;
    if (!context) {
      throw new BadRequestException(
        'Backup has a corrupted restore context; operator intervention is required',
      );
    }
    const operation = await this.prisma.operation.findUnique({
      where: { id: context.operationId },
      select: { status: true },
    });
    if (
      operation?.status === 'PENDING' ||
      operation?.status === 'RUNNING' ||
      context.phase === 'ROLLBACK_FAILED'
    ) {
      throw new BadRequestException(
        'This backup already has an active or unresolved restore',
      );
    }
    const ageMs = Date.now() - Date.parse(context.startedAt);
    if (!Number.isFinite(ageMs) || ageMs < 7 * 60 * 60 * 1000) {
      throw new BadRequestException(
        'Interrupted restore is still inside its safety window',
      );
    }
    await this.prisma.backup.update({
      where: { id: backup.id },
      data: { restoreContext: null },
    });
  }

  private async planExactRestore(
    site: Parameters<typeof buildSiteBackupManifest>[0]['site'],
    manifest: SiteBackupManifestV2,
  ): Promise<ExactRestorePlan> {
    if (
      manifest.site.sourceId !== 'legacy-site' &&
      manifest.site.sourceId !== site.id
    ) {
      throw new BadRequestException(
        'Backup manifest belongs to another Site',
      );
    }
    if (
      manifest.site.name !== site.name ||
      manifest.site.rootPath !== site.rootPath
    ) {
      throw new BadRequestException(
        'Exact restore requires the original Site name and rootPath',
      );
    }
    if (
      manifest.domains.length !== site.domains.length ||
      manifest.databases.length !== site.databases.length
    ) {
      throw new BadRequestException(
        'Exact restore requires unchanged domain and database topology',
      );
    }

    const currentDomainById = new Map(
      site.domains.map((domain) => [domain.id, domain]),
    );
    const currentDomainByName = new Map(
      site.domains.map((domain) => [domain.domain.toLowerCase(), domain]),
    );
    const domainTargets: ExactRestorePlan['domainTargets'] = [];
    const usedDomainIds = new Set<string>();
    for (const source of manifest.domains) {
      const target =
        currentDomainById.get(source.sourceId) ||
        currentDomainByName.get(source.domain);
      if (!target || usedDomainIds.has(target.id)) {
        throw new BadRequestException(
          `Domain mapping cannot be restored for "${source.domain}"`,
        );
      }
      usedDomainIds.add(target.id);
      domainTargets.push({ sourceId: source.sourceId, targetId: target.id });
    }

    const targetDomainIds = new Set(domainTargets.map((item) => item.targetId));
    const allDomains = await this.prisma.siteDomain.findMany({
      select: {
        id: true,
        domain: true,
        aliases: true,
        runtimeKey: true,
        appPort: true,
      },
    });
    const occupiedHostnames = new Map<string, string>();
    const runtimeOwners = new Map<string, string>();
    const portOwners = new Map<number, string>();
    for (const domain of allDomains) {
      occupiedHostnames.set(domain.domain.toLowerCase(), domain.id);
      for (const alias of parseSiteAliases(domain.aliases)) {
        occupiedHostnames.set(alias.domain.toLowerCase(), domain.id);
      }
      runtimeOwners.set(domain.runtimeKey, domain.id);
      if (domain.appPort) portOwners.set(domain.appPort, domain.id);
    }
    for (const source of manifest.domains) {
      const targetId = domainTargets.find(
        (item) => item.sourceId === source.sourceId,
      )!.targetId;
      for (const hostname of [
        source.domain,
        ...parseSiteAliases(source.aliases).map((alias) => alias.domain),
      ]) {
        const owner = occupiedHostnames.get(hostname.toLowerCase());
        if (owner && owner !== targetId) {
          throw new BadRequestException(
            `Hostname "${hostname}" is owned by another application`,
          );
        }
      }
      const runtimeOwner = runtimeOwners.get(source.runtimeKey);
      if (runtimeOwner && runtimeOwner !== targetId) {
        throw new BadRequestException(
          `runtimeKey "${source.runtimeKey}" is already in use`,
        );
      }
      if (source.appPort) {
        const portOwner = portOwners.get(source.appPort);
        if (portOwner && portOwner !== targetId) {
          throw new BadRequestException(
            `Application port ${source.appPort} is already in use`,
          );
        }
      }
    }
    if (targetDomainIds.size !== site.domains.length) {
      throw new BadRequestException('Domain topology has diverged from backup');
    }

    const currentDatabaseById = new Map(
      site.databases.map((database) => [database.id, database]),
    );
    const currentDatabaseByIdentity = new Map(
      site.databases.map((database) => [
        `${database.type}:${database.name}`,
        database,
      ]),
    );
    const databaseTargets: ExactRestorePlan['databaseTargets'] = [];
    const databasesForAgent: ExactRestorePlan['databasesForAgent'] = [];
    const usedDatabaseIds = new Set<string>();
    for (const source of manifest.databases) {
      const target =
        currentDatabaseById.get(source.sourceId) ||
        currentDatabaseByIdentity.get(`${source.type}:${source.name}`);
      if (
        !target ||
        usedDatabaseIds.has(target.id)
      ) {
        throw new BadRequestException(
          `Database mapping cannot be restored for "${source.name}"`,
        );
      }
      if (target.name !== source.name || target.type !== source.type) {
        throw new BadRequestException(
          `Database identity changed for "${source.name}"`,
        );
      }
      usedDatabaseIds.add(target.id);
      databaseTargets.push({
        sourceId: source.sourceId,
        targetId: target.id,
      });
      databasesForAgent.push({
        name: target.name,
        sourceName: source.name,
        type: target.type,
      });
    }
    if (usedDatabaseIds.size !== site.databases.length) {
      throw new BadRequestException(
        'Database topology has diverged from backup',
      );
    }

    const rollbackManifest = stringifySiteBackupManifest(
      buildSiteBackupManifest({
        site,
        backupType: BackupType.FULL,
        includedDatabaseIds: site.databases.map((database) => database.id),
      }),
    );
    return {
      rollbackManifest,
      domainTargets,
      databaseTargets,
      databasesForAgent,
    };
  }

  private async applyManifestMapping(
    siteId: string,
    manifest: SiteBackupManifestV2,
    context: BackupRestoreContext,
  ): Promise<void> {
    const domainTargetBySource = new Map(
      context.domainTargets.map((item) => [item.sourceId, item.targetId]),
    );
    for (const { targetId } of context.domainTargets) {
      domainTargetBySource.set(targetId, targetId);
    }
    const databaseTargetBySource = new Map(
      context.databaseTargets.map((item) => [item.sourceId, item.targetId]),
    );
    for (const { targetId } of context.databaseTargets) {
      databaseTargetBySource.set(targetId, targetId);
    }
    if (
      manifest.domains.some(
        (domain) => !domainTargetBySource.has(domain.sourceId),
      ) ||
      manifest.databases.some(
        (database) => !databaseTargetBySource.has(database.sourceId),
      )
    ) {
      throw new Error('Restore target mapping is incomplete');
    }

    await this.prisma.$transaction(async (tx) => {
      const targetDomains = await tx.siteDomain.findMany({
        where: {
          siteId,
          id: { in: [...domainTargetBySource.values()] },
        },
        select: { id: true },
      });
      const targetDatabases = await tx.database.findMany({
        where: {
          siteId,
          id: { in: [...databaseTargetBySource.values()] },
        },
        select: { id: true },
      });
      if (
        targetDomains.length !== manifest.domains.length ||
        targetDatabases.length !== manifest.databases.length
      ) {
        throw new Error('Restore topology changed while content was restoring');
      }
      const targetDomainIds = [...domainTargetBySource.values()];
      await tx.hostnameClaim.deleteMany({
        where: { siteDomainId: { in: targetDomainIds } },
      });

      await tx.site.update({
        where: { id: siteId },
        data: {
          displayName: manifest.site.displayName,
          status:
            manifest.site.status === 'STOPPED'
              ? 'STOPPED'
              : manifest.site.status === 'ERROR'
                ? 'ERROR'
                : 'RUNNING',
          errorMessage:
            manifest.site.status === 'ERROR'
              ? manifest.site.errorMessage
              : null,
          backupExcludes: manifest.site.backupExcludes,
          backupExcludeTables: manifest.site.backupExcludeTables,
          metadata: manifest.site.metadata,
        },
      });

      for (const [index, domain] of manifest.domains.entries()) {
        const targetId = domainTargetBySource.get(domain.sourceId)!;
        const temporaryRuntimeKey = `r${createHash('sha256')
          .update(`${context.restoreId}:${targetId}`)
          .digest('hex')
          .slice(0, 31)}`;
        const temporaryDomain = `r${createHash('sha256')
          .update(`hostname:${context.restoreId}:${targetId}`)
          .digest('hex')
          .slice(0, 30)}.invalid`;
        await tx.siteDomain.update({
          where: { id: targetId },
          data: {
            domain: temporaryDomain,
            isPrimary: false,
            position: -(index + 1),
            runtimeKey: temporaryRuntimeKey,
          },
        });
      }
      for (const domain of manifest.domains) {
        const targetId = domainTargetBySource.get(domain.sourceId)!;
        const appStatus =
          domain.appStatus === DomainApplicationStatus.ERROR
            ? DomainApplicationStatus.ERROR
            : DomainApplicationStatus.RUNNING;
        await tx.siteDomain.update({
          where: { id: targetId },
          data: {
            domain: domain.domain,
            isPrimary: domain.isPrimary,
            position: domain.position,
            aliases: domain.aliases,
            filesRelPath: domain.filesRelPath,
            preset: domain.preset,
            appStatus,
            appErrorMessage:
              appStatus === DomainApplicationStatus.ERROR
                ? domain.appErrorMessage
                : null,
            phpVersion: domain.phpVersion,
            phpPoolCustom: domain.phpPoolCustom,
            runtimeKey: domain.runtimeKey,
            gitRepository: domain.gitRepository,
            deployBranch: domain.deployBranch,
            envVars: domain.envVars,
            cmsAdminUser: domain.cmsAdminUser,
            cmsAdminPasswordEnc: domain.cmsAdminPasswordEnc,
            managerPath: domain.managerPath,
            connectorsPath: domain.connectorsPath,
            cmsTablePrefix: domain.cmsTablePrefix,
            modxVersion: domain.modxVersion,
            appPort: domain.appPort,
            httpsRedirect: domain.httpsRedirect,
            nginxClientMaxBodySize: domain.nginxClientMaxBodySize,
            nginxFastcgiReadTimeout: domain.nginxFastcgiReadTimeout,
            nginxFastcgiSendTimeout: domain.nginxFastcgiSendTimeout,
            nginxFastcgiConnectTimeout: domain.nginxFastcgiConnectTimeout,
            nginxFastcgiBufferSizeKb: domain.nginxFastcgiBufferSizeKb,
            nginxFastcgiBufferCount: domain.nginxFastcgiBufferCount,
            nginxHttp2: domain.nginxHttp2,
            nginxHsts: domain.nginxHsts,
            nginxGzip: domain.nginxGzip,
            nginxRateLimitEnabled: domain.nginxRateLimitEnabled,
            nginxRateLimitRps: domain.nginxRateLimitRps,
            nginxRateLimitBurst: domain.nginxRateLimitBurst,
            nginxCustomConfig: domain.nginxCustomConfig,
          },
        });
        await createHostnameClaims(tx, {
          siteDomainId: targetId,
          domain: domain.domain,
          aliases: domain.aliases,
        });
        await tx.sslCertificate.updateMany({
          where: { siteId, domainId: targetId },
          data: {
            domains: JSON.stringify([
              domain.domain,
              ...parseSiteAliases(domain.aliases).map((alias) => alias.domain),
            ]),
          },
        });
      }

      for (const database of manifest.databases) {
        await tx.database.update({
          where: { id: databaseTargetBySource.get(database.sourceId)! },
          data: { purpose: DatabasePurpose.AUXILIARY },
        });
      }
      for (const database of manifest.databases) {
        const targetDomainId = domainTargetBySource.get(
          database.sourceSiteDomainId,
        );
        if (!targetDomainId) {
          throw new Error(
            `Restore database "${database.name}" has no domain target`,
          );
        }
        await tx.database.update({
          where: { id: databaseTargetBySource.get(database.sourceId)! },
          data: {
            siteDomainId: targetDomainId,
            purpose: database.purpose,
          },
        });
      }
    }).catch(rethrowHostnameClaimConflict);
  }

  private async removeStalePools(
    context: BackupRestoreContext,
    previous: SiteBackupManifestV2,
    current: SiteBackupManifestV2,
  ): Promise<void> {
    const targetBySource = new Map(
      context.domainTargets.map((item) => [item.sourceId, item.targetId]),
    );
    for (const { targetId } of context.domainTargets) {
      targetBySource.set(targetId, targetId);
    }
    const currentByTarget = new Map(
      current.domains.map((domain) => [
        targetBySource.get(domain.sourceId),
        domain,
      ]),
    );
    for (const oldDomain of previous.domains) {
      const targetId = targetBySource.get(oldDomain.sourceId);
      const newDomain = currentByTarget.get(targetId);
      if (
        !targetId ||
        !oldDomain.phpVersion ||
        (newDomain?.runtimeKey === oldDomain.runtimeKey &&
          newDomain?.phpVersion === oldDomain.phpVersion)
      ) {
        continue;
      }
      const removed = await this.agentRelay.emitToAgent('php:remove-pool', {
        siteDomainId: targetId,
        runtimeKey: oldDomain.runtimeKey,
        phpVersion: oldDomain.phpVersion,
      });
      if (!removed.success) {
        this.logger.warn(
          `Stale PHP pool cleanup failed for ${oldDomain.runtimeKey}: ${
            removed.error || 'unknown agent error'
          }`,
        );
      }
    }
  }

  private readRestoreContext(
    raw: string | null | undefined,
  ): BackupRestoreContext | null {
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Partial<BackupRestoreContext>;
      if (
        value.version !== 1 ||
        typeof value.restoreId !== 'string' ||
        typeof value.operationId !== 'string' ||
        typeof value.phase !== 'string' ||
        typeof value.exactMapping !== 'boolean' ||
        typeof value.startedAt !== 'string' ||
        !Array.isArray(value.domainTargets) ||
        !Array.isArray(value.databaseTargets)
      ) {
        return null;
      }
      return value as BackupRestoreContext;
    } catch {
      return null;
    }
  }

  private async writeRestoreContext(
    backupId: string,
    context: BackupRestoreContext,
  ): Promise<void> {
    await this.prisma.backup.update({
      where: { id: backupId },
      data: { restoreContext: JSON.stringify(context) },
    });
  }

  // ===========================================================================
  // Restic snapshots — list snapshots from repo (не из БД)
  // ===========================================================================

  async listResticSnapshotsForSite(
    siteId: string,
    locationId: string,
    userId: string,
    role: string,
  ) {
    await this.assertSiteAccess(siteId, userId, role);
    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    const res = await this.agentRelay.emitToAgent<{ snapshots: unknown[] }>(
      'restic:snapshots',
      {
        siteName: site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
      },
      60_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Failed to list snapshots');
    }

    // Сопоставляем snapshotId → уже есть ли в БД (Backup-запись). UI рисует "B"
    // рядом с теми, что известны системе, чтобы юзер видел "новые" снапшоты,
    // по которым у нас нет локальной Backup-записи.
    const raw = res.data?.snapshots || [];
    const snapshotIds = (raw as Array<{ id?: string }>)
      .map((s) => s.id)
      .filter((x): x is string => typeof x === 'string');
    let knownIds = new Set<string>();
    if (snapshotIds.length > 0) {
      const rows = await this.prisma.backup.findMany({
        where: {
          siteId,
          storageLocationId: locationId,
          engine: BackupEngine.RESTIC,
          resticSnapshotId: { in: snapshotIds },
        },
        select: { resticSnapshotId: true },
      });
      knownIds = new Set(rows.map((r) => r.resticSnapshotId).filter((x): x is string => !!x));
    }
    return (raw as Array<{ id?: string }>).map((s) => ({
      ...s,
      inDatabase: typeof s.id === 'string' ? knownIds.has(s.id) : false,
    }));
  }

  // ===========================================================================
  // Restore из произвольного snapshot (не из Backup-записи в БД).
  //
  // Поток:
  //   1. Берём snapshotId (id или short_id) из репы, валидируем hex.
  //   2. Создаём синтетическую Backup-запись (status=COMPLETED, engine=RESTIC,
  //      resticSnapshotId, storageLocationId) — чтобы снапшот появился в UI
  //      "Истории" и дальше был виден как нормальный бэкап. Следующий
  //      применённый retention (forget --prune) почистит дубликаты/сиротства.
  //   3. Запускаем обычный restoreBackup(backup.id, …).
  //
  // Зачем синтетическая запись, а не просто "пни restic:restore":
  //   - прогресс-события уже завязаны на backupId (socket event: backup:restore:progress)
  //   - пользователь видит, что именно он восстанавливал, в общей истории
  //   - следующий повтор (например — откат) не требует лазать в репу снова
  // ===========================================================================

  async restoreFromResticSnapshot(params: {
    siteId: string;
    locationId: string;
    snapshotId: string;
    cleanup: boolean;
    userId: string;
    role: string;
    scope?: string;
    includePaths?: string[];
    databaseIds?: string[];
    idempotencyKey?: string;
  }) {
    const {
      siteId,
      locationId,
      snapshotId,
      cleanup,
      userId,
      role,
      scope,
      includePaths,
      databaseIds,
      idempotencyKey,
    } = params;

    await this.assertSiteAccess(siteId, userId, role);

    // snapshotId: restic принимает как полный 64-hex id, так и короткий (8+).
    if (!/^[a-f0-9]{6,64}$/i.test(snapshotId)) {
      throw new BadRequestException('Некорректный snapshotId (ожидается hex-строка)');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: {
        id: true,
        name: true,
        rootPath: true,
        userId: true,
        databases: { select: { name: true, type: true } },
      },
    });
    if (!site) throw new NotFoundException('Site not found');

    // Active backup/restore check — чтобы не ходить друг другу по голове.
    const active = await this.prisma.backup.findFirst({
      where: {
        siteId,
        status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
      },
    });
    if (active) {
      throw new BadRequestException('Для этого сайта уже идёт операция с бэкапом/восстановлением');
    }

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    // Если пользователь уже импортировал этот снапшот раньше — переиспользуем запись.
    // Это защищает от мусорных дублей в истории.
    const existing = await this.prisma.backup.findFirst({
      where: {
        siteId,
        storageLocationId: locationId,
        engine: BackupEngine.RESTIC,
        resticSnapshotId: snapshotId,
      },
      select: { id: true },
    });

    let backupId: string;
    if (existing) {
      backupId = existing.id;
    } else {
      // Импортируем snapshot в БД как завершённый бэкап.
      // sizeBytes/filePath мы достоверно не знаем (это снапшот из репы),
      // но UI справится без них — это не критичное поле.
      const created = await this.prisma.backup.create({
        data: {
          siteId,
          configId: null,
          type: BackupType.FULL,
          engine: BackupEngine.RESTIC,
          status: BackupStatus.COMPLETED,
          storageType: loc.type,
          storageLocationId: locationId,
          resticSnapshotId: snapshotId,
          filePath: `restic:${snapshotId}`,
          progress: 100,
          errorMessage: 'Импортирован из репозитория (picker)',
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
      backupId = created.id;
      this.logger.log(`Imported restic snapshot ${snapshotId} as backup ${backupId} for "${site.name}"`);
    }

    // Дальше идём по обычному пути restore — весь прогресс и обработка ошибок
    // уже там отлажены.
    const restore = await this.restoreBackup(
      backupId,
      userId,
      role,
      cleanup,
      scope,
      includePaths,
      databaseIds,
      idempotencyKey,
    );
    return {
      backupId,
      imported: !existing,
      operationId: restore.operationId,
    };
  }

  // ===========================================================================
  // Selective restore: листинг первого уровня rootPath в снапшоте.
  // Только для Restic-бэкапов.
  // ===========================================================================

  async listBackupTopLevel(backupId: string, userId: string, role: string) {
    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      include: {
        site: { select: { name: true, rootPath: true, userId: true } },
        storageLocation: true,
      },
    });
    if (!backup) throw new NotFoundException('Backup not found');
    if (role !== 'ADMIN' && backup.site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }
    if (backup.engine !== BackupEngine.RESTIC) {
      throw new BadRequestException('Selective restore доступен только для Restic-бэкапов');
    }
    if (!backup.resticSnapshotId) {
      throw new BadRequestException('У этого бэкапа нет snapshotId');
    }
    if (!backup.storageLocation) {
      throw new BadRequestException('Хранилище удалено');
    }
    const loc = await this.storageLocations.getFullConfigForAgent(backup.storageLocation.id);
    if (!loc.resticPassword) {
      throw new BadRequestException('У хранилища нет пароля Restic');
    }
    const res = await this.agentRelay.emitToAgent<{ items: Array<{ name: string; type: 'dir' | 'file'; size: number }> }>(
      'restic:list-tree',
      {
        siteName: backup.site.name,
        snapshotId: backup.resticSnapshotId,
        rootPath: backup.site.rootPath,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
      },
      120_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить дерево снапшота');
    }
    return res.data?.items || [];
  }

  async listResticSnapshotTopLevel(params: {
    siteId: string;
    snapshotId: string;
    locationId: string;
    userId: string;
    role: string;
  }) {
    const { siteId, snapshotId, locationId, userId, role } = params;
    await this.assertSiteAccess(siteId, userId, role);

    if (!/^[a-f0-9]{6,64}$/i.test(snapshotId)) {
      throw new BadRequestException('Некорректный snapshotId');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true, rootPath: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }
    const res = await this.agentRelay.emitToAgent<{ items: Array<{ name: string; type: 'dir' | 'file'; size: number }> }>(
      'restic:list-tree',
      {
        siteName: site.name,
        snapshotId,
        rootPath: site.rootPath,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
      },
      120_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить дерево снапшота');
    }
    return res.data?.items || [];
  }

  // ===========================================================================
  // List backups (per-site, как раньше но теперь возвращаем engine + locationId)
  // ===========================================================================

  async listBackups(siteId: string, userId: string, role: string, page = 1, perPage = 20) {
    await this.assertSiteAccess(siteId, userId, role);

    const take = Math.min(perPage, 50);
    const skip = (page - 1) * take;

    const [backups, total] = await Promise.all([
      this.prisma.backup.findMany({
        where: { siteId },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
        select: {
          id: true,
          type: true,
          status: true,
          engine: true,
          storageType: true,
          storageLocationId: true,
          resticSnapshotId: true,
          filePath: true,
          sizeBytes: true,
          progress: true,
          startedAt: true,
          completedAt: true,
          errorMessage: true,
          baseBackupId: true,
          createdAt: true,
          storageLocation: { select: { id: true, name: true, type: true } },
        },
      }),
      this.prisma.backup.count({ where: { siteId } }),
    ]);

    return {
      backups,
      meta: { page, perPage: take, total, totalPages: Math.ceil(total / take) },
    };
  }

  async findStuckBackups() {
    return this.prisma.backup.findMany({
      where: {
        status: { in: [BackupStatus.PENDING, BackupStatus.IN_PROGRESS] },
      },
      select: { id: true, filePath: true, storageType: true },
    });
  }

  // Единая лента истории бэкапов — сайты + серверные пути + данные панели.
  // Объединяет 3 таблицы (Backup, ServerPathBackup, PanelDataBackup), сортирует
  // по createdAt desc и пагинирует. Чтобы не тянуть всё в память при больших
  // объёмах — каждая таблица отдаётся первыми (skip + take) записями,
  // мерджится, сортируется и режется. Для админ-панели хватает с запасом.
  async listUnifiedHistory(page = 1, perPage = 30) {
    const take = Math.min(perPage, 100);
    const skip = Math.max(0, (page - 1) * take);
    const fetchN = skip + take; // сколько берём из каждой таблицы

    const [siteBackups, serverBackups, panelBackups, siteTotal, serverTotal, panelTotal] = await Promise.all([
      this.prisma.backup.findMany({
        orderBy: { createdAt: 'desc' },
        take: fetchN,
        select: {
          id: true,
          type: true,
          status: true,
          engine: true,
          storageType: true,
          resticSnapshotId: true,
          filePath: true,
          sizeBytes: true,
          progress: true,
          errorMessage: true,
          baseBackupId: true,
          createdAt: true,
          startedAt: true,
          completedAt: true,
          storageLocation: { select: { id: true, name: true, type: true } },
          site: {
            select: {
              id: true,
              name: true,
              domains: {
                select: {
                  domain: true,
                  isPrimary: true,
                  position: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.serverPathBackup.findMany({
        orderBy: { createdAt: 'desc' },
        take: fetchN,
        select: {
          id: true,
          status: true,
          engine: true,
          resticSnapshotId: true,
          filePath: true,
          sizeBytes: true,
          progress: true,
          errorMessage: true,
          createdAt: true,
          startedAt: true,
          completedAt: true,
          storageLocation: { select: { id: true, name: true, type: true } },
          config: { select: { id: true, name: true, path: true } },
        },
      }),
      this.prisma.panelDataBackup.findMany({
        orderBy: { createdAt: 'desc' },
        take: fetchN,
        select: {
          id: true,
          status: true,
          engine: true,
          resticSnapshotId: true,
          filePath: true,
          sizeBytes: true,
          progress: true,
          errorMessage: true,
          createdAt: true,
          startedAt: true,
          completedAt: true,
          storageLocation: { select: { id: true, name: true, type: true } },
          config: { select: { id: true, name: true } },
        },
      }),
      this.prisma.backup.count(),
      this.prisma.serverPathBackup.count(),
      this.prisma.panelDataBackup.count(),
    ]);

    const rows: UnifiedBackupRow[] = [];
    for (const b of siteBackups) {
      const primaryDomain = b.site?.domains.find((d) => d.isPrimary);
      rows.push({
        id: b.id,
        kind: 'SITE',
        type: b.type,
        status: b.status,
        engine: b.engine,
        sourceName: b.site?.name || '—',
        sourceSubtitle: primaryDomain?.domain || b.site?.domains[0]?.domain || '',
        sourceId: b.site?.id || null,
        sizeBytes: b.sizeBytes ?? null,
        progress: b.progress,
        errorMessage: b.errorMessage,
        resticSnapshotId: b.resticSnapshotId,
        filePath: b.filePath,
        storageLocation: b.storageLocation,
        createdAt: b.createdAt,
        startedAt: b.startedAt,
        completedAt: b.completedAt,
      });
    }
    for (const b of serverBackups) {
      rows.push({
        id: b.id,
        kind: 'SERVER_PATH',
        type: 'FULL',
        status: b.status,
        engine: b.engine,
        sourceName: b.config?.name || '—',
        sourceSubtitle: b.config?.path || '',
        sourceId: b.config?.id || null,
        sizeBytes: b.sizeBytes ?? null,
        progress: b.progress,
        errorMessage: b.errorMessage,
        resticSnapshotId: b.resticSnapshotId,
        filePath: b.filePath,
        storageLocation: b.storageLocation,
        createdAt: b.createdAt,
        startedAt: b.startedAt,
        completedAt: b.completedAt,
      });
    }
    for (const b of panelBackups) {
      rows.push({
        id: b.id,
        kind: 'PANEL_DATA',
        type: 'FULL',
        status: b.status,
        engine: b.engine,
        sourceName: b.config?.name || 'Данные панели',
        sourceSubtitle: 'Панель Meowbox',
        sourceId: b.config?.id || null,
        sizeBytes: b.sizeBytes ?? null,
        progress: b.progress,
        errorMessage: b.errorMessage,
        resticSnapshotId: b.resticSnapshotId,
        filePath: b.filePath,
        storageLocation: b.storageLocation,
        createdAt: b.createdAt,
        startedAt: b.startedAt,
        completedAt: b.completedAt,
      });
    }

    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const items = rows.slice(skip, skip + take);
    const total = siteTotal + serverTotal + panelTotal;
    return {
      items,
      meta: { page, perPage: take, total, totalPages: Math.ceil(total / take) },
    };
  }

  async getBackupForDownload(backupId: string, userId: string, role: string) {
    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      select: {
        id: true,
        type: true,
        engine: true,
        filePath: true,
        status: true,
        storageType: true,
        baseBackupId: true,
        site: { select: { userId: true } },
      },
    });

    if (!backup) throw new NotFoundException('Backup not found');
    if (role !== 'ADMIN' && backup.site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }
    if (backup.status !== BackupStatus.COMPLETED) {
      throw new BadRequestException('Only completed backups can be downloaded');
    }
    if (backup.engine === BackupEngine.RESTIC) {
      throw new BadRequestException('Restic-бэкапы нельзя скачать как файл — только восстановить в сайт');
    }
    return backup;
  }

  async getBaseBackupFilePath(baseBackupId: string): Promise<string | null> {
    const base = await this.prisma.backup.findUnique({
      where: { id: baseBackupId },
      select: { filePath: true, status: true },
    });
    if (!base || base.status !== BackupStatus.COMPLETED || !base.filePath) return null;
    return base.filePath;
  }

  async deleteBackup(backupId: string, userId: string, role: string) {
    const backup = await this.prisma.backup.findUnique({
      where: { id: backupId },
      include: {
        site: { select: { userId: true, name: true } },
        differentials: { select: { id: true } },
        storageLocation: true,
        config: {
          select: { storageType: true, storageConfig: true },
        },
      },
    });

    if (!backup) throw new NotFoundException('Backup not found');
    if (role !== 'ADMIN' && backup.site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }

    return this.removeBackupWithArtifacts(backup);
  }

  private async removeBackupWithArtifacts(backup: BackupArtifactRow & {
    site: { name: string };
    differentials?: Array<{ id: string }>;
    storageType: string | null;
  }) {
    const backupId = backup.id;
    await this.backupArtifacts.cleanupBackupArtifacts(backup, backup.site.name, {
      removeLocal: true,
      removeRestic: true,
      removeRemote: true,
      strict: true,
    });

    // Облачные запросы завершаются до короткой атомарной записи метаданных.
    await this.prisma.$transaction([
      ...(backup.differentials?.length
        ? [this.prisma.backup.updateMany({
            where: { baseBackupId: backupId },
            data: { baseBackupId: null },
          })]
        : []),
      this.prisma.backup.delete({ where: { id: backupId } }),
    ]);

    return {
      filePath: backup.filePath,
      storageType: backup.storageType,
      engine: backup.engine,
      orphanedDiffs: backup.differentials?.length || 0,
    };
  }

  async cleanupOldBackups() {
    // TAR: keep the newest `retention` completed archives of every config.
    // Restic retention runs separately (applyResticRetentionIfNeeded).
    // The archive is removed from its storage before the panel row; when the
    // storage refuses, the row stays and the next run retries it.
    const configs = await this.prisma.backupConfig.findMany({
      where: { enabled: true, engine: { not: BackupEngine.RESTIC } },
      select: { id: true, retention: true },
    });

    for (const config of configs) {
      const expired = await this.prisma.backup.findMany({
        where: {
          configId: config.id,
          engine: { not: BackupEngine.RESTIC },
          status: BackupStatus.COMPLETED,
        },
        orderBy: { createdAt: 'desc' },
        skip: Math.max(1, config.retention),
        include: {
          site: { select: { name: true } },
          differentials: { select: { id: true } },
          storageLocation: true,
          config: { select: { storageType: true, storageConfig: true } },
        },
      });

      for (const backup of expired) {
        try {
          await this.removeBackupWithArtifacts(backup);
        } catch (err) {
          this.logger.warn(
            `TAR retention kept backup ${backup.id} of "${backup.site.name}": ${(err as Error).message}`,
          );
        }
      }
    }
  }

  // ===========================================================================
  // Restic diff: snapshot ↔ snapshot, snapshot ↔ live
  // ===========================================================================

  /**
   * Diff между двумя снапшотами (по их restic-snapshot id) одной репы (одно
   * хранилище для обоих). Возвращает плоский список изменений + статистика.
   */
  async diffResticSnapshots(params: {
    siteId: string;
    locationId: string;
    snapshotIdA: string;
    snapshotIdB: string;
    userId: string;
    role: string;
  }) {
    const { siteId, locationId, snapshotIdA, snapshotIdB, userId, role } = params;
    await this.assertSiteAccess(siteId, userId, role);

    if (!/^[a-f0-9]{6,64}$/i.test(snapshotIdA) || !/^[a-f0-9]{6,64}$/i.test(snapshotIdB)) {
      throw new BadRequestException('Некорректный snapshotId');
    }
    if (snapshotIdA === snapshotIdB) {
      throw new BadRequestException('Снапшоты идентичны — нечего сравнивать');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    const res = await this.agentRelay.emitToAgent<{
      items: Array<{ path: string; modifier: string }>;
      stats: {
        changedFiles: number;
        addedFiles: number;
        removedFiles: number;
        addedBytes: number;
        removedBytes: number;
      };
    }>(
      'restic:diff-snapshots',
      {
        siteName: site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
        snapshotIdA,
        snapshotIdB,
      },
      300_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить diff');
    }
    return res.data;
  }

  /**
   * Diff: снапшот vs текущие live-файлы сайта. snapshotRoot и liveRoot
   * рассчитываются автоматически по rootPath сайта.
   */
  async diffResticSnapshotWithLive(params: {
    siteId: string;
    locationId: string;
    snapshotId: string;
    userId: string;
    role: string;
  }) {
    const { siteId, locationId, snapshotId, userId, role } = params;
    await this.assertSiteAccess(siteId, userId, role);

    if (!/^[a-f0-9]{6,64}$/i.test(snapshotId)) {
      throw new BadRequestException('Некорректный snapshotId');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true, rootPath: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    const res = await this.agentRelay.emitToAgent<{
      items: Array<{ path: string; modifier: string }>;
      stats: { changedFiles: number; addedFiles: number; removedFiles: number };
    }>(
      'restic:diff-live',
      {
        siteName: site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
        snapshotId,
        snapshotRoot: site.rootPath,
        liveRoot: site.rootPath,
      },
      600_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить diff');
    }
    return res.data;
  }

  /**
   * Diff содержимого одного файла между двумя снапами.
   * filePath — путь внутри снапа (абсолютный, как restic его хранит).
   */
  async diffResticFile(params: {
    siteId: string;
    locationId: string;
    snapshotIdA: string;
    snapshotIdB: string;
    filePath: string;
    userId: string;
    role: string;
  }) {
    const { siteId, locationId, snapshotIdA, snapshotIdB, filePath, userId, role } = params;
    await this.assertSiteAccess(siteId, userId, role);

    if (!/^[a-f0-9]{6,64}$/i.test(snapshotIdA) || !/^[a-f0-9]{6,64}$/i.test(snapshotIdB)) {
      throw new BadRequestException('Некорректный snapshotId');
    }
    if (typeof filePath !== 'string' || !filePath.startsWith('/') || filePath.includes('..')) {
      throw new BadRequestException('Некорректный путь файла');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true, rootPath: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    // Безопасность: путь должен быть под rootPath сайта (нельзя сравнивать /etc/...).
    if (!filePath.startsWith(site.rootPath + '/') && filePath !== site.rootPath) {
      throw new BadRequestException('Файл вне корня сайта');
    }

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    const res = await this.agentRelay.emitToAgent<{
      binary?: boolean;
      sizeA?: number;
      sizeB?: number;
      unifiedDiff?: string;
      truncated?: boolean;
    }>(
      'restic:diff-file',
      {
        siteName: site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
        snapshotIdA,
        snapshotIdB,
        filePath,
      },
      120_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить diff файла');
    }
    return res.data;
  }

  /**
   * Diff содержимого одного файла: версия из снапа vs текущий live-файл.
   * filePath — путь внутри снапа (= live-путь, у нас они совпадают, restic
   * хранит абсолютные пути относительно ФС агента).
   */
  async diffResticFileWithLive(params: {
    siteId: string;
    locationId: string;
    snapshotId: string;
    filePath: string;
    userId: string;
    role: string;
  }) {
    const { siteId, locationId, snapshotId, filePath, userId, role } = params;
    await this.assertSiteAccess(siteId, userId, role);

    if (!/^[a-f0-9]{6,64}$/i.test(snapshotId)) {
      throw new BadRequestException('Некорректный snapshotId');
    }
    if (typeof filePath !== 'string' || !filePath.startsWith('/') || filePath.includes('..')) {
      throw new BadRequestException('Некорректный путь файла');
    }

    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { name: true, rootPath: true },
    });
    if (!site) throw new NotFoundException('Site not found');

    if (!filePath.startsWith(site.rootPath + '/') && filePath !== site.rootPath) {
      throw new BadRequestException('Файл вне корня сайта');
    }

    const loc = await this.storageLocations.getFullConfigForAgent(locationId);
    if (!loc.resticPassword) {
      throw new BadRequestException('У этого хранилища нет Restic-пароля');
    }

    const res = await this.agentRelay.emitToAgent<{
      binary?: boolean;
      sizeA?: number;
      sizeB?: number;
      unifiedDiff?: string;
      truncated?: boolean;
    }>(
      'restic:diff-file-live',
      {
        siteName: site.name,
        storage: { type: loc.type, config: loc.config, password: loc.resticPassword },
        snapshotId,
        snapshotFilePath: filePath,
        livePath: filePath,
      },
      120_000,
    );
    if (!res.success) {
      throw new BadRequestException(res.error || 'Не удалось получить diff файла');
    }
    return res.data;
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  private async assertSiteAccess(siteId: string, userId: string, role: string) {
    const site = await this.prisma.site.findUnique({
      where: { id: siteId },
      select: { userId: true },
    });

    if (!site) throw new NotFoundException('Site not found');
    if (role !== 'ADMIN' && site.userId !== userId) {
      throw new ForbiddenException('Access denied');
    }
  }
}
