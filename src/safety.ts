/**
 * Safety rules shared by every driver.
 *
 * Reads (`query`, `list_tables`, `describe_table`):
 *   1. Every statement runs inside a READ ONLY transaction that is always rolled back,
 *      as a single statement (no batches). This is the guarantee; the database enforces it.
 *   2. A lexical check: the first keyword must be a read keyword, and locking reads
 *      (FOR UPDATE / FOR SHARE) are refused so a query can't block writes on a primary.
 *   3. Entries with requireReplica must report themselves as a replica / read-only server.
 *      This is verified on the same connection, right before every statement,
 *      so a failover that promotes the replica to primary is caught immediately.
 *
 * Writes (`execute`):
 *   The statement is classified into the operations it needs, and each one must be listed in the
 *   entry's `operations`. Anything that can't be classified is refused. This is decided from the SQL
 *   text alone, so it can't see what triggers or stored functions do: the database user's grants
 *   are the real boundary.
 */

export type Engine = 'mysql' | 'postgres';

export const OPERATIONS = ['read', 'insert', 'update', 'delete', 'ddl'] as const;
export type Operation = (typeof OPERATIONS)[number];

export class NotReplicaError extends Error {
  constructor(database: string, detail: string) {
    super(
      `Refusing to query '${database}': it is configured with requireReplica, ` +
        `but the server reports it is writable (${detail}). Point this entry at a replica endpoint.`,
    );
    this.name = 'NotReplicaError';
  }
}

export class ForbiddenStatementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenStatementError';
  }
}

/** True only when the host literally refers to this machine. Hostnames are NOT resolved. */
export function isLocalHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Lowercased tokens of the statement, with comments dropped and every string literal and quoted
 * identifier replaced by a placeholder, so their contents are never mistaken for SQL keywords.
 */
function tokenize(sql: string, engine: Engine): string[] {
  const mysql = engine === 'mysql';
  let code = '';
  let i = 0;
  // Postgres: 'b' in E'a'\n'b' continues the first literal and keeps its backslash escapes.
  let afterEscapeString = false;

  while (i < sql.length) {
    const c = sql[i];
    const rest = sql.slice(i, i + 3);

    // MySQL only treats -- as a comment when whitespace follows (5--1 is arithmetic).
    if (rest.startsWith('--') ? !mysql || /^--(\s|$)/.test(rest) : mysql && c === '#') {
      while (i < sql.length && sql[i] !== '\n' && (mysql || sql[i] !== '\r')) i++;
      code += ' ';
      continue;
    }

    if (rest.startsWith('/*')) {
      if (mysql && /^\/\*(!|M!)/i.test(sql.slice(i, i + 4))) {
        throw new ForbiddenStatementError('MySQL executable comments (/*! ... */) are not allowed.');
      }
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else if (!mysql && sql.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else i++;
      }
      if (depth > 0) throw new ForbiddenStatementError('Unterminated comment.');
      code += ' ';
      continue;
    }

    if (c === "'" || c === '"' || (mysql && c === '`')) {
      const escapeString: boolean =
        !mysql && c === "'" && (afterEscapeString || /(^|[^\p{L}\p{N}_$])e$/iu.test(code.slice(-2)));
      const backslashEscapes = mysql ? c !== '`' : escapeString;
      i++;
      for (;;) {
        if (i >= sql.length) throw new ForbiddenStatementError('Unterminated quoted string.');
        if (backslashEscapes && sql[i] === '\\') i += 2;
        else if (sql[i] !== c) i++;
        else if (sql[i + 1] === c) i += 2;
        else break;
      }
      i++;
      code += " '' ";
      afterEscapeString = escapeString;
      continue;
    }

    if (!mysql && c === '$' && !/[\p{L}\p{N}_$]/u.test(code.slice(-1))) {
      const tag = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) throw new ForbiddenStatementError('Unterminated dollar-quoted string.');
        i = end + tag.length;
        code += " '' ";
        continue;
      }
    }

    if (!/\s/.test(c)) afterEscapeString = false;
    code += c;
    i++;
  }

  const tokens: string[] = code.toLowerCase().match(/''|[\p{L}_][\p{L}\p{N}_$]*|\S/gu) ?? [];
  while (tokens.at(-1) === ';') tokens.pop();
  if (tokens.includes(';')) throw new ForbiddenStatementError('Only a single statement is allowed.');
  while (tokens[0] === '(') tokens.shift();
  if (tokens.length === 0) throw new ForbiddenStatementError('Empty statement.');
  return tokens;
}

