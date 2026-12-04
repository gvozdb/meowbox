import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BACKUP_HOSTS } from '../config';

const MOVE_TIMEOUT_MS = 5 * 60_000;
const OPERATION_POLL_MS = 1_000;

/**
 * Yandex Disk throttles REST uploads of archive media types (.gz, .tgz, .zip…)
 * to ~128 KiB/s; the limit is chosen from the file name when the upload link
 * is issued. Archives are therefore uploaded under a neutral staging name in
 * the same folder and renamed once the upload has completed.
 */
export function yandexDiskStagingPath(remoteFilePath: string): string {
  const dir = path.posix.dirname(remoteFilePath);
  const base = path.posix.basename(remoteFilePath).replace(/\.tar\.gz$/i, '');
  return `${dir}/${base}.meowbox-partial`;
}

function validOperationUrl(href: unknown, method: unknown, origin: string): URL {
  if (typeof href !== 'string' || method !== 'GET') {
    throw new Error('Yandex Disk returned an invalid operation link');
  }
  const url = new URL(href);
  if (
    url.origin !== origin || url.username || url.password ||
    !/^\/v1\/disk\/operations\/[^/]+$/.test(url.pathname)
  ) {
    throw new Error('Yandex Disk returned an invalid operation URL');
  }
  return url;
}

/**
 * Waits until the uploaded file is present with the expected size. Yandex
 * Disk may answer a large upload with 202 (accepted, not yet stored) or keep
 * the response pending for many minutes after the body was received.
 */
export async function waitForYandexDiskFile(
  remotePath: string,
  expectedSize: number,
  token: string,
  { timeoutMs = 45 * 60_000, pollMs = 10_000 } = {},
): Promise<void> {
  const url = `https://${BACKUP_HOSTS.YANDEX_DISK_API}/v1/disk/resources?path=${encodeURIComponent(remotePath)}&fields=type,size`;
  const deadline = Date.now() + timeoutMs;
  let last = 'not found';
  while (true) {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `OAuth ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    }).catch((error: Error) => error);
    if (response instanceof Error) {
      last = response.message;
    } else if (response.ok) {
      const info = await response.json() as { type?: unknown; size?: unknown };
      if (info?.type === 'file' && info.size === expectedSize) return;
      last = `type ${String(info?.type)}, size ${String(info?.size)} of ${expectedSize}`;
    } else {
      await response.body?.cancel();
      if (response.status !== 404 && response.status !== 429 && response.status < 500) {
        throw new Error(`Yandex Disk upload check failed (HTTP ${response.status})`);
      }
      last = `HTTP ${response.status}`;
    }
    if (Date.now() + pollMs > deadline) {
      throw new Error(`Yandex Disk did not confirm the uploaded file (${last})`);
    }
    await sleep(pollMs);
  }
}

/** Renames an uploaded staging file to its final name; never overwrites. */
export async function moveYandexDiskFile(from: string, to: string, token: string): Promise<void> {
  const origin = `https://${BACKUP_HOSTS.YANDEX_DISK_API}`;
  const signal = AbortSignal.timeout(MOVE_TIMEOUT_MS);
  const options = {
    headers: { Authorization: `OAuth ${token}` },
    redirect: 'error' as const,
    signal,
  };
  const query = `from=${encodeURIComponent(from)}&path=${encodeURIComponent(to)}&overwrite=false`;
  const response = await fetch(`${origin}/v1/disk/resources/move?${query}`, { ...options, method: 'POST' });
  if (response.status === 201) {
    await response.body?.cancel();
    return;
  }
  if (response.status !== 202) {
    const body = await response.text().catch(() => '');
    throw new Error(`Yandex Disk rename failed (HTTP ${response.status}): ${body.slice(0, 200)}`);
  }
  const link = await response.json() as { href?: unknown; method?: unknown };
  const operationUrl = validOperationUrl(link?.href, link?.method, origin);
  while (true) {
    const poll = await fetch(operationUrl, { ...options, method: 'GET' });
    if (!poll.ok) {
      await poll.body?.cancel();
      throw new Error(`Yandex Disk rename status failed (HTTP ${poll.status})`);
    }
    const operation = await poll.json() as { status?: unknown };
    if (operation?.status === 'success') return;
    if (operation?.status !== 'in-progress') throw new Error('Yandex Disk rename did not succeed');
    await sleep(OPERATION_POLL_MS, undefined, { signal });
  }
}

/**
 * Best-effort removal of a staging file this upload created itself. DELETE is
 * permanent and recursive, so only a plain `*.meowbox-partial` file is removed.
 */
export async function removeYandexDiskStagingFile(stagingPath: string, token: string): Promise<void> {
  if (!/^\/.+\/[^/]+\.meowbox-partial$/.test(stagingPath.replace(/^disk:/, ''))) return;
  const resource = `https://${BACKUP_HOSTS.YANDEX_DISK_API}/v1/disk/resources?path=${encodeURIComponent(stagingPath)}`;
  const options = {
    headers: { Authorization: `OAuth ${token}` },
    redirect: 'error' as const,
    signal: AbortSignal.timeout(30_000),
  };
  try {
    const lookup = await fetch(`${resource}&fields=type`, { ...options, method: 'GET' });
    if (!lookup.ok) {
      await lookup.body?.cancel();
      return;
    }
    const info = await lookup.json() as { type?: unknown };
    if (info?.type !== 'file') return;
    const response = await fetch(`${resource}&permanently=true`, { ...options, method: 'DELETE' });
    await response.body?.cancel();
  } catch {
    // The backup already failed; a leftover partial file is harmless.
  }
}
