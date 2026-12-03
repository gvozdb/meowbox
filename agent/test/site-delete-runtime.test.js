'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// realpath: на macOS tmpdir — симлинк (/var → /private/var), а менеджер
// сверяет realpath корня с ним самим.
const fixture = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'meowbox-site-delete-'));
const sitesRoot = path.join(fixture, 'sites');
fs.mkdirSync(sitesRoot, { recursive: true });
process.env.ALLOWED_SITE_ROOT_PREFIXES = sitesRoot;

const { SystemUserManager } = require('../src/system/user.manager');
const { ApplicationSnapshotManager } = require('../src/runtime/application-snapshot.manager');
const { ResticExecutor, onlyMissingSnapshotErrors } = require('../src/backup/restic.executor');

test.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

function fakeExecutor({ uid = '1005', pidsSequence = [[]] } = {}) {
  const calls = [];
  let psCalls = 0;
  return {
    calls,
    execute: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'id') return { exitCode: 0, stdout: `${uid}\n`, stderr: '' };
      if (cmd === 'ps') {
        const pids = pidsSequence[Math.min(psCalls, pidsSequence.length - 1)];
        psCalls += 1;
        return {
          exitCode: pids.length ? 0 : 1,
          stdout: pids.map((pid) => `  ${pid}`).join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
}

test('deleteUser stops PM2, kills SFTP/SSH sessions and clears crontab before userdel', async () => {
  const executor = fakeExecutor({ pidsSequence: [[4242, 4243], [4242], []] });
  const manager = new SystemUserManager(executor);

  const result = await manager.deleteUser('demo');

  assert.deepEqual(result, { success: true });
  const commands = executor.calls.map((call) => call.join(' '));
  const order = (prefix) => commands.findIndex((command) => command.startsWith(prefix));
  assert.ok(order('systemctl disable --now pm2@demo') >= 0);
  assert.ok(order('pkill -TERM -u demo') > order('systemctl disable --now pm2@demo'));
  assert.ok(order('crontab -r -u demo') > order('pkill -TERM -u demo'));
  assert.ok(order('userdel demo') > order('crontab -r -u demo'));
  assert.ok(order('systemctl reset-failed pm2@demo.service') > order('userdel demo'));
});

test('deleteUser escalates to SIGKILL and fails without userdel if processes survive', async () => {
  const executor = fakeExecutor({ pidsSequence: [[777]] });
  const manager = new SystemUserManager(executor);
  manager.terminateUserProcesses = ((original) => (username) =>
    original.call(manager, username, { termWaitMs: 20, killWaitMs: 20, pollMs: 5 }))(
    manager.terminateUserProcesses,
  );

  const result = await manager.deleteUser('demo');

  assert.equal(result.success, false);
  assert.match(result.error, /still running after SIGKILL: 777/);
  const commands = executor.calls.map((call) => call.join(' '));
  assert.ok(commands.includes('pkill -KILL -u demo'));
  assert.ok(!commands.some((command) => command.startsWith('userdel')));
});

test('deleteUser refuses system accounts and invalid names', async () => {
  const systemUser = fakeExecutor({ uid: '33' });
  assert.equal((await new SystemUserManager(systemUser).deleteUser('www-data')).success, false);
  assert.ok(!systemUser.calls.some(([cmd]) => cmd === 'pkill' || cmd === 'userdel'));

  const invalid = fakeExecutor();
  assert.equal((await new SystemUserManager(invalid).deleteUser('../root')).success, false);
  assert.equal(invalid.calls.length, 0);
});

test('purgeSiteRootTrash removes only trash of the deleted site', async () => {
  const manager = new ApplicationSnapshotManager();
  const trash = path.join(sitesRoot, '.meowbox-trash');
  const own = path.join(trash, 'demo-30000000-0000-4000-8000-000000000003-files');
  const ownOld = path.join(trash, 'demo-40000000-0000-4000-8000-000000000004');
  const foreign = path.join(trash, 'demo-shop-50000000-0000-4000-8000-000000000005-files');
  const other = path.join(trash, 'other-60000000-0000-4000-8000-000000000006-files');
  for (const dir of [own, ownOld, foreign, other]) {
    fs.mkdirSync(path.join(dir, 'www'), { recursive: true });
  }

  const result = await manager.purgeSiteRootTrash({
    operationId: '30000000-0000-4000-8000-000000000003',
    rootPath: path.join(sitesRoot, 'demo'),
  });

  assert.equal(result.success, true, result.error);
  assert.deepEqual(result.removed.sort(), [own, ownOld].sort());
  assert.equal(fs.existsSync(own), false);
  assert.equal(fs.existsSync(ownOld), false);
  assert.equal(fs.existsSync(foreign), true);
  assert.equal(fs.existsSync(other), true);
});

test('purgeSiteRootTrash refuses while the site root still exists', async () => {
  const manager = new ApplicationSnapshotManager();
  fs.mkdirSync(path.join(sitesRoot, 'live'), { recursive: true });
  const result = await manager.purgeSiteRootTrash({
    operationId: '30000000-0000-4000-8000-000000000003',
    rootPath: path.join(sitesRoot, 'live'),
  });
  assert.equal(result.success, false);
});

test('restic forget treats already-forgotten snapshots as deleted', () => {
  assert.equal(
    onlyMissingSnapshotErrors('Ignoring "abcdef12": no matching ID found for prefix "abcdef12"\n'),
    true,
  );
  assert.equal(onlyMissingSnapshotErrors('Fatal: unable to open config file: Access Denied\n'), false);
  assert.equal(onlyMissingSnapshotErrors(''), false);
});

test('restic deleteSnapshots skips already-gone snapshots, forgets in batches and prunes once', async () => {
  const ids = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(8, '0'));
  ids[3] = 'deadbeef'; // уже удалён retention: в репозитории его нет
  const present = ids.filter((id) => id !== 'deadbeef').map((id) => id.padEnd(64, 'a'));
  const calls = [];
  const executor = {
    execute: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes('snapshots') && !args.includes('--tag')) {
        return { exitCode: 0, stdout: JSON.stringify(present.map((id) => ({ id }))), stderr: '' };
      }
      if (args.includes('forget') && args.some((arg) => arg.startsWith('deadbeef'))) {
        throw new Error('restic would retry a missing snapshot file for 15 minutes');
      }
      return { exitCode: 0, stdout: '[]', stderr: '' };
    },
  };
  const restic = new ResticExecutor();
  restic.executor = executor;
  restic.buildResticBaseArgs = () => ['-r', 'repo'];
  restic.buildEnv = () => ({});
  let sweeps = 0;
  let prunes = 0;
  restic.sweepUnreferencedSiteDatabases = async () => { sweeps += 1; };
  restic.pruneRepository = async () => { prunes += 1; };

  const result = await restic.deleteSnapshots('demo', ids, { type: 'LOCAL', config: {}, password: 'x' });

  assert.deepEqual(result, { success: true });
  const unlockAt = calls.findIndex((call) => call.includes('unlock'));
  const firstForgetAt = calls.findIndex((call) => call.includes('forget'));
  assert.ok(unlockAt >= 0 && unlockAt < firstForgetAt, 'stale locks are cleared before forget');
  assert.ok(!calls[unlockAt].includes('--remove-all'), 'only stale locks are removed');
  const forgets = calls.filter((call) => call.includes('forget'));
  assert.equal(forgets.length, 2);
  assert.equal(forgets[0].filter((arg) => /^[0-9a-f]{64}$/.test(arg)).length, 100);
  assert.equal(forgets[1].filter((arg) => /^[0-9a-f]{64}$/.test(arg)).length, 49);
  assert.equal(sweeps, 1);
  assert.equal(prunes, 1);

  const invalid = await restic.deleteSnapshots('demo', ['not-an-id;rm'], { type: 'LOCAL', config: {}, password: 'x' });
  assert.equal(invalid.success, false);
});

test('restic deleteSnapshot succeeds without forget when the snapshot is already gone', async () => {
  const calls = [];
  const restic = new ResticExecutor();
  restic.executor = {
    execute: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { exitCode: 0, stdout: '[]', stderr: '' };
    },
  };
  restic.buildResticBaseArgs = () => ['-r', 'repo'];
  restic.buildEnv = () => ({});
  restic.pruneRepository = async () => { throw new Error('prune must not run'); };

  const result = await restic.deleteSnapshot('demo', 'b6a0c673c2', { type: 'LOCAL', config: {}, password: 'x' });

  assert.deepEqual(result, { success: true });
  assert.ok(!calls.some((call) => call.includes('forget')));
});