const READ_KEYWORDS = new Set(['select', 'with', 'show', 'explain', 'describe', 'desc', 'values', 'table']);

export function assertReadOnlyStatement(sql: string, engine: Engine): void {
  const tokens = tokenize(sql, engine);
  if (!READ_KEYWORDS.has(tokens[0])) {
    throw new ForbiddenStatementError(
      `Only read statements are allowed here (${[...READ_KEYWORDS].join(', ').toUpperCase()}); got '${tokens[0].toUpperCase()}'. ` +
        'Writes go through the execute tool, on databases whose operations allow them.',
    );
  }
  const code = tokens.join(' ');
  if (/\binto (outfile|dumpfile)\b/.test(code)) {
    throw new ForbiddenStatementError('SELECT ... INTO OUTFILE/DUMPFILE is not allowed.');
  }
  // Locking reads are allowed in MySQL read-only transactions and would block writers on a primary.
  if (/\bfor (no key )?update\b|\bfor (key )?share\b|\block in share mode\b/.test(code)) {
    throw new ForbiddenStatementError('Locking reads (FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE) are not allowed.');
  }
}

/** Only objects that hold or shape data; not users, roles, databases, functions or triggers. */
const DDL_STATEMENT =
  /^(truncate\b|rename table\b|comment on\b|(create|alter|drop) (or replace )?((global|local|temporary|temp|unlogged|unique|fulltext|spatial|materialized) )*(table|index|view|sequence|type)\b)/;

/** The operations a write statement needs. Throws if it isn't a write we know how to classify. */
export function requiredOperations(sql: string, engine: Engine): Set<Operation> {
  const tokens = tokenize(sql, engine);
  const first = tokens[0];
  const ddl = DDL_STATEMENT.test(tokens.slice(0, 8).join(' '));

  const starters = ['insert', 'update', 'delete', 'with', engine === 'mysql' ? 'replace' : 'merge'];
  if (!ddl && !starters.includes(first)) {
    throw new ForbiddenStatementError(
      READ_KEYWORDS.has(first)
        ? 'This is a read statement; run it with the query tool.'
        : `Unsupported statement '${tokens.slice(0, 2).join(' ').toUpperCase()}'. Allowed forms: INSERT, UPDATE, DELETE, ` +
            'REPLACE/MERGE, TRUNCATE, and CREATE/ALTER/DROP of tables, indexes, views, sequences and types.',
    );
  }

  const needs = new Set<Operation>(ddl ? ['ddl'] : []);
  // MySQL's REPLACE deletes conflicting rows before inserting.
  if (first === 'replace') needs.add('insert').add('delete');

  // Look at every token, not just the first: ON DUPLICATE KEY UPDATE, ON CONFLICT DO UPDATE and
  // Postgres data-modifying CTEs all write in ways the first keyword doesn't show.
  tokens.forEach((t, i) => {
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    if (prev === '.') return; // a column, e.g. t.update
    // In DDL these words are usually ON DELETE / ON UPDATE clauses. They only write inside a CTE:
    // Postgres runs CREATE TABLE x AS WITH d AS (DELETE FROM t RETURNING *) SELECT ...
    if (ddl && prev !== '(') return;
    if (t === 'update' || t === 'delete') needs.add(t);
    else if (t === 'insert' && next !== '(') needs.add('insert'); // INSERT(...) is a MySQL string function
    else if (t === 'merge' && next === 'into') needs.add('insert').add('update').add('delete');
    // Postgres: WITH ... SELECT ... INTO new_table creates a table.
    else if (t === 'into' && engine === 'postgres' && prev !== 'insert' && prev !== 'merge') needs.add('ddl');
  });
  if (needs.size === 0) throw new ForbiddenStatementError('This is a read statement; run it with the query tool.');
  return needs;
}

export function assertOperationsAllowed(
  sql: string,
  db: { name: string; engine: Engine; operations: readonly Operation[] },
): void {
  const missing = [...requiredOperations(sql, db.engine)].filter((op) => !db.operations.includes(op));
  if (missing.length) {
    throw new ForbiddenStatementError(
      `'${db.name}' does not allow ${missing.join(', ')}. Allowed operations: ${db.operations.join(', ')}. ` +
        "This is the user's decision, set in databases.json; don't work around it.",
    );
  }
}
