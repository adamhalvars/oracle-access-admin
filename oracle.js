// Everything that talks to Oracle: connection pools, reading the data dictionary and
// building the GRANT/REVOKE/CREATE/ALTER statements.
//
// DDL cannot use bind variables, so every name that ends up in a statement goes through
// quoteIdent() (double-quoted, and rejected if it contains a double quote or control
// characters), and every privilege keyword is checked against a whitelist.

const OBJECT_PRIVILEGES = [
  'SELECT', 'READ', 'INSERT', 'UPDATE', 'DELETE', 'EXECUTE', 'ALTER', 'INDEX', 'REFERENCES',
  'DEBUG', 'FLASHBACK', 'ON COMMIT REFRESH', 'QUERY REWRITE', 'UNDER', 'WRITE', 'INHERIT PRIVILEGES',
  'INHERIT REMOTE PRIVILEGES', 'KEEP SEQUENCE', 'MERGE VIEW', 'USE', 'TRANSLATE SQL', 'TRANSLATE',
];

// Object types offered in the object picker.
const PICKABLE_TYPES = ['TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE'];

// The privileges the app's own account needs to manage access (shown as a warning when missing).
const MANAGE_PRIVILEGES = ['CREATE USER', 'ALTER USER', 'DROP USER', 'CREATE ROLE', 'DROP ANY ROLE', 'GRANT ANY ROLE', 'GRANT ANY PRIVILEGE', 'GRANT ANY OBJECT PRIVILEGE'];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- Names and keywords ----------

const SIMPLE_NAME = /^[A-Za-z][A-Za-z0-9_$#]{0,127}$/;
const COMMON_NAME = /^[Cc]##[A-Za-z0-9_$#]{1,124}$/;

// A name for something new (user or role). Only plain names, stored in upper case like Oracle does.
function newName(value, what) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!SIMPLE_NAME.test(s) && !COMMON_NAME.test(s)) {
    throw new HttpError(400, `The ${what} name may only contain letters, digits, _ $ and #, and must start with a letter (or C## for a common ${what}).`);
  }
  return s.toUpperCase();
}

