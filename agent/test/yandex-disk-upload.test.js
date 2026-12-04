'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  moveYandexDiskFile,
  removeYandexDiskStagingFile,
  waitForYandexDiskFile,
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
  const requests = stubFetch(t, [json({ type: 'file', size: 4 }), new Response(null, { status: 201 })]);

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
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'POST']);
  assert.equal(new URL(requests[0].url).searchParams.get('path'), STAGING);
  assert.equal(new URL(requests[1].url).searchParams.get('path'), ARCHIVE);
});

test('upload check waits for the exact size and accepts late storage', async (t) => {
  const requests = stubFetch(t, [
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }),
    json({ type: 'file', size: 10 }),
    json({ type: 'file', size: 42 }),
  ]);
  await waitForYandexDiskFile(STAGING, 42, 'test-token', { timeoutMs: 1000, pollMs: 1 });
  assert.equal(requests.length, 4);
  assert.equal(requests[0].options.redirect, 'error');
});

test('upload check fails on timeout, wrong type or authentication error', async (t) => {
  stubFetch(t, [
    ...Array.from({ length: 50 }, () => json({ type: 'file', size: 10 })),
  ]);
  await assert.rejects(
    waitForYandexDiskFile(STAGING, 42, 'test-token', { timeoutMs: 20, pollMs: 5 }),
    /did not confirm.*size 10 of 42/,
  );
  t.mock.restoreAll();
  stubFetch(t, [new Response(null, { status: 401 })]);
  await assert.rejects(waitForYandexDiskFile(STAGING, 42, 'test-token', { pollMs: 1 }), /401/);
});

test('a connection lost after the whole body was sent is settled by the Disk check', async (t) => {
  const { BackupExecutor } = require('../src/backup/backup.executor');
  const executor = new BackupExecutor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yd-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'archive.tar.gz');
  fs.writeFileSync(local, 'data');
  t.mock.method(executor, 'yandexDiskRequest', async (method) =>
    method === 'GET' ? JSON.stringify({ href: 'https://uploader.test/put' }) : '');
  t.mock.method(executor, 'uploadFileToUrl', async () => {
    throw Object.assign(new Error('Upload response timeout'), { bodySent: true });
  });
  const requests = stubFetch(t, [json({ type: 'file', size: 4 }), new Response(null, { status: 201 })]);
  const result = await executor.uploadToYandexDisk(local, path.posix.basename(ARCHIVE), {
    oauthToken: 'test-token', remotePath: FOLDER,
  });
  assert.equal(result, `yandex-disk:${ARCHIVE}`);
  assert.deepEqual(requests.map((r) => r.options.method), ['GET', 'POST']);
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

test('upload timeouts say whether the whole body had been sent', async (t) => {
  const https = require('node:https');
  const { Writable } = require('node:stream');
  const { BackupExecutor } = require('../src/backup/backup.executor');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yd-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = path.join(dir, 'archive.tar.gz');
  fs.writeFileSync(local, 'data');
  let fake;
  t.mock.method(https, 'request', () => {
    fake = new Writable({ autoDestroy: false, write(_chunk, _enc, cb) { setTimeout(cb, 20); } });
    fake.setTimeout = (_ms, cb) => { fake.onTimeout = cb; };
    return fake;
  });
  const executor = new BackupExecutor();

  const early = executor.uploadFileToUrl('https://uploader.test/put', local);
  await new Promise((r) => setImmediate(r));
  fake.onTimeout();
  await assert.rejects(early, (e) => e.message === 'Upload timeout' && e.bodySent === false);

  const late = executor.uploadFileToUrl('https://uploader.test/put', local);
  await new Promise((r) => fake.on('finish', r));
  fake.onTimeout();
  await assert.rejects(late, (e) => e.message === 'Upload response timeout' && e.bodySent === true);
});
