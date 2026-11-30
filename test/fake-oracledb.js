// A tiny in-memory stand-in for the oracledb driver, used by the tests and for trying the UI
// without a database. It answers the data dictionary queries the app makes and understands
// the CREATE/DROP/ALTER/GRANT/REVOKE statements the app generates.
//
//   node -r ./test/fake-register.js server.js       (FAKE_ORACLE_VERSION=19 to simulate 19c)

const fs = require('fs');

const ORA = (num, msg) => Object.assign(new Error(`ORA-${String(num).padStart(5, '0')}: ${msg}`), { errorNum: num, code: `ORA-${String(num).padStart(5, '0')}` });

function seed() {
  const now = new Date('2026-11-01T08:00:00Z');
  const u = (name, extra = {}) => ({ name, status: 'OPEN', created: now, profile: 'DEFAULT', ts: 'USERS', maintained: false, common: false, lastLogin: null, password: 'x', ...extra });
  const users = [
    u('SYS', { maintained: true, ts: 'SYSTEM' }), u('SYSTEM', { maintained: true, ts: 'SYSTEM' }),
    u('DBSNMP', { maintained: true, status: 'EXPIRED & LOCKED' }),
    u('HR'), u('SALES'), u('APP_ADMIN', { lastLogin: now }), u('ANNA', { lastLogin: new Date('2026-11-28T09:12:00Z') }),
    u('BOB'), u('ORDERAPP'), u('OLD_REPORTS', { status: 'LOCKED' }), u('DEV_OPS'),
  ];
  const roles = [
    { name: 'DBA', maintained: true }, { name: 'CONNECT', maintained: true }, { name: 'RESOURCE', maintained: true },
    { name: 'SELECT_CATALOG_ROLE', maintained: true },
    { name: 'HR_READER', maintained: false }, { name: 'REPORTING', maintained: false }, { name: 'APP_RW', maintained: false },
  ];
  const rolePrivs = [
    ['SYS', 'DBA', true, true], ['SYSTEM', 'DBA', true, true], ['DEV_OPS', 'DBA', false, true],
    ['ANNA', 'HR_READER', false, true], ['ANNA', 'CONNECT', false, true],
    ['REPORTING', 'HR_READER', false, true], ['OLD_REPORTS', 'REPORTING', false, true],
    ['ORDERAPP', 'APP_RW', false, true], ['HR', 'RESOURCE', false, true], ['SALES', 'RESOURCE', false, true],
    ['APP_ADMIN', 'SELECT_CATALOG_ROLE', false, true],
  ].map(([grantee, role, admin, def]) => ({ grantee, role, admin, default: def }));
  const dbaPrivs = ['CREATE SESSION', 'SELECT ANY TABLE', 'INSERT ANY TABLE', 'UPDATE ANY TABLE', 'DELETE ANY TABLE', 'CREATE ANY TABLE', 'DROP ANY TABLE',
    'ALTER ANY TABLE', 'GRANT ANY PRIVILEGE', 'GRANT ANY ROLE', 'GRANT ANY OBJECT PRIVILEGE', 'CREATE USER', 'ALTER USER', 'DROP USER', 'ALTER SYSTEM', 'EXECUTE ANY PROCEDURE'];
  const sysPrivs = [
    ...dbaPrivs.map((p) => ['DBA', p, true]),
    ['CONNECT', 'CREATE SESSION', false], ['RESOURCE', 'CREATE TABLE', false], ['RESOURCE', 'CREATE PROCEDURE', false],
    ['SELECT_CATALOG_ROLE', 'SELECT ANY DICTIONARY', false],
    ...['CREATE SESSION', 'CREATE USER', 'ALTER USER', 'DROP USER', 'CREATE ROLE', 'DROP ANY ROLE', 'GRANT ANY ROLE', 'GRANT ANY PRIVILEGE', 'GRANT ANY OBJECT PRIVILEGE'].map((p) => ['APP_ADMIN', p, false]),
    ['HR', 'CREATE SESSION', false], ['SALES', 'CREATE SESSION', false], ['BOB', 'CREATE SESSION', false], ['ORDERAPP', 'CREATE SESSION', false],
    ['OLD_REPORTS', 'CREATE SESSION', false], ['DEV_OPS', 'CREATE SESSION', false],
    ['REPORTING', 'SELECT ANY TABLE', false],
  ].map(([grantee, privilege, admin]) => ({ grantee, privilege, admin }));
  const objects = [
    ['HR', 'EMPLOYEES', 'TABLE'], ['HR', 'DEPARTMENTS', 'TABLE'], ['HR', 'JOBS', 'TABLE'], ['HR', 'Salaries 2026', 'TABLE'],
    ['HR', 'EMP_DETAILS_VIEW', 'VIEW'], ['HR', 'ADD_JOB_HISTORY', 'PROCEDURE'], ['HR', 'EMPLOYEES_SEQ', 'SEQUENCE'],
    ['SALES', 'ORDERS', 'TABLE'], ['SALES', 'CUSTOMERS', 'TABLE'], ['SALES', 'ORDER_ITEMS', 'TABLE'],
    ['SYS', 'DBA_USERS', 'VIEW'], ['SYS', 'DBMS_SQL', 'PACKAGE'],
  ].map(([owner, name, type]) => ({ owner, name, type }));
  const tabPrivs = [
    ['HR_READER', 'HR', 'EMPLOYEES', 'SELECT', false], ['HR_READER', 'HR', 'DEPARTMENTS', 'SELECT', false], ['HR_READER', 'HR', 'JOBS', 'SELECT', false],
    ['HR_READER', 'HR', 'Salaries 2026', 'SELECT', false], ['HR_READER', 'HR', 'EMP_DETAILS_VIEW', 'SELECT', false],
    ['BOB', 'SALES', 'ORDERS', 'SELECT', true], ['BOB', 'SALES', 'ORDERS', 'INSERT', false], ['BOB', 'HR', 'ADD_JOB_HISTORY', 'EXECUTE', false],
    ...['SELECT', 'INSERT', 'UPDATE', 'DELETE'].flatMap((p) => ['ORDERS', 'CUSTOMERS', 'ORDER_ITEMS'].map((t) => ['APP_RW', 'SALES', t, p, false])),
    ['PUBLIC', 'HR', 'JOBS', 'SELECT', false],
    ['ORDERAPP', 'SYS', 'DBMS_SQL', 'EXECUTE', false],
  ].map(([grantee, owner, object, privilege, grantable]) => ({ grantee, owner, object, privilege, grantable }));
  const schemaPrivs = [{ grantee: 'DEV_OPS', schema: 'SALES', privilege: 'SELECT ANY TABLE', admin: false }];
  return { users, roles, rolePrivs, sysPrivs, objects, tabPrivs, schemaPrivs };
}