// Quotes an existing name exactly as it is stored in the data dictionary.
function quoteIdent(value, what = 'name') {
  if (typeof value !== 'string' || !value || value.length > 128 || /["\u0000-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, `Invalid ${what}.`);
  }
  return `"${value}"`;
}

// PUBLIC is a keyword, not a user, so it must not be quoted.
const granteeSql = (name) => (name === 'PUBLIC' ? 'PUBLIC' : quoteIdent(name, 'user or role'));

function passwordSql(value) {
  if (typeof value !== 'string' || !value) throw new HttpError(400, 'The field "password" is missing.');
  if (value.length > 1024 || /["\u0000-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, 'The password may not contain double quotes or control characters.');
  }
  return `"${value}"`;
}

function objectPrivileges(list) {
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Choose at least one privilege.');
  const out = [...new Set(list.map((p) => String(p).trim().toUpperCase()))];
  for (const p of out) if (!OBJECT_PRIVILEGES.includes(p)) throw new HttpError(400, `Unknown object privilege "${p}".`);
  return out;
}

function systemPrivilege(value, known) {
  const p = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toUpperCase() : '';
  if (!p) throw new HttpError(400, 'Choose a system privilege.');
  if (!known.has(p)) throw new HttpError(400, `Unknown system privilege "${p}".`);
  return p;
}

// ---------- Rows from the dictionary ----------

const yes = (v) => v === 'YES' || v === 'Y';

function normUser(r) {
  return {
    name: r.USERNAME,
    status: r.ACCOUNT_STATUS,
    created: r.CREATED || null,
    lockDate: r.LOCK_DATE || null,
    expiryDate: r.EXPIRY_DATE || null,
    lastLogin: r.LAST_LOGIN || null,
    profile: r.PROFILE,
    defaultTablespace: r.DEFAULT_TABLESPACE,
    authType: r.AUTHENTICATION_TYPE,
    oracleMaintained: yes(r.ORACLE_MAINTAINED),
    common: yes(r.COMMON),
  };
}

function normRole(r) {
  return { name: r.ROLE, authType: r.AUTHENTICATION_TYPE || 'NONE', oracleMaintained: yes(r.ORACLE_MAINTAINED), common: yes(r.COMMON) };
}

const SQL = {
  users: `SELECT username, account_status, created, lock_date, expiry_date, last_login, profile,
            default_tablespace, authentication_type, oracle_maintained, common
          FROM dba_users`,
  roles: `SELECT role, authentication_type, oracle_maintained, common FROM dba_roles`,
  rolePrivs: `SELECT grantee, granted_role, admin_option, default_role FROM dba_role_privs`,
  sysPrivs: `SELECT grantee, privilege, admin_option FROM dba_sys_privs`,
  // Grants on the customers' own schemas, plus everything granted to their own users and roles.
  // Leaves out the tens of thousands of grants between Oracle's own schemas and roles.
  tabPrivs: `SELECT grantee, owner, table_name, privilege, grantable, type FROM dba_tab_privs
             WHERE owner IN (SELECT username FROM dba_users WHERE oracle_maintained = 'N')
                OR grantee IN (SELECT username FROM dba_users WHERE oracle_maintained = 'N'
                               UNION ALL SELECT role FROM dba_roles WHERE oracle_maintained = 'N')`,
  schemaPrivs: `SELECT grantee, schema, privilege, admin_option FROM dba_schema_privs`,
  objectCounts: `SELECT owner, COUNT(*) AS n FROM dba_objects
                 WHERE owner IN (SELECT username FROM dba_users WHERE oracle_maintained = 'N')
                   AND object_name NOT LIKE 'BIN$%'
                   AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'PROCEDURE',
                                       'FUNCTION', 'PACKAGE', 'TYPE', 'SYNONYM')
                 GROUP BY owner`,
  systemPrivilegeMap: `SELECT name FROM system_privilege_map ORDER BY name`,
  profiles: `SELECT DISTINCT profile FROM dba_profiles ORDER BY profile`,
  tablespaces: `SELECT tablespace_name FROM dba_tablespaces WHERE contents = 'PERMANENT' ORDER BY tablespace_name`,
  objects: `SELECT object_name, object_type FROM dba_objects
            WHERE owner = :owner AND object_name NOT LIKE 'BIN$%'
              AND object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SEQUENCE', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE')
            ORDER BY object_type, object_name
            FETCH FIRST 5000 ROWS ONLY`,
  // Tables and views for "all tables and views in the schema" (no nested tables, recycle bin or index-organized overflow).
  tablesAndViews: `SELECT table_name AS object_name, 'TABLE' AS object_type FROM dba_tables
                   WHERE owner = :owner AND nested = 'NO' AND secondary = 'N' AND (iot_type IS NULL OR iot_type = 'IOT')
                     AND table_name NOT LIKE 'BIN$%'
                   UNION ALL
                   SELECT view_name, 'VIEW' FROM dba_views WHERE owner = :owner
                   ORDER BY 1`,
  findObject: `SELECT object_name, object_type FROM dba_objects
               WHERE owner = :owner AND object_name IN (:name1, :name2)
                 AND object_type NOT IN ('PACKAGE BODY', 'TYPE BODY', 'INDEX', 'LOB', 'TABLE PARTITION', 'INDEX PARTITION', 'LOB PARTITION')
               ORDER BY CASE WHEN object_name = :name1 THEN 0 ELSE 1 END`,
  whoami: `SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') AS session_user,
                  SYS_CONTEXT('USERENV', 'CON_NAME') AS con_name,
                  SYS_CONTEXT('USERENV', 'DB_NAME') AS db_name,
                  SYS_CONTEXT('USERENV', 'SERVER_HOST') AS server_host
           FROM dual`,
  sessionPrivs: `SELECT privilege FROM session_privs`,
  sessionRoles: `SELECT role FROM session_roles`,
};

// ---------- Connections ----------

function createOracle({ driver } = {}) {
  const oracledb = driver || require('oracledb');
  const OBJECT = oracledb.OUT_FORMAT_OBJECT;
  const pools = new Map(); // connection id -> Promise<pool>
  const privCache = new Map(); // connection id -> Set of system privilege names

  function connectOptions(conn) {
    return {
      user: conn.user,
      password: conn.password,
      connectString: conn.connectString,
      transportConnectTimeout: 10,
    };
  }

  async function getPool(conn) {
    let p = pools.get(conn.id);
    if (!p) {
      p = oracledb.createPool({
        ...connectOptions(conn),
        poolMin: 0, poolMax: 4, poolIncrement: 1, poolTimeout: 120, queueTimeout: 20000,
      });
      pools.set(conn.id, p);
      p.catch(() => pools.delete(conn.id));
    }
    return p;
  }

  // Runs fn with a connection from the connection's pool and always gives it back.
  async function withConnection(conn, fn) {
    let db;
    try {
      const pool = await getPool(conn);
      db = await pool.getConnection();
    } catch (err) {
      dropPool(conn.id);
      throw new HttpError(502, `Could not connect to "${conn.name}": ${err.message}`);
    }
    try {
      return await fn(db);
    } finally {
      db.close().catch(() => {});
    }
  }

  function dropPool(id) {
    privCache.delete(id);
    const p = pools.get(id);
    if (p) { pools.delete(id); p.then((pool) => pool.close(0)).catch(() => {}); }
  }

  async function closeAll() {
    await Promise.all([...pools.keys()].map((id) => dropPool(id)));
  }

  const rows = async (db, sql, binds = {}) => (await db.execute(sql, binds, { outFormat: OBJECT })).rows;

  // Tries a query that only exists in some versions (e.g. DBA_SCHEMA_PRIVS in 23ai).
  async function optionalRows(db, sql) {
    try { return { rows: await rows(db, sql), ok: true }; }
    catch (err) {
      if (err.errorNum === 942 || err.errorNum === 904) return { rows: [], ok: false };
      throw err;
    }
  }

  const majorVersion = (db) => Math.floor((db.oracleServerVersion || 0) / 100000000) || null;

  async function whoAmI(db) {
    const [r] = await rows(db, SQL.whoami);
    return {
      user: r.SESSION_USER,
      container: r.CON_NAME,
      database: r.DB_NAME,
      serverHost: r.SERVER_HOST,
      version: db.oracleServerVersionString || '',
      major: majorVersion(db),
    };
  }

  // Which of the privileges the app needs does the account have (directly or through roles)?
  async function capabilities(db) {
    const privs = new Set((await rows(db, SQL.sessionPrivs)).map((r) => r.PRIVILEGE));
    const roles = new Set((await rows(db, SQL.sessionRoles)).map((r) => r.ROLE));
    let canRead = true;
    try { await rows(db, 'SELECT 1 FROM dba_role_privs WHERE ROWNUM = 1'); } catch { canRead = false; }
    const missing = MANAGE_PRIVILEGES.filter((p) => !privs.has(p));
    return { canRead, missing, readOnly: missing.length === MANAGE_PRIVILEGES.length, roles: [...roles].sort() };
  }

  async function testConnection(conn) {
    let db;
    try {
      db = await oracledb.getConnection(connectOptions(conn));
      const who = await whoAmI(db);
      const caps = await capabilities(db);
      return { ...who, ...caps };
    } catch (err) {
      throw new HttpError(400, `Connection failed: ${err.message}`);
    } finally {
      if (db) db.close().catch(() => {});
    }
  }

  // Reads everything the users, roles and matrix views need, in one go.
  async function snapshot(db) {
    const users = (await rows(db, SQL.users)).map(normUser);
    const roles = (await rows(db, SQL.roles)).map(normRole);
    const rolePrivs = (await rows(db, SQL.rolePrivs)).map((r) => ({
      grantee: r.GRANTEE, role: r.GRANTED_ROLE, admin: yes(r.ADMIN_OPTION), default: yes(r.DEFAULT_ROLE),
    }));
    const sysPrivs = (await rows(db, SQL.sysPrivs)).map((r) => ({ grantee: r.GRANTEE, privilege: r.PRIVILEGE, admin: yes(r.ADMIN_OPTION) }));
    const tabPrivs = (await rows(db, SQL.tabPrivs)).map((r) => ({
      grantee: r.GRANTEE, owner: r.OWNER, object: r.TABLE_NAME, privilege: r.PRIVILEGE, grantable: yes(r.GRANTABLE), objType: r.TYPE || null,
    }));
    const sp = await optionalRows(db, SQL.schemaPrivs);
    const schemaPrivs = sp.rows.map((r) => ({ grantee: r.GRANTEE, schema: r.SCHEMA, privilege: r.PRIVILEGE, admin: yes(r.ADMIN_OPTION) }));
    const objectCounts = Object.fromEntries((await rows(db, SQL.objectCounts)).map((r) => [r.OWNER, Number(r.N)]));
    return { users, roles, rolePrivs, sysPrivs, tabPrivs, schemaPrivs, objectCounts, features: { schemaPrivileges: sp.ok, major: majorVersion(db) } };
  }

  async function knownSystemPrivileges(connId, db) {
    let s = privCache.get(connId);
    if (!s) {
      s = new Set((await rows(db, SQL.systemPrivilegeMap)).map((r) => r.NAME));
      privCache.set(connId, s);
    }
    return s;
  }

  async function catalog(connId, db) {
    const snap = {
      roles: (await rows(db, SQL.roles)).map(normRole),
      users: (await rows(db, `SELECT username, oracle_maintained FROM dba_users`)).map((r) => ({ name: r.USERNAME, oracleMaintained: yes(r.ORACLE_MAINTAINED) })),
      objectCounts: (await rows(db, SQL.objectCounts)).map((r) => r.OWNER),
    };
    const sp = await optionalRows(db, 'SELECT 1 FROM dba_schema_privs WHERE ROWNUM = 1');
    let profiles = [], tablespaces = [];
    try { profiles = (await rows(db, SQL.profiles)).map((r) => r.PROFILE); } catch { /* not allowed */ }
    try { tablespaces = (await rows(db, SQL.tablespaces)).map((r) => r.TABLESPACE_NAME); } catch { /* not allowed */ }
    const customUsers = snap.users.filter((u) => !u.oracleMaintained).map((u) => u.name).sort();
    return {
      roles: snap.roles.map((r) => ({ name: r.name, oracleMaintained: r.oracleMaintained })).sort((a, b) => a.name.localeCompare(b.name)),
      systemPrivileges: [...await knownSystemPrivileges(connId, db)].sort(),
      objectPrivileges: OBJECT_PRIVILEGES,
      // Schemas that own something come first in pickers; every customer user is a possible schema.
      schemas: [...new Set([...snap.objectCounts.sort(), ...customUsers])],
      users: customUsers,
      profiles,
      tablespaces,
      features: { schemaPrivileges: sp.ok, major: majorVersion(db) },
    };
  }

  async function listObjects(db, owner) {
    return (await rows(db, SQL.objects, { owner })).map((r) => ({ name: r.OBJECT_NAME, type: r.OBJECT_TYPE }));
  }

  // Finds an object by its exact name, or by the upper-case form of what was typed.
  async function resolveObject(db, owner, name) {
    const typed = String(name || '').trim();
    if (!typed) throw new HttpError(400, 'Enter an object name.');
    const found = await rows(db, SQL.findObject, { owner, name1: typed, name2: typed.toUpperCase() });
    if (!found.length) throw new HttpError(404, `There is no table, view or other object ${owner}.${typed}.`);
    return { name: found[0].OBJECT_NAME, type: found[0].OBJECT_TYPE };
  }

  // ---------- Statements ----------
  // Every statement is { sql, log }: log is what the audit log shows (passwords removed).

  const stmt = (sql, log = sql) => ({ sql, log });

  // Turns grant specs from the browser into statements.
  async function grantStatements(connId, db, grantee, specs) {
    if (!Array.isArray(specs) || !specs.length) throw new HttpError(400, 'Add at least one privilege or role.');
    const known = await knownSystemPrivileges(connId, db);
    const to = granteeSql(grantee);
    const out = [];
    for (const g of specs) {
      const kind = g && g.kind;
      if (kind === 'role') {
        out.push(stmt(`GRANT ${quoteIdent(g.role, 'role')} TO ${to}${g.admin ? ' WITH ADMIN OPTION' : ''}`));
      } else if (kind === 'system') {
        const p = systemPrivilege(g.privilege, known);
        out.push(stmt(`GRANT ${p} TO ${to}${g.admin ? ' WITH ADMIN OPTION' : ''}`));
      } else if (kind === 'schema') {
        const p = systemPrivilege(g.privilege, known);
        out.push(stmt(`GRANT ${p} ON SCHEMA ${quoteIdent(g.schema, 'schema')} TO ${to}${g.admin ? ' WITH ADMIN OPTION' : ''}`));
      } else if (kind === 'object') {
        const privs = objectPrivileges(g.privileges);
        const owner = String(g.schema || '');
        quoteIdent(owner, 'schema');
        const objects = g.object === '*'
          ? await rows(db, SQL.tablesAndViews, { owner }).then((r) => r.map((x) => ({ name: x.OBJECT_NAME, type: x.OBJECT_TYPE })))
          : [await resolveObject(db, owner, g.object)];
        if (g.object === '*' && !objects.length) throw new HttpError(400, `The schema ${owner} has no tables or views.`);
        for (const o of objects) {
          out.push(stmt(`GRANT ${privs.join(', ')} ON ${quoteIdent(owner)}.${quoteIdent(o.name)} TO ${to}${g.grantable ? ' WITH GRANT OPTION' : ''}`));
        }
      } else {
        throw new HttpError(400, `Unknown kind of grant "${kind}".`);
      }
    }
    return out;
  }

  async function revokeStatements(connId, db, grantee, specs) {
    if (!Array.isArray(specs) || !specs.length) throw new HttpError(400, 'Nothing to remove.');
    const known = await knownSystemPrivileges(connId, db);
    const from = granteeSql(grantee);
    const out = [];
    for (const g of specs) {
      const kind = g && g.kind;
      if (kind === 'role') {
        out.push(stmt(`REVOKE ${quoteIdent(g.role, 'role')} FROM ${from}`));
      } else if (kind === 'system') {
        out.push(stmt(`REVOKE ${systemPrivilege(g.privilege, known)} FROM ${from}`));
      } else if (kind === 'schema') {
        out.push(stmt(`REVOKE ${systemPrivilege(g.privilege, known)} ON SCHEMA ${quoteIdent(g.schema, 'schema')} FROM ${from}`));
      } else if (kind === 'object') {
        const owner = String(g.schema || '');
        quoteIdent(owner, 'schema');
        if (g.object === '*') {
          // Everything granted directly to the grantee in that schema (optionally only some privileges).
          const only = Array.isArray(g.privileges) && g.privileges.length ? objectPrivileges(g.privileges) : null;
          const have = await rows(db, `SELECT table_name, privilege FROM dba_tab_privs WHERE grantee = :grantee AND owner = :owner`, { grantee, owner });
          const byObj = new Map();
          for (const r of have) {
            if (only && !only.includes(r.PRIVILEGE)) continue;
            if (!OBJECT_PRIVILEGES.includes(r.PRIVILEGE)) continue;
            if (!byObj.has(r.TABLE_NAME)) byObj.set(r.TABLE_NAME, []);
            byObj.get(r.TABLE_NAME).push(r.PRIVILEGE);
          }
          if (!byObj.size) throw new HttpError(400, `${grantee} has no privileges granted directly in ${owner}.`);
          for (const [obj, privs] of byObj) out.push(stmt(`REVOKE ${privs.join(', ')} ON ${quoteIdent(owner)}.${quoteIdent(obj)} FROM ${from}`));
        } else {
          const privs = objectPrivileges(g.privileges);
          out.push(stmt(`REVOKE ${privs.join(', ')} ON ${quoteIdent(owner)}.${quoteIdent(String(g.object || ''), 'object')} FROM ${from}`));
        }
      } else {
        throw new HttpError(400, `Unknown kind of grant "${kind}".`);
      }
    }
    return out;
  }

  function createUserStatements(body) {
    const name = newName(body.name, 'user');
    const pw = passwordSql(body.password);
    let tail = '';
    if (body.defaultTablespace) tail += ` DEFAULT TABLESPACE ${quoteIdent(body.defaultTablespace, 'tablespace')}`;
    if (body.defaultTablespace && body.quota) tail += ` QUOTA UNLIMITED ON ${quoteIdent(body.defaultTablespace, 'tablespace')}`;
    if (body.profile) tail += ` PROFILE ${quoteIdent(body.profile, 'profile')}`;
    if (body.expire) tail += ' PASSWORD EXPIRE';
    const out = [stmt(`CREATE USER ${quoteIdent(name)} IDENTIFIED BY ${pw}${tail}`, `CREATE USER ${quoteIdent(name)} IDENTIFIED BY ********${tail}`)];
    if (body.createSession) out.push(stmt(`GRANT CREATE SESSION TO ${quoteIdent(name)}`));
    return { name, statements: out };
  }

  function passwordStatement(user, password, expire) {
    const tail = expire ? ' PASSWORD EXPIRE' : '';
    return stmt(`ALTER USER ${quoteIdent(user)} IDENTIFIED BY ${passwordSql(password)}${tail}`, `ALTER USER ${quoteIdent(user)} IDENTIFIED BY ********${tail}`);
  }

  function accountStatement(user, action) {
    const clause = { lock: 'ACCOUNT LOCK', unlock: 'ACCOUNT UNLOCK', expire: 'PASSWORD EXPIRE' }[action];
    if (!clause) throw new HttpError(400, 'Unknown account action.');
    return stmt(`ALTER USER ${quoteIdent(user)} ${clause}`);
  }

  const dropUserStatement = (user, cascade) => stmt(`DROP USER ${quoteIdent(user)}${cascade ? ' CASCADE' : ''}`);
  const createRoleStatement = (name) => stmt(`CREATE ROLE ${quoteIdent(name)}`);
  const dropRoleStatement = (name) => stmt(`DROP ROLE ${quoteIdent(name)}`);

  // Runs statements one by one. DDL commits by itself in Oracle, so a failure halfway
  // leaves the earlier statements in place: the error says how far it got.
  async function runStatements(db, statements, { continueOnError = false } = {}) {
    const done = [], failed = [];
    for (const s of statements) {
      try {
        await db.execute(s.sql);
        done.push(s.log);
      } catch (err) {
        if (!continueOnError) {
          err.done = done;
          err.statement = s.log;
          throw err;
        }
        failed.push({ sql: s.log, error: err.message });
      }
    }
    return { done, failed };
  }

  return {
    withConnection, dropPool, closeAll, testConnection, whoAmI, capabilities, snapshot, catalog, listObjects,
    grantStatements, revokeStatements, createUserStatements, passwordStatement, accountStatement,
    dropUserStatement, createRoleStatement, dropRoleStatement, runStatements, newName,
  };
}

module.exports = { createOracle, HttpError, quoteIdent, newName, OBJECT_PRIVILEGES, PICKABLE_TYPES, SQL };
