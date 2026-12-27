import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertOperationsAllowed,
  assertReadOnlyStatement,
  type Engine,
  isLocalHost,
  type Operation,
  requiredOperations,
} from './safety.js';

const ENGINES: Engine[] = ['mysql', 'postgres'];

test('isLocalHost accepts only loopback literals', () => {
  for (const h of ['localhost', 'LOCALHOST', 'db.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
    assert.equal(isLocalHost(h), true, h);
  }
  for (const h of ['10.0.0.5', '192.168.1.10', 'prod.example.com', 'localhost.example.com', 'my-localhost', '0.0.0.0', '128.0.0.1']) {
    assert.equal(isLocalHost(h), false, h);
  }
});

test('read statements are allowed', () => {
  for (const engine of ENGINES) {
    for (const sql of [
      'SELECT 1',
      'SELECT 1;',
      '  select * from t',
      '(SELECT 1) UNION (SELECT 2)',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      '-- comment\nSELECT 1',
      '/* c */ SELECT 1',
      'EXPLAIN SELECT 1',
      "SELECT * FROM logs WHERE msg = 'waiting for update; retry'",
    ]) {
      assert.doesNotThrow(() => assertReadOnlyStatement(sql, engine), `${engine}: ${sql}`);
    }
  }
  assert.doesNotThrow(() => assertReadOnlyStatement('# mysql comment\nSHOW TABLES', 'mysql'));
});

test('write, locking and session statements are not reads', () => {
  for (const engine of ENGINES) {
    for (const sql of [
      'DELETE FROM users',
      'update users set x = 1',
      'DROP TABLE users',
      'INSERT INTO t VALUES (1)',
      'SET SESSION transaction_read_only = OFF',
      'COMMIT',
      'SELECT 1; DROP TABLE t',
      '/* SELECT */ DELETE FROM t',
      '-- SELECT\nTRUNCATE t',
      "SELECT * FROM t INTO OUTFILE '/tmp/x'",
      'SELECT * FROM orders WHERE id = 1 FOR UPDATE',
      'SELECT * FROM orders FOR /* x */ UPDATE',
      'select * from orders for no key update',
      'SELECT * FROM orders FOR SHARE',
      'SELECT * FROM orders FOR KEY SHARE',
      'SELECT * FROM orders LOCK IN SHARE MODE',
      '',
      '   ',
    ]) {
      assert.throws(() => assertReadOnlyStatement(sql, engine), undefined, `${engine}: ${sql}`);
    }
  }
  assert.throws(() => assertReadOnlyStatement('/*!50000 DROP TABLE t */ SELECT 1', 'mysql'));
  assert.throws(() => assertReadOnlyStatement('SELECT 1 /*!50000 FOR UPDATE */', 'mysql'));
});

test('write statements are classified by everything they do', () => {
  const cases: [Engine | 'both', string, Operation[]][] = [
    ['both', 'INSERT INTO t (a) VALUES (1)', ['insert']],
    ['both', 'UPDATE t SET a = 1 WHERE id = 2;', ['update']],
    ['both', 'DELETE FROM t WHERE id = 1', ['delete']],
    ['both', "UPDATE t SET note = 'please delete; insert into x' WHERE id = 1", ['update']],
    ['both', 'UPDATE t SET a = 1 -- delete', ['update']],
    ['both', "UPDATE t SET a = REPLACE(a, 'x', 'y')", ['update']],
    ['both', 'UPDATE t SET a = 1 WHERE t.delete = 0', ['update']],
    ['both', 'WITH x AS (SELECT 1 AS id) DELETE FROM t WHERE id IN (SELECT id FROM x)', ['delete']],
    ['both', 'TRUNCATE TABLE t', ['ddl']],
    ['both', 'CREATE TABLE t (id int REFERENCES p (id) ON DELETE CASCADE)', ['ddl']],
    ['both', 'CREATE UNIQUE INDEX i ON t (a)', ['ddl']],
    ['both', 'CREATE OR REPLACE VIEW v AS SELECT 1', ['ddl']],
    ['both', 'ALTER TABLE t DROP COLUMN a', ['ddl']],
    ['mysql', 'REPLACE INTO t VALUES (1)', ['delete', 'insert']],
    ['mysql', 'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2', ['insert', 'update']],
    ['mysql', "UPDATE t SET a = INSERT(a, 1, 2, 'x')", ['update']],
    ['mysql', "UPDATE t SET a = 'it\\'s delete' WHERE id = 1", ['update']],
    ['mysql', 'UPDATE t SET `delete` = 1', ['update']],
    ['mysql', 'UPDATE t SET a = 5--1', ['update']],
    ['postgres', 'INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2', ['insert', 'update']],
    ['postgres', 'WITH d AS (DELETE FROM t RETURNING *) INSERT INTO archive SELECT * FROM d', ['delete', 'insert']],
    ['postgres', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', ['delete']],
    ['postgres', 'WITH d AS (UPDATE t SET a = 1 RETURNING *) SELECT * INTO copy FROM d', ['ddl', 'update']],
    ['postgres', 'CREATE TABLE x AS WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', ['ddl', 'delete']],
    ['postgres', 'CREATE TABLE x AS WITH d AS MATERIALIZED (UPDATE t SET a = 1 RETURNING *) SELECT * FROM d', ['ddl', 'update']],
    ['postgres', 'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', ['delete', 'insert', 'update']],
    ['postgres', 'UPDATE t SET a = $$it is; delete$$ WHERE id = $1', ['update']],
    ['postgres', 'UPDATE t SET a = 1 /* outer /* inner */ delete */', ['update']],
    // Hiding a CTE delete behind string-quoting tricks must not work.
    ['postgres', "WITH a AS (SELECT '\\'), d AS (DELETE FROM t RETURNING 1) UPDATE t SET a = ''", ['delete', 'update']],
    ['postgres', "WITH a AS (SELECT E'\\''), d AS (DELETE FROM t RETURNING 1) UPDATE t SET a = ''", ['delete', 'update']],
    ['postgres', "WITH a AS (SELECT E'x'\n'\\''), d AS (DELETE FROM t RETURNING 1) UPDATE t SET a = ''", ['delete', 'update']],
  ];
  for (const [engine, sql, expected] of cases) {
    for (const e of engine === 'both' ? ENGINES : [engine]) {
      assert.deepEqual([...requiredOperations(sql, e)].sort(), expected, `${e}: ${sql}`);
    }
  }
});

test('statements that cannot be classified are refused', () => {
  for (const engine of ENGINES) {
    for (const sql of [
      'SELECT 1',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      'UPDATE t SET a = 1; DELETE FROM t',
      "GRANT ALL ON t TO 'x'",
      'SET GLOBAL read_only = 0',
      'CALL do_things()',
      'DROP DATABASE app',
      'DROP USER bob',
      'CREATE FUNCTION f() RETURNS int',
      'CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET @x = 1',
      'COMMIT',
      "UPDATE t SET a = 'unterminated",
      '',
    ]) {
      assert.throws(() => requiredOperations(sql, engine), undefined, `${engine}: ${sql}`);
    }
  }
  assert.throws(() => requiredOperations('UPDATE t SET a = 1 /*! , b = 2 */', 'mysql'));
});

test('every needed operation must be allowed', () => {
  const db = { name: 'staging', engine: 'mysql' as const, operations: ['read', 'insert'] as const };
  assert.doesNotThrow(() => assertOperationsAllowed('INSERT INTO t VALUES (1)', db));
  assert.throws(() => assertOperationsAllowed('INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1', db), /does not allow update/);
  assert.throws(() => assertOperationsAllowed('DROP TABLE t', db), /does not allow ddl/);
});