const SYSTEM_PRIVILEGE_MAP = [
  'ALTER ANY INDEX', 'ALTER ANY PROCEDURE', 'ALTER ANY ROLE', 'ALTER ANY TABLE', 'ALTER DATABASE', 'ALTER PROFILE', 'ALTER SYSTEM', 'ALTER TABLESPACE', 'ALTER USER',
  'ANALYZE ANY', 'AUDIT SYSTEM', 'BECOME USER', 'COMMENT ANY TABLE', 'CREATE ANY INDEX', 'CREATE ANY PROCEDURE', 'CREATE ANY TABLE', 'CREATE ANY VIEW', 'CREATE ANY TRIGGER',
  'CREATE MATERIALIZED VIEW', 'CREATE PROCEDURE', 'CREATE PROFILE', 'CREATE ROLE', 'CREATE SEQUENCE', 'CREATE SESSION', 'CREATE SYNONYM', 'CREATE TABLE', 'CREATE TRIGGER',
  'CREATE TYPE', 'CREATE USER', 'CREATE VIEW', 'DELETE ANY TABLE', 'DROP ANY INDEX', 'DROP ANY PROCEDURE', 'DROP ANY ROLE', 'DROP ANY TABLE', 'DROP ANY VIEW', 'DROP USER',
  'EXECUTE ANY PROCEDURE', 'EXECUTE ANY TYPE', 'FLASHBACK ANY TABLE', 'GRANT ANY OBJECT PRIVILEGE', 'GRANT ANY PRIVILEGE', 'GRANT ANY ROLE', 'INSERT ANY TABLE',
  'LOCK ANY TABLE', 'READ ANY TABLE', 'RESTRICTED SESSION', 'SELECT ANY DICTIONARY', 'SELECT ANY SEQUENCE', 'SELECT ANY TABLE', 'SELECT ANY TRANSACTION',
  'UNLIMITED TABLESPACE', 'UPDATE ANY TABLE',
];

