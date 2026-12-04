'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ResticExecutor, RESTIC_READ_TIMEOUT_MS } = require('../src/backup/restic.executor');

const storage = {
  type: 'S3',
  config: {
    bucket: 'backup-bucket', endpoint: 'https://s3.example.test', prefix: 'meowbox',
    accessKey: 'access-key', secretKey: 'secret-key',
  },
  password: 'restic-password',
};

const MISSING = 'Fatal: unable to open config file: Stat: The specified key does not exist.\n'
  + 'Is there a repository at the following location?';

function mockRestic(results) {
  const calls = [];
  const restic = new ResticExecutor();
  restic.executor = {
    async execute(command, args, options) {
      calls.push({ command, args: args.slice(2), options });
      assert.ok(results.length, `unexpected restic ${args.slice(2).join(' ')}`);
      return results.shift();
    },
  };
  return { restic, calls };
}

const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
const fail = (stderr, exitCode = 1) => ({ exitCode, stdout: '', stderr });

test('snapshot listing is a single read-only restic run with a long timeout', async () => {
  const snapshot = { id: 'a'.repeat(64), short_id: 'aaaaaaaa', time: '2026-12-04T13:29:24Z', paths: ['/var/www/demo'] };
  const { restic, calls } = mockRestic([ok(JSON.stringify([snapshot]))]);
  assert.deepEqual(await restic.listSnapshots('demo', storage), { success: true, snapshots: [snapshot] });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['snapshots', '--json', '--no-lock', '--tag', 'site:demo']);
  assert.equal(calls[0].options.timeout, RESTIC_READ_TIMEOUT_MS);
  assert.ok(RESTIC_READ_TIMEOUT_MS >= 120_000 && RESTIC_READ_TIMEOUT_MS < 300_000);
});

test('snapshot listing of a repository that does not exist yet is empty', async () => {
  const { restic, calls } = mockRestic([fail(MISSING)]);
  assert.deepEqual(await restic.listSnapshots('demo', storage), { success: true, snapshots: [] });
  assert.equal(calls.length, 1);
});

test('snapshot listing reports timeouts and wrong passwords', async () => {
  const { restic } = mockRestic([fail('', 124), fail('Fatal: wrong password or no key found')]);
  assert.match((await restic.listSnapshots('demo', storage)).error, /timed out/);
  assert.match((await restic.listSnapshots('demo', storage)).error, /wrong password/);
});

test('repository check never runs init when the storage is merely slow or failing', async () => {
  const { restic, calls } = mockRestic([
    fail('', 124),
    fail('Fatal: unable to open repository: Get "https://s3.example.test/": dial tcp: i/o timeout'),
    fail('Fatal: wrong password or no key found'),
  ]);
  assert.match((await restic.ensureRepoInit('demo', storage)).error, /timed out/);
  assert.match((await restic.ensureRepoInit('demo', storage)).error, /i\/o timeout/);
  assert.equal((await restic.ensureRepoInit('demo', storage)).error, 'Неверный пароль репозитория Restic');
  assert.deepEqual(calls.map((c) => c.args[0]), ['cat', 'cat', 'cat']);
  assert.ok(calls.every((c) => c.options.timeout === RESTIC_READ_TIMEOUT_MS));
});

test('repository check initialises only a missing repository', async () => {
  const { restic, calls } = mockRestic([fail(MISSING), ok('created restic repository')]);
  assert.deepEqual(await restic.ensureRepoInit('demo', storage), { success: true });
  assert.deepEqual(calls.map((c) => c.args[0]), ['cat', 'init']);
});
