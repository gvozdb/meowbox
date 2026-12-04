'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  moveYandexDiskFile,
  removeYandexDiskStagingFile,
  yandexDiskStagingPath,
} = require('../src/backup/yandex-disk-upload');
const { BACKUP_HOSTS } = require('../src/config');

const API = `https://${BACKUP_HOSTS.YANDEX_DISK_API}`;
const FOLDER = '/Backups/203.0.113.10';
const ARCHIVE = `${FOLDER}/demo_full_2026-12-04T09-21-12_fdcb8e84.tar.gz`;
const STAGING = `${FOLDER}/demo_full_2026-12-04T09-21-12_fdcb8e84.meowbox-partial`;
const operationUrl = `${API}/v1/disk/operations/test-operation`;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function stubFetch(t, responses) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: String(url), options });
    assert.ok(responses.length, `unexpected request ${options?.method} ${url}`);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  return requests;
}

test('staging name drops the archive extension and stays in the same folder', () => {
  assert.equal(yandexDiskStagingPath(ARCHIVE), STAGING);
  assert.equal(path.posix.dirname(yandexDiskStagingPath(ARCHIVE)), FOLDER);
  assert.doesNotMatch(yandexDiskStagingPath(ARCHIVE), /\.(gz|tar|zip|tgz)/);
});

test('rename never overwrites and accepts a synchronous result', async (t) => {
  const requests = stubFetch(t, [new Response(null, { status: 201 })]);
  await moveYandexDiskFile(STAGING, ARCHIVE, 'test-token');
  const url = new URL(requests[0].url);
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(url.pathname, '/v1/disk/resources/move');
  assert.equal(url.searchParams.get('from'), STAGING);
  assert.equal(url.searchParams.get('path'), ARCHIVE);
  assert.equal(url.searchParams.get('overwrite'), 'false');
});

test('asynchronous rename polls the operation until success', async (t) => {
  const requests = stubFetch(t, [
    json({ href: operationUrl, method: 'GET' }, 202),
    json({ status: 'in-progress' }),
    json({ status: 'success' }),
  ]);
  await moveYandexDiskFile(STAGING, ARCHIVE, 'test-token');
  assert.deepEqual(requests.map((r) => r.options.method), ['POST', 'GET', 'GET']);
  assert.equal(requests[1].url, operationUrl);
});

test('rename failures are reported, including foreign operation links', async (t) => {
  stubFetch(t, [
    new Response('{"error":"DiskResourceAlreadyExistsError"}', { status: 409 }),
    json({ href: 'https://evil.test/v1/disk/operations/x', method: 'GET' }, 202),
    json({ href: operationUrl, method: 'GET' }, 202),
    json({ status: 'failed' }),
  ]);
  await assert.rejects(moveYandexDiskFile(STAGING, ARCHIVE, 'test-token'), /409/);
  await assert.rejects(moveYandexDiskFile(STAGING, ARCHIVE, 'test-token'), /invalid operation URL/);
  await assert.rejects(moveYandexDiskFile(STAGING, ARCHIVE, 'test-token'), /did not succeed/);
});

test('staging cleanup removes only a plain partial file', async (t) => {
  const requests = stubFetch(t, [
    json({ type: 'file' }), new Response(null, { status: 204 }),
    json({ type: 'dir' }),
    new Response(null, { status: 404 }),
  ]);
  await removeYandexDiskStagingFile(STAGING, 'test-token');
  await removeYandexDiskStagingFile(STAGING, 'test-token');
  await removeYandexDiskStagingFile(STAGING, 'test-token');
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'DELETE', 'GET', 'GET']);
  assert.ok(requests[1].url.endsWith(`path=${encodeURIComponent(STAGING)}&permanently=true`));
});

test('staging cleanup makes no request for anything but a partial file', async (t) => {
  const requests = stubFetch(t, []);
  for (const p of [ARCHIVE, FOLDER, '/', '/x.meowbox-partial', `${FOLDER}/a.meowbox-partial/b`, '']) {
    await removeYandexDiskStagingFile(p, 'test-token');
  }
  assert.equal(requests.length, 0);
});

test('upload goes to the staging name and is renamed to the archive name', async (t) => {
  const { BackupExecutor } = require('../src/backup/backup.executor');
  const executor = new BackupExecutor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yd-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'archive.tar.gz');
  fs.writeFileSync(local, 'data');
  const apiCalls = [];
  t.mock.method(executor, 'yandexDiskRequest', async (method, p) => {
    apiCalls.push(`${method} ${decodeURIComponent(p)}`);
    return method === 'GET' ? JSON.stringify({ href: 'https://uploader.test/put' }) : '';
  });
  const uploads = [];
  t.mock.method(executor, 'uploadFileToUrl', async (url, file) => { uploads.push([url, file]); });
  const requests = stubFetch(t, [new Response(null, { status: 201 })]);

  const result = await executor.uploadToYandexDisk(local, path.posix.basename(ARCHIVE), {
    oauthToken: 'test-token', remotePath: FOLDER,
  });

  assert.equal(result, `yandex-disk:${ARCHIVE}`);
  assert.deepEqual(apiCalls, [
    'PUT /v1/disk/resources?path=/Backups',
    `PUT /v1/disk/resources?path=${FOLDER}`,
    `GET /v1/disk/resources/upload?path=${STAGING}&overwrite=true`,
  ]);
  assert.deepEqual(uploads, [['https://uploader.test/put', local]]);
  assert.equal(new URL(requests[0].url).searchParams.get('path'), ARCHIVE);
});

test('a failed upload removes the staging file and keeps the error', async (t) => {
  const { BackupExecutor } = require('../src/backup/backup.executor');
  const executor = new BackupExecutor();
  t.mock.method(executor, 'yandexDiskRequest', async (method) =>
    method === 'GET' ? JSON.stringify({ href: 'https://uploader.test/put' }) : '');
  t.mock.method(executor, 'uploadFileToUrl', async () => { throw new Error('Upload failed with status 507'); });
  const requests = stubFetch(t, [json({ type: 'file' }), new Response(null, { status: 204 })]);

  await assert.rejects(
    executor.uploadToYandexDisk('/nonexistent', path.posix.basename(ARCHIVE), {
      oauthToken: 'test-token', remotePath: FOLDER,
    }),
    /507/,
  );
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'DELETE']);
  assert.ok(requests[1].url.includes(encodeURIComponent(STAGING)));
});
