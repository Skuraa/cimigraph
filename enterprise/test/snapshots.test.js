import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { migrate, openDatabase } from '../src/database.js';
import { catalog } from '../src/catalog.js';
import { indexQueue } from '../src/index-queue.js';
import { nativeQuery } from '../src/native.js';
import { snapshotReads } from '../src/snapshots.js';

// D05 / R10: a native query that still reads an old snapshot must not lose it
// to reclamation, and a crashed reader must not hold reclamation up for good.
const worker = new URL('./reader-worker.js', import.meta.url);
const node = (id) => ({ type: 'node', data: { id, label: 'Method', name: id } });
async function until(check) {
  for (const end = Date.now() + 15000; !(await check()); await sleep(10))
    if (Date.now() > end) throw new Error('Condition not met in time');
}

for (const driver of ['sqlite', 'postgres'])
  test(
    driver + ' snapshot read leases',
    { skip: driver === 'postgres' && !process.env.TEST_DATABASE_URL },
    async (t) => {
      const opts = {
        CIMIGRAPH_DRIVER: driver,
        CIMIGRAPH_SQLITE: ':memory:',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
      };
      const kb = randomUUID(),
        id = randomUUID(),
        sourceId = randomUUID();
      const root = mkdtempSync(join(tmpdir(), 'cimigraph-snapshots-'));
      const snapshots = Array.from({ length: 13 }, () => randomUUID());
      for (const snapshot of snapshots) mkdirSync(join(root, snapshot));
      process.env.CIMIGRAPH_SNAPSHOT_ROOT = root;
      const db = await openDatabase(opts);
      await migrate(db);
      // Managed graphs carry their snapshot only next to a source binding.
      await db.query('INSERT INTO cimigraph_sources VALUES (?,?,?,?,?)', [
        id,
        kb,
        sourceId,
        'https://code.example.org/lease.git',
        'main',
      ]);
      // The reclaimer runs on its own connection, as the indexer does.
      const replica = driver === 'postgres' ? await openDatabase(opts) : db;
      const store = catalog(db),
        jobs = indexQueue(replica, () => {}),
        reads = snapshotReads(db);
      t.after(async () => {
        delete process.env.CIMIGRAPH_SNAPSHOT_ROOT;
        for (const table of ['snapshot_reads', 'snapshot_claims', 'retired_indexes'])
          await db.query(
            `DELETE FROM cimigraph_${table} WHERE snapshot_id IN (${snapshots.map(() => '?').join(',')})`,
            snapshots,
          );
        await db.query('DELETE FROM cimigraph_graphs WHERE kb_id=?', [kb]);
        await db.query('DELETE FROM cimigraph_sources WHERE kb_id=?', [kb]);
        if (replica !== db) await replica.close();
        await db.close();
        rmSync(root, { recursive: true, force: true });
      });
      let current;
      const publish = async (snapshot, records = [node('pay')]) => {
        current = await store.publish(kb, id, { name: 'lease' }, records, current?.revision, {
          snapshotId: snapshot,
          sourceId,
        });
        return current;
      };
      const age = (snapshot) =>
        db.query('UPDATE cimigraph_retired_indexes SET retired=1 WHERE snapshot_id=?', [snapshot]);
      const leases = async (snapshot) =>
        (
          await db.query('SELECT reader FROM cimigraph_snapshot_reads WHERE snapshot_id=?', [
            snapshot,
          ])
        ).length;
      // A shared database may hold other suites' snapshots; only ours matter.
      const prune = async () =>
        (await jobs.prune())
          .map((row) => row.snapshot_id)
          .filter((snapshot) => snapshots.includes(snapshot));

      await t.test(
        'a snapshot being read survives a concurrent publish and reclamation',
        async () => {
          const [first, second] = snapshots;
          await publish(first);
          const releaseFile = join(root, 'release');
          const query = nativeQuery(
            store,
            reads,
            kb,
            'read_file',
            { graphId: id, releaseFile },
            { worker },
          );
          await until(async () => (await leases(first)) === 1);
          // A newer revision retires the snapshot the reader still uses, and
          // its grace period has elapsed by the time the reclaimer runs.
          await publish(second, [node('pay'), node('send')]);
          await age(first);
          assert.deepEqual(await prune(), []);
          assert.equal(existsSync(join(root, first)), true);
          writeFileSync(releaseFile, '');
          await assert.rejects(query, { status: 409, message: 'Graph changed' });
          assert.equal(await leases(first), 0);
          assert.deepEqual(await prune(), [first]);
          await jobs.reclaimed(first);
          assert.deepEqual(await prune(), []);
          assert.deepEqual(
            await db.query(
              'SELECT snapshot_id FROM cimigraph_retired_indexes WHERE snapshot_id=?',
              [first],
            ),
            [],
          );
        },
      );

      if (driver === 'postgres')
        await t.test('a waiting reclaimer sees the reader commit its lease', async () => {
          const snapshot = snapshots[8];
          await db.query('INSERT INTO cimigraph_retired_indexes VALUES (?,1)', [snapshot]);
          const gate = Promise.withResolvers();
          let pid;
          const acquiring = reads.acquire(snapshot, async (q) => {
            [{ pid }] = await q('SELECT pg_backend_pid() AS pid');
            await gate.promise;
          });
          acquiring.catch(() => {});
          let pruning;
          try {
            await until(() => pid !== undefined);
            pruning = prune();
            pruning.catch(() => {});
            // Wait for a real database lock conflict, not a timed guess that
            // prune has reached the advisory lock before acquisition commits.
            await until(async () =>
              Boolean(
                (
                  await db.query(
                    `SELECT 1 FROM pg_locks held JOIN pg_locks waiting
                     USING (locktype, database, classid, objid, objsubid)
                     WHERE held.pid=? AND held.locktype='advisory'
                       AND held.granted AND NOT waiting.granted`,
                    [pid],
                  )
                ).length,
              ),
            );
            gate.resolve();
            await acquiring;
            assert.deepEqual(await pruning, []);
            assert.equal(await leases(snapshot), 1);
          } finally {
            gate.resolve();
            const reader = await acquiring.catch(() => {});
            await pruning?.catch(() => {});
            if (reader) await reads.release(snapshot, reader);
          }
          assert.deepEqual(await prune(), [snapshot]);
          await jobs.reclaimed(snapshot);
        });

      if (driver === 'postgres') {
        // Interpose on the candidate statement while preserving the real
        // transaction and connection for every SQL statement under test.
        const observedPruner = (candidates, locking = () => {}) =>
          indexQueue(
            {
              ...db,
              transaction: (fn, begin) =>
                db.transaction(
                  (q) =>
                    fn(async (sql, params) => {
                      const rows = await q(sql, params);
                      if (sql.includes('pg_advisory_xact_lock')) locking(params[0]);
                      if (
                        sql.includes('FROM cimigraph_retired_indexes r') &&
                        sql.includes('LIMIT 50')
                      )
                        return candidates(rows);
                      return rows;
                    }),
                  begin,
                ),
            },
            () => {},
          );

        await t.test('reclaimers lock overlapping candidates in the same order', async () => {
          const ids = snapshots.slice(9, 11).sort();
          for (const snapshot of ids)
            await db.query('INSERT INTO cimigraph_retired_indexes VALUES (?,1)', [snapshot]);
          const order = [];
          // Ties in the candidate list can come back in either order from
          // concurrent sessions. They must not dictate advisory lock order.
          const pruner = observedPruner(
            (rows) =>
              rows
                .filter((row) => ids.includes(row.snapshot_id))
                .sort((a, b) => (a.snapshot_id < b.snapshot_id ? 1 : -1)),
            (snapshot) => order.push(snapshot),
          );
          try {
            assert.deepEqual((await pruner.prune()).map((row) => row.snapshot_id).sort(), ids);
            assert.deepEqual(order, ids);
          } finally {
            for (const snapshot of ids) await jobs.reclaimed(snapshot);
          }
        });

        await t.test('a stale candidate cannot recreate a completed claim', async () => {
          const snapshot = snapshots[11];
          await db.query('INSERT INTO cimigraph_retired_indexes VALUES (?,1)', [snapshot]);
          const stale = observedPruner(async (rows) => {
            const selected = rows.filter((row) => row.snapshot_id === snapshot);
            assert.equal(selected.length, 1);
            assert.deepEqual(await prune(), [snapshot]);
            await jobs.reclaimed(snapshot);
            return selected;
          });
          try {
            assert.deepEqual(await stale.prune(), []);
            assert.deepEqual(
              await db.query('SELECT 1 FROM cimigraph_snapshot_claims WHERE snapshot_id=?', [
                snapshot,
              ]),
              [],
            );
          } finally {
            await jobs.reclaimed(snapshot);
          }
        });
      }

      await t.test('a completed read releases its lease', async () => {
        const third = snapshots[2];
        const released = join(root, 'released');
        writeFileSync(released, '');
        await publish(third);
        const result = await nativeQuery(
          store,
          reads,
          kb,
          'read_file',
          { graphId: id, releaseFile: released },
          { worker },
        );
        assert.deepEqual(result.result, { held: true });
        assert.equal(result.revision, current.revision);
        assert.equal(await leases(third), 0);
      });

      await t.test(
        'a claimed snapshot refuses readers instead of racing its deletion',
        async () => {
          const snapshot = snapshots[3];
          await publish(snapshot);
          // A snapshot that is both current and reclaimable is not reachable
          // through the API; the protocol must still refuse the reader.
          await db.query('INSERT INTO cimigraph_retired_indexes VALUES (?,1)', [snapshot]);
          assert.deepEqual(await prune(), [snapshot]);
          await assert.rejects(
            nativeQuery(store, reads, kb, 'read_file', { graphId: id }, { worker }),
            { status: 409, message: 'Snapshot reclaimed' },
          );
          assert.equal(await leases(snapshot), 0);
          // An interrupted reclamation (claimed, then the indexer died) resumes.
          assert.deepEqual(await prune(), [snapshot]);
          await jobs.reclaimed(snapshot);
          assert.deepEqual(await prune(), []);
        },
      );

      await t.test(
        'a timed-out worker retains its lease until it closes',
        { timeout: 5000 },
        async (t) => {
          const snapshot = snapshots[12];
          await publish(snapshot);
          const sent = Promise.withResolvers();
          let signal;
          const child = Object.assign(new EventEmitter(), {
            send: () => sent.resolve(),
            kill: (value) => {
              signal = value;
            },
          });
          t.mock.timers.enable({ apis: ['setTimeout'] });
          const result = nativeQuery(
            store,
            reads,
            kb,
            'read_file',
            { graphId: id },
            {
              forkWorker: () => child,
            },
          );
          const rejected = assert.rejects(result, { status: 504, message: 'Analysis timeout' });
          rejected.catch(() => {});
          try {
            await Promise.race([sent.promise, result]);
            t.mock.timers.tick(30000);
            await rejected;
            assert.equal(signal, 'SIGKILL');
            assert.equal(await leases(snapshot), 1);
          } finally {
            child.emit('close');
            t.mock.timers.reset();
          }
          await until(async () => (await leases(snapshot)) === 0);
        },
      );

      await t.test('a reader that resolved a superseded revision never forks', async () => {
        const fourth = snapshots[4],
          fifth = snapshots[5];
        const superseded = await publish(fourth);
        // The reader resolved this row just before a publish switched the pointer.
        const stale = { get: async () => superseded };
        await publish(fifth);
        await assert.rejects(
          nativeQuery(stale, reads, kb, 'read_file', { graphId: id }, { worker }),
          { status: 409, message: 'Graph changed' },
        );
        assert.equal(await leases(fourth), 0);
      });

      await t.test(
        'failed readers release their lease; expired leases do not block reclamation',
        async () => {
          const sixth = snapshots[6];
          await publish(sixth);
          await assert.rejects(
            nativeQuery(store, reads, kb, 'read_file', { graphId: id }, { worker }),
            {
              status: 503,
            },
          );
          assert.equal(await leases(sixth), 0);
          await publish(snapshots[7]);
          await age(sixth);
          // A reader that crashed without releasing.
          await db.query('INSERT INTO cimigraph_snapshot_reads VALUES (?,?,?)', [
            sixth,
            'crashed',
            Date.now() + 60000,
          ]);
          assert.deepEqual(await prune(), []);
          // A lease abandoned for more than a day is swept with the same pass.
          await db.query('INSERT INTO cimigraph_snapshot_reads VALUES (?,?,?)', [
            snapshots[7],
            'abandoned',
            Date.now() - 90000000,
          ]);
          await db.query(
            'UPDATE cimigraph_snapshot_reads SET expires=? WHERE snapshot_id=? AND reader=?',
            [Date.now() - 60000, sixth, 'crashed'],
          );
          assert.deepEqual(await prune(), [sixth]);
          assert.deepEqual(
            await db.query(
              'SELECT reader FROM cimigraph_snapshot_reads WHERE snapshot_id=? AND reader=?',
              [snapshots[7], 'abandoned'],
            ),
            [],
          );
          await jobs.reclaimed(sixth);
          for (const table of ['snapshot_reads', 'snapshot_claims', 'retired_indexes'])
            assert.deepEqual(
              await db.query(
                'SELECT snapshot_id FROM cimigraph_' + table + ' WHERE snapshot_id=?',
                [sixth],
              ),
              [],
              table,
            );
        },
      );
    },
  );