const state = seed();
const LOG = process.env.FAKE_ORACLE_LOG;
const VERSION = Number(process.env.FAKE_ORACLE_VERSION || 23);
const LOGIN = { user: process.env.FAKE_ORACLE_USER || 'APP_ADMIN', password: process.env.FAKE_ORACLE_PASSWORD || 'secret' };

const yn = (b) => (b ? 'YES' : 'NO');
const maintainedUsers = () => new Set(state.users.filter((x) => x.maintained).map((x) => x.name));
const grantees = () => new Set([...state.users.map((x) => x.name), ...state.roles.map((x) => x.name), 'PUBLIC']);
const typeOf = (owner, name) => (state.objects.find((o) => o.owner === owner && o.name === name) || {}).type || 'TABLE';

function query(sql, binds) {
  const s = sql.replace(/\s+/g, ' ').trim();
  const has = (x) => s.includes(x);
  // The table in the first FROM decides which query this is.
  const main = (s.match(/FROM (\w+)/i) || [])[1];
  const from = (t) => main === t;
  const custom = (owner) => !maintainedUsers().has(owner);
  if (has('SYS_CONTEXT')) return [{ SESSION_USER: LOGIN.user, CON_NAME: 'FREEPDB1', DB_NAME: 'FREE', SERVER_HOST: 'fake-oracle' }];
  if (from('session_privs')) return state.sysPrivs.filter((p) => p.grantee === LOGIN.user).map((p) => ({ PRIVILEGE: p.privilege }));
  if (from('session_roles')) return state.rolePrivs.filter((p) => p.grantee === LOGIN.user).map((p) => ({ ROLE: p.role }));
  if (from('dba_role_privs') && has('SELECT 1')) return [{ 1: 1 }];
  if (from('dba_schema_privs')) {
    if (VERSION < 23) throw ORA(942, 'table or view does not exist');
    if (has('SELECT 1')) return [{ 1: 1 }];
    return state.schemaPrivs.map((p) => ({ GRANTEE: p.grantee, SCHEMA: p.schema, PRIVILEGE: p.privilege, ADMIN_OPTION: yn(p.admin) }));
  }
  if (from('dba_users') && !has('account_status')) return state.users.map((x) => ({ USERNAME: x.name, ORACLE_MAINTAINED: x.maintained ? 'Y' : 'N' }));
  if (from('dba_users')) {
    return state.users.map((x) => ({
      USERNAME: x.name, ACCOUNT_STATUS: x.status, CREATED: x.created, LOCK_DATE: /LOCKED/.test(x.status) ? x.created : null, EXPIRY_DATE: null,
      LAST_LOGIN: x.lastLogin, PROFILE: x.profile, DEFAULT_TABLESPACE: x.ts, AUTHENTICATION_TYPE: 'PASSWORD', ORACLE_MAINTAINED: x.maintained ? 'Y' : 'N', COMMON: 'NO',
    }));
  }
  if (from('dba_roles')) return state.roles.map((r) => ({ ROLE: r.name, AUTHENTICATION_TYPE: 'NONE', ORACLE_MAINTAINED: r.maintained ? 'Y' : 'N', COMMON: 'NO' }));
  if (from('dba_role_privs')) return state.rolePrivs.map((p) => ({ GRANTEE: p.grantee, GRANTED_ROLE: p.role, ADMIN_OPTION: yn(p.admin), DEFAULT_ROLE: yn(p.default) }));
  if (from('dba_sys_privs')) return state.sysPrivs.map((p) => ({ GRANTEE: p.grantee, PRIVILEGE: p.privilege, ADMIN_OPTION: yn(p.admin) }));
  if (has('SELECT table_name, privilege FROM dba_tab_privs WHERE grantee')) {
    return state.tabPrivs.filter((p) => p.grantee === binds.grantee && p.owner === binds.owner).map((p) => ({ TABLE_NAME: p.object, PRIVILEGE: p.privilege }));
  }
  if (from('dba_tab_privs')) {
    const customGrantees = new Set([...state.users.filter((x) => !x.maintained).map((x) => x.name), ...state.roles.filter((r) => !r.maintained).map((r) => r.name)]);
    return state.tabPrivs.filter((p) => custom(p.owner) || customGrantees.has(p.grantee))
      .map((p) => ({ GRANTEE: p.grantee, OWNER: p.owner, TABLE_NAME: p.object, PRIVILEGE: p.privilege, GRANTABLE: yn(p.grantable), TYPE: typeOf(p.owner, p.object) }));
  }
  if (from('dba_objects') && has('GROUP BY owner')) {
    const counts = {};
    for (const o of state.objects) if (custom(o.owner)) counts[o.owner] = (counts[o.owner] || 0) + 1;
    return Object.entries(counts).map(([OWNER, N]) => ({ OWNER, N }));
  }
  if (from('system_privilege_map')) return SYSTEM_PRIVILEGE_MAP.map((NAME) => ({ NAME }));
  if (from('dba_profiles')) return [{ PROFILE: 'APP_PROFILE' }, { PROFILE: 'DEFAULT' }];
  if (from('dba_tablespaces')) return [{ TABLESPACE_NAME: 'SYSAUX' }, { TABLESPACE_NAME: 'SYSTEM' }, { TABLESPACE_NAME: 'USERS' }];
  if (from('dba_tables')) {
    return state.objects.filter((o) => o.owner === binds.owner && (o.type === 'TABLE' || o.type === 'VIEW'))
      .map((o) => ({ OBJECT_NAME: o.name, OBJECT_TYPE: o.type })).sort((a, b) => a.OBJECT_NAME.localeCompare(b.OBJECT_NAME));
  }
  if (has('object_name IN (:name1, :name2)')) {
    return state.objects.filter((o) => o.owner === binds.owner && (o.name === binds.name1 || o.name === binds.name2))
      .sort((a) => (a.name === binds.name1 ? -1 : 1)).map((o) => ({ OBJECT_NAME: o.name, OBJECT_TYPE: o.type }));
  }
  if (has('FROM dba_objects WHERE owner = :owner')) {
    return state.objects.filter((o) => o.owner === binds.owner).map((o) => ({ OBJECT_NAME: o.name, OBJECT_TYPE: o.type }));
  }
  throw ORA(900, `fake oracle does not understand: ${s.slice(0, 120)}`);
}

