// Run with: npm test
// Unit tests for the matrix and the SQL building, plus an end-to-end run of the server
// against the in-memory fake Oracle (test/fake-oracledb.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const { buildMatrix, summarize } = require('../matrix');
const { createOracle, quoteIdent, newName } = require('../oracle');
const fake = require('./fake-oracledb');

// ---------- Matrix ----------

function snap(extra = {}) {
  return {
    users: [
      { name: 'HR', status: 'OPEN', oracleMaintained: false },
      { name: 'ANNA', status: 'OPEN', oracleMaintained: false },
      { name: 'BOSS', status: 'OPEN', oracleMaintained: false },
      { name: 'SYS', status: 'OPEN', oracleMaintained: true },
    ],
    roles: [{ name: 'R1' }, { name: 'R2' }, { name: 'DBA' }],
    rolePrivs: [
      { grantee: 'ANNA', role: 'R1', admin: false, default: true },
      { grantee: 'R1', role: 'R2', admin: false, default: true },
      { grantee: 'BOSS', role: 'DBA', admin: false, default: true },
    ],
    sysPrivs: [
      { grantee: 'DBA', privilege: 'SELECT ANY TABLE', admin: true },
      { grantee: 'DBA', privilege: 'INSERT ANY TABLE', admin: true },
      { grantee: 'DBA', privilege: 'DROP ANY TABLE', admin: true },
      { grantee: 'DBA', privilege: 'GRANT ANY PRIVILEGE', admin: true },
    ],
    tabPrivs: [
      { grantee: 'R2', owner: 'HR', object: 'EMP', privilege: 'SELECT', grantable: false },
      { grantee: 'PUBLIC', owner: 'HR', object: 'JOBS', privilege: 'SELECT', grantable: false },
      { grantee: 'SYS', owner: 'SYS', object: 'X', privilege: 'SELECT', grantable: false },
    ],
    schemaPrivs: [],
    objectCounts: { HR: 2 },
    ...extra,
  };
}

test('access through nested roles and PUBLIC is found, with the role chain', () => {
  const m = buildMatrix(snap());
  assert.deepEqual(m.schemas, ['HR']);
  const anna = m.users.find((u) => u.user === 'ANNA');
  const c = anna.cells.HR;
  assert.equal(c.level, 'read');
  assert.equal(c.partial, true);
  assert.deepEqual(c.objects, ['EMP', 'JOBS']);
  const viaRole = c.sources.find((s) => s.kind === 'role');
  assert.equal(viaRole.role, 'R1');
  assert.deepEqual(viaRole.items[0].via, ['R2']);
  assert.ok(c.sources.some((s) => s.kind === 'public'));
});

test('the owner is Owner, DBA is Owner everywhere and Full in System', () => {
  const m = buildMatrix(snap());
  assert.equal(m.users.find((u) => u.user === 'HR').cells.HR.level, 'owner');
  const boss = m.users.find((u) => u.user === 'BOSS');
  assert.equal(boss.cells.HR.level, 'owner');
  assert.equal(boss.cells.HR.partial, false);
  assert.equal(boss.system.level, 'full');
  assert.ok(boss.wide.tags.includes('read'));
});

test('a PUBLIC row is added and Oracle schemas are not columns', () => {
  const m = buildMatrix(snap());
  const pub = m.users.find((u) => u.isPublic);
  assert.equal(pub.cells.HR.level, 'read');
  assert.ok(!m.schemas.includes('SYS'));
  assert.equal(summarize(m).users, 3);
});

test('schema privileges (23ai) cover the whole schema', () => {
  const m = buildMatrix(snap({ schemaPrivs: [{ grantee: 'ANNA', schema: 'HR', privilege: 'UPDATE ANY TABLE', admin: false }] }));
  const c = m.users.find((u) => u.user === 'ANNA').cells.HR;
  assert.equal(c.level, 'write');
  assert.equal(c.partial, false);
});

test('WITH GRANT OPTION marks +access', () => {
  const s = snap();
  s.tabPrivs.push({ grantee: 'ANNA', owner: 'HR', object: 'EMP', privilege: 'INSERT', grantable: true });
  const c = buildMatrix(s).users.find((u) => u.user === 'ANNA').cells.HR;
  assert.equal(c.level, 'write');
  assert.equal(c.access, true);
});

test('role cycles do not hang', () => {
  const s = snap();
  s.rolePrivs.push({ grantee: 'R2', role: 'R1', admin: false, default: true });
  assert.ok(buildMatrix(s));
});

// ---------- Names and statements ----------

test('names: quoting and validation', () => {
  assert.equal(quoteIdent('Salaries 2026'), '"Salaries 2026"');
  assert.throws(() => quoteIdent('X" TO BOB --'));
  assert.throws(() => quoteIdent('A\nB'));
  assert.equal(newName('anna_1', 'user'), 'ANNA_1');
  assert.equal(newName('c##ops', 'user'), 'C##OPS');
  for (const bad of ['1abc', 'a b', 'a"b', 'a;b', '', 'x'.repeat(129)]) assert.throws(() => newName(bad, 'user'), bad);
});

