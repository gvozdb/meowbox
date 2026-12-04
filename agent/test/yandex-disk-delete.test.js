'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { deleteYandexDiskBackup } = require('../src/backup/yandex-disk-delete');
const { assertRemoteBackupArchive } = require('../src/backup/remote-backup-path');
const { BACKUP_HOSTS } = require('../src/config');
const operationUrl = `https://${BACKUP_HOSTS.YANDEX_DISK_API}/v1/disk/operations/test-operation`;
const accepted = (href = operationUrl) => new Response(JSON.stringify({ href, method: 'GET' }), { status: 202 });
const operation = (status) => new Response(JSON.stringify({ status }));
const file = () => new Response(JSON.stringify({ type: 'file' }));
const FOLDER = '/Backups/203.0.113.10';
const ARCHIVE = `${FOLDER}/demo_full_2026-12-04T09-21-12_fdcb8e84.tar.gz`;
const del = (token = 'test-token', remotePath = ARCHIVE, folder = FOLDER) =>
  deleteYandexDiskBackup(remotePath, token, folder);

function stubFetch(t, responses) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: String(url), options });
    assert.ok(responses.length, 'unexpected request');
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  return requests;
}

test('Yandex deletion accepts confirmed deletion and an already absent file', async (t) => {
  const requests = stubFetch(t, [file(), new Response(null, { status: 204 }), new Response(null, { status: 404 })]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await del(), { success: true });
  }
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'DELETE', 'GET']);
  assert.match(requests[0].url, /fields=type$/);
  assert.equal(requests[1].options.redirect, 'error');
  assert.ok(requests[1].url.endsWith(`path=${encodeURIComponent(ARCHIVE)}&permanently=true`));
});

test('Yandex async deletion polls until success without repeating DELETE', async (t) => {
  const requests = stubFetch(t, [file(), accepted(), operation('in-progress'), operation('success')]);
  assert.deepEqual(await del(), { success: true });
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'DELETE', 'GET', 'GET']);
  assert.equal(requests[2].url, operationUrl);
  assert.equal(requests[1].options.signal, requests[3].options.signal);
});

test('Yandex failed or malformed operation is not reported as deleted', async (t) => {
  stubFetch(t, [file(), accepted(), operation('failed'), file(), accepted(), operation('unknown')]);
  for (let i = 0; i < 2; i++) {
    assert.equal((await del()).success, false);
  }
});

test('Yandex operation link cannot send OAuth to another origin or API path', async (t) => {
  const urls = ['https://evil.test/v1/disk/operations/a', operationUrl.replace('https:', 'http:'),
    `https://${BACKUP_HOSTS.YANDEX_DISK_API}/v1/disk/resources`,
    operationUrl.replace('https://', 'https://user:password@')];
  const requests = stubFetch(t, urls.flatMap((url) => [file(), accepted(url)]));
  for (const url of urls) {
    const result = await del();
    assert.equal(result.success, false, url);
  }
  assert.equal(requests.length, urls.length * 2);
  assert.deepEqual([...new Set(requests.map((r) => r.options.method))], ['GET', 'DELETE']);
});

test('Yandex timeout and authentication failure retain an unsuccessful result', async (t) => {
  const requests = stubFetch(t, [
    file(), accepted(), new DOMException('Timed out', 'TimeoutError'),
    new Response(null, { status: 401 }),
  ]);
  assert.equal((await del()).success, false);
  assert.match((await del()).error, /401/);
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'DELETE', 'GET', 'GET']);
});

test('Yandex missing credentials make no network request', async (t) => {
  const requests = stubFetch(t, []);
  assert.equal((await deleteYandexDiskBackup(ARCHIVE, undefined, FOLDER)).success, false);
  assert.equal(requests.length, 0);
});

test('Yandex never deletes a folder even when it has an archive-like name', async (t) => {
  const requests = stubFetch(t, [new Response(JSON.stringify({ type: 'dir' }))]);
  const result = await del();
  assert.equal(result.success, false);
  assert.match(result.error, /not a file/);
  assert.deepEqual(requests.map((r) => r.options.method), ['GET']);
});

test('Yandex refuses paths outside the backup folder without any request', async (t) => {
  const requests = stubFetch(t, []);
  const refused = [
    ['/', FOLDER],
    [FOLDER, FOLDER],
    ['/Backups', FOLDER],
    ['/Documents/photo.tar.gz', FOLDER],
    [`${FOLDER}/../other.tar.gz`, FOLDER],
    [`${FOLDER}/nested/demo.tar.gz`, FOLDER],
    [`${FOLDER}/notes.txt`, FOLDER],
    [`${FOLDER}/.tar.gz`, FOLDER],
    ['/demo_full.tar.gz', '/'],
    ['/demo_full.tar.gz', ''],
    ['relative/demo.tar.gz', 'relative'],
  ];
  for (const [remotePath, folder] of refused) {
    const result = await del('test-token', remotePath, folder);
    assert.equal(result.success, false, `${remotePath} in ${folder}`);
  }
  assert.equal(requests.length, 0);
});

test('backup archive guard normalizes equivalent folder spellings', () => {
  assert.equal(assertRemoteBackupArchive(`disk:${ARCHIVE}`, `${FOLDER}/`), ARCHIVE);
  assert.equal(assertRemoteBackupArchive(ARCHIVE, `disk:${FOLDER}`), ARCHIVE);
  assert.throws(() => assertRemoteBackupArchive(`${FOLDER}//x/../demo.tar.gz`, FOLDER));
});

test('remote deletion router applies the folder guard to every cloud type', async (t) => {
  const { BackupExecutor } = require('../src/backup/backup.executor');
  const https = require('node:https');
  const requests = stubFetch(t, []);
  t.mock.method(https, 'request', () => { throw new Error('unexpected WebDAV request'); });
  const executor = new BackupExecutor();
  const yandex = await executor.deleteRemoteBackup('yandex-disk:/Documents', { oauthToken: 'x', remotePath: FOLDER });
  const mailru = await executor.deleteRemoteBackup('cloud-mail-ru:/', { username: 'u', password: 'p', remotePath: FOLDER });
  const defaultRoot = await executor.deleteRemoteBackup('yandex-disk:/Backups', { oauthToken: 'x' });
  for (const result of [yandex, mailru, defaultRoot]) assert.equal(result.success, false);
  assert.equal(requests.length, 0);
});