// ---------- DDL ----------

const ID = '"([^"]+)"';
const GRANTEE = '(PUBLIC|"[^"]+")';
const unq = (g) => (g === 'PUBLIC' ? 'PUBLIC' : g.slice(1, -1));

function needGrantee(name) {
  if (!grantees().has(name)) throw ORA(1917, `user or role '${name}' does not exist`);
}
function needUser(name) {
  const x = state.users.find((y) => y.name === name);
  if (!x) throw ORA(1918, `user '${name}' does not exist`);
  return x;
}

function ddl(sql) {
  let m;
  if ((m = sql.match(new RegExp(`^CREATE USER ${ID} IDENTIFIED BY "([^"]*)"(?: DEFAULT TABLESPACE ${ID})?(?: QUOTA UNLIMITED ON ${ID})?(?: PROFILE ${ID})?( PASSWORD EXPIRE)?$`)))) {
    if (grantees().has(m[1])) throw ORA(1920, `user name '${m[1]}' conflicts with another user or role name`);
    if (m[2].length < 8) throw ORA(28003, 'password verification for the specified password failed');
    state.users.push({ name: m[1], status: m[6] ? 'EXPIRED' : 'OPEN', created: new Date(), profile: m[5] || 'DEFAULT', ts: m[3] || 'USERS', maintained: false, common: false, lastLogin: null, password: m[2] });
    return;
  }
  if ((m = sql.match(new RegExp(`^CREATE ROLE ${ID}$`)))) {
    if (grantees().has(m[1])) throw ORA(1921, `role name '${m[1]}' conflicts with another user or role name`);
    state.roles.push({ name: m[1], maintained: false });
    state.rolePrivs.push({ grantee: LOGIN.user, role: m[1], admin: true, default: true }); // the creator gets the role WITH ADMIN OPTION
    return;
  }
  if ((m = sql.match(new RegExp(`^DROP USER ${ID}( CASCADE)?$`)))) {
    needUser(m[1]);
    if (!m[2] && state.objects.some((o) => o.owner === m[1])) throw ORA(1922, `CASCADE must be specified to drop '${m[1]}'`);
    state.users = state.users.filter((x) => x.name !== m[1]);
    state.objects = state.objects.filter((o) => o.owner !== m[1]);
    state.rolePrivs = state.rolePrivs.filter((p) => p.grantee !== m[1]);
    state.sysPrivs = state.sysPrivs.filter((p) => p.grantee !== m[1]);
    state.tabPrivs = state.tabPrivs.filter((p) => p.grantee !== m[1] && p.owner !== m[1]);
    state.schemaPrivs = state.schemaPrivs.filter((p) => p.grantee !== m[1] && p.schema !== m[1]);
    return;
  }
  if ((m = sql.match(new RegExp(`^DROP ROLE ${ID}$`)))) {
    if (!state.roles.some((r) => r.name === m[1])) throw ORA(1919, `role '${m[1]}' does not exist`);
    state.roles = state.roles.filter((r) => r.name !== m[1]);
    state.rolePrivs = state.rolePrivs.filter((p) => p.grantee !== m[1] && p.role !== m[1]);
    state.sysPrivs = state.sysPrivs.filter((p) => p.grantee !== m[1]);
    state.tabPrivs = state.tabPrivs.filter((p) => p.grantee !== m[1]);
    state.schemaPrivs = state.schemaPrivs.filter((p) => p.grantee !== m[1]);
    return;
  }
  if ((m = sql.match(new RegExp(`^ALTER USER ${ID} IDENTIFIED BY "([^"]*)"( PASSWORD EXPIRE)?$`)))) {
    const x = needUser(m[1]);
    if (m[2].length < 8) throw ORA(28003, 'password verification for the specified password failed');
    x.password = m[2]; x.status = m[3] ? 'EXPIRED' : x.status.replace('EXPIRED & ', '').replace('EXPIRED', 'OPEN');
    return;
  }
  if ((m = sql.match(new RegExp(`^ALTER USER ${ID} (ACCOUNT LOCK|ACCOUNT UNLOCK|PASSWORD EXPIRE)$`)))) {
    const x = needUser(m[1]);
    const expired = /EXPIRED/.test(x.status), locked = /LOCKED/.test(x.status);
    const e = m[2] === 'PASSWORD EXPIRE' ? true : expired;
    const l = m[2] === 'ACCOUNT LOCK' ? true : m[2] === 'ACCOUNT UNLOCK' ? false : locked;
    x.status = e && l ? 'EXPIRED & LOCKED' : e ? 'EXPIRED' : l ? 'LOCKED' : 'OPEN';
    return;
  }
  // GRANT privs ON "O"."T" TO g [WITH GRANT OPTION]
  if ((m = sql.match(new RegExp(`^GRANT ([A-Z ,]+) ON ${ID}\\.${ID} TO ${GRANTEE}( WITH GRANT OPTION)?$`)))) {
    const g = unq(m[4]); needGrantee(g);
    if (!state.objects.some((o) => o.owner === m[2] && o.name === m[3])) throw ORA(942, 'table or view does not exist');
    for (const p of m[1].split(', ')) {
      const ex = state.tabPrivs.find((t) => t.grantee === g && t.owner === m[2] && t.object === m[3] && t.privilege === p);
      if (ex) ex.grantable = ex.grantable || !!m[5];
      else state.tabPrivs.push({ grantee: g, owner: m[2], object: m[3], privilege: p, grantable: !!m[5] });
    }
    return;
  }
  if ((m = sql.match(new RegExp(`^REVOKE ([A-Z ,]+) ON ${ID}\\.${ID} FROM ${GRANTEE}$`)))) {
    const g = unq(m[4]); needGrantee(g);
    for (const p of m[1].split(', ')) {
      const i = state.tabPrivs.findIndex((t) => t.grantee === g && t.owner === m[2] && t.object === m[3] && t.privilege === p);
      if (i < 0) throw ORA(1927, 'cannot REVOKE privileges you did not grant');
      state.tabPrivs.splice(i, 1);
    }
    return;
  }
  if ((m = sql.match(new RegExp(`^GRANT ([A-Z ]+) ON SCHEMA ${ID} TO ${GRANTEE}( WITH ADMIN OPTION)?$`)))) {
    if (VERSION < 23) throw ORA(990, 'missing or invalid privilege');
    const g = unq(m[3]); needGrantee(g); needUser(m[2]);
    if (!state.schemaPrivs.some((p) => p.grantee === g && p.schema === m[2] && p.privilege === m[1])) state.schemaPrivs.push({ grantee: g, schema: m[2], privilege: m[1], admin: !!m[4] });
    return;
  }
  if ((m = sql.match(new RegExp(`^REVOKE ([A-Z ]+) ON SCHEMA ${ID} FROM ${GRANTEE}$`)))) {
    const g = unq(m[3]);
    const i = state.schemaPrivs.findIndex((p) => p.grantee === g && p.schema === m[2] && p.privilege === m[1]);
    if (i < 0) throw ORA(1952, 'system privileges not granted to the user');
    state.schemaPrivs.splice(i, 1);
    return;
  }
  if ((m = sql.match(new RegExp(`^GRANT ${ID} TO ${GRANTEE}( WITH ADMIN OPTION)?$`)))) {
    const g = unq(m[2]); needGrantee(g);
    if (!state.roles.some((r) => r.name === m[1])) throw ORA(1919, `role '${m[1]}' does not exist`);
    if (m[1] === g) throw ORA(1934, 'circular role grant detected');
    const ex = state.rolePrivs.find((p) => p.grantee === g && p.role === m[1]);
    if (ex) ex.admin = ex.admin || !!m[3];
    else state.rolePrivs.push({ grantee: g, role: m[1], admin: !!m[3], default: true });
    return;
  }
  if ((m = sql.match(new RegExp(`^REVOKE ${ID} FROM ${GRANTEE}$`)))) {
    const g = unq(m[2]);
    const i = state.rolePrivs.findIndex((p) => p.grantee === g && p.role === m[1]);
    if (i < 0) throw ORA(1951, `ROLE '${m[1]}' not granted to '${g}'`);
    state.rolePrivs.splice(i, 1);
    return;
  }
  if ((m = sql.match(new RegExp(`^GRANT ([A-Z ]+) TO ${GRANTEE}( WITH ADMIN OPTION)?$`)))) {
    const g = unq(m[2]); needGrantee(g);
    if (!SYSTEM_PRIVILEGE_MAP.includes(m[1])) throw ORA(990, 'missing or invalid privilege');
    const ex = state.sysPrivs.find((p) => p.grantee === g && p.privilege === m[1]);
    if (ex) ex.admin = ex.admin || !!m[3];
    else state.sysPrivs.push({ grantee: g, privilege: m[1], admin: !!m[3] });
    return;
  }
  if ((m = sql.match(new RegExp(`^REVOKE ([A-Z ]+) FROM ${GRANTEE}$`)))) {
    const g = unq(m[2]);
    const i = state.sysPrivs.findIndex((p) => p.grantee === g && p.privilege === m[1]);
    if (i < 0) throw ORA(1952, 'system privileges not granted to the user');
    state.sysPrivs.splice(i, 1);
    return;
  }
  throw ORA(900, `invalid SQL statement (fake oracle): ${sql}`);
}

class Connection {
  constructor() {
    this.oracleServerVersion = VERSION >= 23 ? 2305000000 : 1924000000;
    this.oracleServerVersionString = VERSION >= 23 ? '23.5.0.0.0' : '19.24.0.0.0';
  }
  async execute(sql, binds = {}) {
    if (/^\s*SELECT/i.test(sql)) return { rows: query(sql, binds) };
    if (LOG) fs.appendFileSync(LOG, sql + '\n');
    ddl(sql.trim());
    return { rowsAffected: 0 };
  }
  async close() {}
}

function login(opts) {
  if (!opts.connectString || /unreachable/.test(opts.connectString)) {
    throw Object.assign(new Error('NJS-503: connection to host fake-oracle port 1521 could not be established'), { code: 'NJS-503' });
  }
  if (String(opts.user).toUpperCase() !== LOGIN.user || opts.password !== LOGIN.password) throw ORA(1017, 'invalid credential or not authorized; logon denied');
}

module.exports = {
  OUT_FORMAT_OBJECT: 4002,
  thin: true,
  async getConnection(opts) { login(opts); return new Connection(); },
  async createPool(opts) {
    login(opts);
    return { async getConnection() { return new Connection(); }, async close() {} };
  },
  _state: state,
};