test('statements: grants are whitelisted and passwords never logged', async () => {
  const oracle = createOracle({ driver: fake });
  const db = await fake.getConnection({ user: 'APP_ADMIN', password: 'secret', connectString: 'x' });
  const st = await oracle.grantStatements('c1', db, 'ANNA', [
    { kind: 'role', role: 'HR_READER', admin: true },
    { kind: 'system', privilege: ' create   session ' },
    { kind: 'object', schema: 'HR', object: 'employees', privileges: ['select', 'INSERT'], grantable: true },
    { kind: 'schema', schema: 'HR', privilege: 'SELECT ANY TABLE' },
  ]);
  assert.deepEqual(st.map((s) => s.sql), [
    'GRANT "HR_READER" TO "ANNA" WITH ADMIN OPTION',
    'GRANT CREATE SESSION TO "ANNA"',
    'GRANT SELECT, INSERT ON "HR"."EMPLOYEES" TO "ANNA" WITH GRANT OPTION',
    'GRANT SELECT ANY TABLE ON SCHEMA "HR" TO "ANNA"',
  ]);
  await assert.rejects(oracle.grantStatements('c1', db, 'ANNA', [{ kind: 'system', privilege: 'DBA TO BOB' }]));
  await assert.rejects(oracle.grantStatements('c1', db, 'ANNA', [{ kind: 'object', schema: 'HR', object: 'EMPLOYEES', privileges: ['SELECT ON X'] }]));
  await assert.rejects(oracle.grantStatements('c1', db, 'ANNA', [{ kind: 'object', schema: 'HR', object: 'NOPE', privileges: ['SELECT'] }]));
  assert.equal((await oracle.grantStatements('c1', db, 'PUBLIC', [{ kind: 'system', privilege: 'CREATE SESSION' }]))[0].sql, 'GRANT CREATE SESSION TO PUBLIC');

  const u = oracle.createUserStatements({ name: 'eva', password: 'Pw-12345678', defaultTablespace: 'USERS', quota: true, profile: 'DEFAULT', expire: true, createSession: true });
  assert.equal(u.name, 'EVA');
  assert.match(u.statements[0].sql, /IDENTIFIED BY "Pw-12345678"/);
  assert.doesNotMatch(u.statements[0].log, /Pw-12345678/);
  assert.throws(() => oracle.createUserStatements({ name: 'x', password: 'a"b' }));
  assert.doesNotMatch(oracle.passwordStatement('EVA', 'Secret-123456').log, /Secret/);
});

// ---------- End to end against the fake Oracle ----------

test('server end to end with the fake Oracle', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oaa-'));
  const port = 30000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-register.js'), path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', AUTH: 'off', TLS: 'off' }, stdio: 'pipe',
  });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { if (String(d).includes('is running at')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
  const base = `http://127.0.0.1:${port}/api`;
  let connId = '';
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'oracle-admin', 'X-Connection': connId, ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // CSRF: writes without the app's header are refused.
  assert.equal((await call('POST', '/connections', {}, { 'X-Requested-With': '' })).status, 403);

  const created = await call('POST', '/connections', { name: 'T', env: 'test', connectString: 'h/p', user: 'app_admin', password: 'secret' });
  assert.equal(created.status, 201);
  assert.equal(created.body.connection.password, undefined, 'the password is never sent to the browser');
  connId = created.body.connection.id;

  const status = await call('GET', '/status');
  assert.equal(status.body.user, 'APP_ADMIN');
  assert.deepEqual(status.body.missing, []);

  assert.equal((await call('POST', '/users', { name: 'zed', password: 'Abcdefgh-1', createSession: true, grants: [{ kind: 'role', role: 'HR_READER' }] })).status, 201);
  assert.equal((await call('POST', '/users', { name: 'zed', password: 'Abcdefgh-1' })).status, 409);
  const m = (await call('GET', '/matrix')).body;
  assert.equal(m.users.find((u) => u.user === 'ZED').cells.HR.level, 'read');

  const dropHr = await call('DELETE', '/users/HR');
  assert.equal(dropHr.status, 400);
  assert.equal(dropHr.body.code, 'ORA-01922');

  const all = await call('POST', '/grantees/ZED/grant', { grants: [{ kind: 'object', schema: 'SALES', object: '*', privileges: ['SELECT'] }] });
  assert.equal(all.body.done, 3);
  const rev = await call('POST', '/grantees/ZED/revoke', { grants: [{ kind: 'object', schema: 'SALES', object: '*' }] });
  assert.equal(rev.body.done, 3);

  const audit = (await call('GET', '/audit')).body.entries;
  const createLog = audit.find((e) => e.action === 'createUser' && e.ok);
  assert.ok(createLog.details.sql[0].includes('********'));
  assert.ok(!JSON.stringify(audit).includes('Abcdefgh-1'), 'passwords never reach the audit log');

  const report = await fetch(base + '/report.xlsx', { headers: { 'X-Requested-With': 'oracle-admin', 'X-Connection': connId } });
  assert.equal(report.status, 200);
  assert.ok((await report.arrayBuffer()).byteLength > 5000);
});
