// Oracle Access Admin – a local web app for managing users, roles and privileges
// in one or more Oracle databases (e.g. prod, test, dev).
require('dotenv').config({ quiet: true });
const path = require('path');
const fs = require('fs');
const os = require('os');
// os.userInfo() throws when the UID has no passwd entry (OpenShift runs containers with a random UID).
function osUser() {
  try { return os.userInfo().username; } catch { return process.env.USER || `uid ${process.getuid?.() ?? '?'}`; }
}
const crypto = require('crypto');
const express = require('express');
const { createOracle, HttpError } = require('./oracle');
const { buildMatrix, directGrants } = require('./matrix');
const { buildReport } = require('./report');
const { createAuth } = require('./auth');
const { loadTls } = require('./tls');
const http = require('http');
const https = require('https');

// ---------- Settings (environment variables or .env) ----------
const HOST = process.env.HOST || '127.0.0.1';
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
const PORT = Number(process.env.PORT || (LOOPBACK ? 3000 : 8443));
// Data directory: connections, audit log, app accounts and certificate.
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
fs.mkdirSync(DATA_DIR, { recursive: true });
const AUDIT_FILE = path.resolve(DATA_DIR, process.env.AUDIT_FILE || 'audit-log.jsonl');
const CONNECTIONS_FILE = path.resolve(DATA_DIR, process.env.CONNECTIONS_FILE || 'connections.json');
const ENVIRONMENTS = ['prod', 'test', 'dev', 'other'];
// Sign-in is on by default when the app listens on the network, off when it only listens on this computer.
const AUTH = (process.env.AUTH || (LOOPBACK ? 'off' : 'on')).toLowerCase() !== 'off';
// HTTPS: 'selfsigned' (default on the network), 'files' (your own certificate) or 'off'.
const TLS = (process.env.TLS || (LOOPBACK ? 'off' : 'selfsigned')).toLowerCase();

// Behind a reverse proxy or an OpenShift route that terminates HTTPS:
// TRUST_PROXY=1 trusts one proxy hop, so the client's real address (X-Forwarded-For) is used.
const TRUST_PROXY = process.env.TRUST_PROXY || '';
// Mark the session cookie Secure. On by default with HTTPS or behind a trusted proxy.
const COOKIE_SECURE = process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === 'true' : (TLS !== 'off' || !!TRUST_PROXY);
// Header every request from the app's own page carries (CSRF protection).
const APP_HEADER = 'oracle-admin';

if (!AUTH && !LOOPBACK) {
  console.error(`Refusing to start: AUTH=off is only allowed when HOST is 127.0.0.1 (HOST is ${HOST}).`);
  process.exit(1);
}
if (!['off', 'selfsigned', 'files'].includes(TLS)) {
  console.error(`Unknown TLS setting "${TLS}". Use selfsigned, files or off.`);
  process.exit(1);
}

const oracle = createOracle();

// ---------- Connections ----------
// connections.json: [{ id, name, env, connectString, user, password }].
// The file contains passwords – it never leaves the server.

let connections = [];
const whoCache = new Map(); // id -> result of whoAmI, for the header and the audit log

function loadConnections() {
  try {
    connections = JSON.parse(fs.readFileSync(CONNECTIONS_FILE, 'utf8'));
    if (!Array.isArray(connections)) throw new Error('invalid format');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`Could not read ${CONNECTIONS_FILE}: ${err.message}`);
      process.exit(1);
    }
    connections = [];
    // ORACLE_CONNECT_STRING/ORACLE_USER/ORACLE_PASSWORD in .env become the first connection.
    if (process.env.ORACLE_CONNECT_STRING && process.env.ORACLE_USER && process.env.ORACLE_PASSWORD) {
      connections.push({
        id: 'standard', name: 'Default', env: 'other',
        connectString: process.env.ORACLE_CONNECT_STRING, user: process.env.ORACLE_USER, password: process.env.ORACLE_PASSWORD,
      });
      saveConnections();
    }
  }
}

function saveConnections() {
  fs.writeFileSync(CONNECTIONS_FILE, JSON.stringify(connections, null, 2) + '\n', { mode: 0o600 });
}

function publicConnection(c) {
  const who = whoCache.get(c.id);
  return { id: c.id, name: c.name, env: c.env, connectString: c.connectString, user: c.user, connectedAs: who && who.user };
}

function dropConnection(id) {
  whoCache.delete(id);
  oracle.dropPool(id);
}

// ---------- Helpers ----------

function requireStr(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `The field "${field}" is missing.`);
  return value.trim();
}

function audit(req, action, target, details, error) {
  const entry = {
    ts: new Date().toISOString(),
    connection: req.conn ? req.conn.name : undefined,
    connectionId: req.conn ? req.conn.id : undefined,
    env: req.conn ? req.conn.env : undefined,
    action,
    target,
    details: details || {},
    ok: !error,
    error: error ? String(error.message || error) : undefined,
    appUser: req.appUser ? req.appUser.username : undefined,
    actor: req.conn ? (whoCache.get(req.conn.id) || {}).user || req.conn.user : undefined,
    osUser: osUser(),
  };
  fs.appendFile(AUDIT_FILE, JSON.stringify(entry) + '\n', { mode: 0o600 }, (err) => {
    if (err) console.error('Could not write to the audit log:', err.message);
  });
}

// Builds statements, runs them and logs the result, whether it succeeds or not.
// build(db) returns the statements; the SQL (with passwords removed) is stored in the audit log.
async function mutate(req, action, target, details, build, opts = {}) {
  let statements = [];
  try {
    return await oracle.withConnection(req.conn, async (db) => {
      statements = await build(db);
      const result = await oracle.runStatements(db, statements, opts);
      const d = { ...details, sql: result.done };
      if (result.failed.length) d.failed = result.failed;
      audit(req, action, target, d, result.done.length ? null : new Error(result.failed.map((f) => f.error).join('; ')));
      if (!result.done.length && result.failed.length) {
        throw Object.assign(new HttpError(400, result.failed[0].error), { audited: true });
      }
      return result;
    });
  } catch (err) {
    if (!err.audited) {
      const d = { ...details };
      if (err.done && err.done.length) d.sql = err.done;
      if (err.statement) d.failedSql = err.statement;
      audit(req, action, target, d, err);
      err.audited = true;
    }
    if (err.done && err.done.length) {
      err.message = `${err.message} (the first ${err.done.length} of ${statements.length} statements had already run and were kept)`;
    }
    throw err;
  }
}

const ADMIN_ACTIONS = { lock: 'lockUser', unlock: 'unlockUser', expire: 'expirePassword' };

// ---------- App ----------

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(TRUST_PROXY) ? Number(TRUST_PROXY) : TRUST_PROXY === 'true' ? true : TRUST_PROXY);
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'Cache-Control': 'no-store',
  });
  next();
});
app.use(express.json({ limit: '200kb' }));

// Health check for Docker/monitoring. Needs no sign-in and reveals nothing.
app.get('/healthz', (req, res) => res.json({ ok: true }));

// Protects against other web pages in your browser sending requests here (CSRF).
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.get('origin');
  const host = req.get('host');
  if (req.get('x-requested-with') !== APP_HEADER || (origin && new URL(origin).host !== host)) {
    return res.status(403).json({ error: 'Request denied (wrong origin).' });
  }
  next();
});

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

// ----- Sign-in and roles -----
const auth = createAuth({ dataDir: DATA_DIR, enabled: AUTH, secureCookies: COOKIE_SECURE, audit: (...a) => audit(...a) });
app.use('/api', auth.router);       // /auth/me, /auth/login, /auth/setup, /auth/logout
app.use('/api', auth.requireUser);  // everything below needs a signed-in user
app.use('/api', auth.userRouter);   // own password, app accounts (admin)
// Managing connections needs the admin role; viewing them does not.
app.use('/api/connections', (req, res, next) => (req.method === 'GET' ? next() : auth.requireRole('admin')(req, res, next)));

// ----- Manage connections -----

function readConnBody(body, { requireSecrets }) {
  const name = requireStr(body.name, 'name');
  const env = ENVIRONMENTS.includes(body.env) ? body.env : 'other';
  const connectString = requireStr(body.connectString, 'connect string');
  const user = requireStr(body.user, 'username');
  const password = typeof body.password === 'string' ? body.password : '';
  if (requireSecrets && !password) throw new HttpError(400, 'The field "password" is missing.');
  if (connectString.length > 2000 || user.length > 128) throw new HttpError(400, 'The connect string or username is too long.');
  return { name, env, connectString, user, password };
}

app.get('/api/connections', (req, res) => {
  res.json({ connections: connections.map(publicConnection), environments: ENVIRONMENTS });
});

// Tests connection details (or a saved connection) without saving anything.
app.post('/api/connections/test', wrap(async (req, res) => {
  const saved = req.body.id ? connections.find((c) => c.id === req.body.id) : null;
  const conn = {
    connectString: (req.body.connectString || '').trim() || (saved && saved.connectString),
    user: (req.body.user || '').trim() || (saved && saved.user),
    password: req.body.password || (saved && saved.password),
  };
  if (!conn.connectString || !conn.user || !conn.password) throw new HttpError(400, 'Enter a connect string, username and password.');
  const r = await oracle.testConnection(conn);
  res.json({ ok: true, ...r });
}));

app.post('/api/connections', wrap(async (req, res) => {
  const body = readConnBody(req.body, { requireSecrets: true });
  if (connections.some((c) => c.name.toLowerCase() === body.name.toLowerCase())) throw new HttpError(409, `A connection named "${body.name}" already exists.`);
  const conn = { id: crypto.randomBytes(6).toString('hex'), ...body };
  connections.push(conn);
  saveConnections();
  res.status(201).json({ connection: publicConnection(conn) });
}));

app.put('/api/connections/:id', wrap(async (req, res) => {
  const conn = connections.find((c) => c.id === req.params.id);
  if (!conn) throw new HttpError(404, 'The connection does not exist.');
  const body = readConnBody(req.body, { requireSecrets: false });
  if (connections.some((c) => c !== conn && c.name.toLowerCase() === body.name.toLowerCase())) throw new HttpError(409, `A connection named "${body.name}" already exists.`);
  const changed = body.connectString !== conn.connectString || body.user !== conn.user || !!body.password;
  conn.name = body.name; conn.env = body.env; conn.connectString = body.connectString; conn.user = body.user;
  if (body.password) conn.password = body.password; // empty field = keep the current one
  if (changed) dropConnection(conn.id);
  saveConnections();
  res.json({ connection: publicConnection(conn) });
}));

app.delete('/api/connections/:id', wrap(async (req, res) => {
  const i = connections.findIndex((c) => c.id === req.params.id);
  if (i < 0) throw new HttpError(404, 'The connection does not exist.');
  dropConnection(connections[i].id);
  connections.splice(i, 1);
  saveConnections();
  res.json({ ok: true });
}));

// ----- Audit log (all connections) -----

app.get('/api/audit', wrap(async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 1000, 10000);
  let lines = [];
  try {
    lines = (await fs.promises.readFile(AUDIT_FILE, 'utf8')).split('\n').filter(Boolean);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const entries = lines.slice(-limit).reverse().map((l) => {
    try { return JSON.parse(l); } catch (_) { return null; }
  }).filter(Boolean);
  res.json({ entries, file: AUDIT_FILE });
}));

// ----- Excel report -----

function reportFileName(label) {
  const date = new Date().toISOString().slice(0, 10);
  const safe = label.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  return `access-report-${safe || 'oracle'}-${date}.xlsx`;
}

async function sectionFor(conn) {
  try {
    return await oracle.withConnection(conn, async (db) => {
      const who = await oracle.whoAmI(db);
      whoCache.set(conn.id, who);
      return { conn, who, matrix: buildMatrix(await oracle.snapshot(db)) };
    });
  } catch (err) {
    return { conn, error: err.message };
  }
}

async function sendReport(req, res, conns, label) {
  // The report contains sensitive information: require the request to come from the app's own page.
  if (req.get('x-requested-with') !== APP_HEADER) throw new HttpError(403, 'Request denied (wrong origin).');
  const sections = [];
  for (const c of conns) sections.push(await sectionFor(c));
  const buf = await buildReport({ sections, generatedBy: osUser() });
  audit(req, 'exportReport', label, { connections: conns.map((c) => c.name) });
  const name = reportFileName(label);
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.set('X-Filename', name);
  res.send(Buffer.from(buf));
}

app.get('/api/report-all.xlsx', wrap(async (req, res) => {
  if (!connections.length) throw new HttpError(400, 'There are no connections.');
  await sendReport(req, res, connections, 'all-connections');
}));

// ----- Everything below runs against the connection given in the X-Connection header -----

const db = express.Router();
app.use('/api', db);

// Changing anything in Oracle needs the operator role; reading needs viewer.
db.use((req, res, next) => (req.method === 'GET' ? next() : auth.requireRole('operator')(req, res, next)));
db.use((req, res, next) => {
  const id = req.get('x-connection');
  if (!id) return next(new HttpError(400, 'No connection selected.'));
  const conn = connections.find((c) => c.id === id);
  if (!conn) return next(new HttpError(404, 'The selected connection no longer exists.'));
  req.conn = conn;
  next();
});

const read = (req, fn) => oracle.withConnection(req.conn, fn);

db.get('/status', wrap(async (req, res) => {
  const r = await read(req, async (c) => ({ ...(await oracle.whoAmI(c)), ...(await oracle.capabilities(c)) }));
  whoCache.set(req.conn.id, r);
  res.json({ ...r, connectString: req.conn.connectString });
}));

db.get('/matrix', wrap(async (req, res) => {
  res.json(buildMatrix(await read(req, (c) => oracle.snapshot(c))));
}));

db.get('/report.xlsx', wrap(async (req, res) => {
  await sendReport(req, res, [req.conn], req.conn.name);
}));

db.get('/catalog', wrap(async (req, res) => {
  res.json(await read(req, (c) => oracle.catalog(req.conn.id, c)));
}));

db.get('/objects', wrap(async (req, res) => {
  const schema = requireStr(req.query.schema, 'schema');
  res.json({ objects: await read(req, (c) => oracle.listObjects(c, schema)) });
}));

// ----- Users -----

db.get('/users', wrap(async (req, res) => {
  const snap = await read(req, (c) => oracle.snapshot(c));
  const users = snap.users.map((u) => ({ ...u, grants: directGrants(snap, u.name) }));
  users.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ users, features: snap.features });
}));

db.post('/users', wrap(async (req, res) => {
  const { name, statements } = oracle.createUserStatements(req.body);
  const grants = Array.isArray(req.body.grants) ? req.body.grants : [];
  await mutate(req, 'createUser', name, { grants }, async (c) => [
    ...statements,
    ...(grants.length ? await oracle.grantStatements(req.conn.id, c, name, grants) : []),
  ]);
  res.status(201).json({ ok: true, name });
}));

db.delete('/users/:name', wrap(async (req, res) => {
  const { name } = req.params;
  const cascade = req.query.cascade === '1';
  await mutate(req, 'dropUser', name, { cascade }, async () => [oracle.dropUserStatement(name, cascade)]);
  res.json({ ok: true });
}));

db.post('/users/:name/password', wrap(async (req, res) => {
  const { name } = req.params;
  const expire = !!req.body.expire;
  await mutate(req, 'changePassword', name, { expire }, async () => [oracle.passwordStatement(name, req.body.password, expire)]);
  res.json({ ok: true });
}));

db.post('/users/:name/account', wrap(async (req, res) => {
  const { name } = req.params;
  const action = req.body.action;
  if (!ADMIN_ACTIONS[action]) throw new HttpError(400, 'Unknown account action.');
  await mutate(req, ADMIN_ACTIONS[action], name, {}, async () => [oracle.accountStatement(name, action)]);
  res.json({ ok: true });
}));

// ----- Roles -----

db.get('/roles', wrap(async (req, res) => {
  const snap = await read(req, (c) => oracle.snapshot(c));
  const userNames = new Set(snap.users.map((u) => u.name));
  const roles = snap.roles.map((r) => ({
    ...r,
    grants: directGrants(snap, r.name),
    members: snap.rolePrivs.filter((p) => p.role === r.name)
      .map((p) => ({ name: p.grantee, type: userNames.has(p.grantee) ? 'user' : p.grantee === 'PUBLIC' ? 'public' : 'role', admin: p.admin, default: p.default }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
  roles.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ roles, features: snap.features });
}));

db.post('/roles', wrap(async (req, res) => {
  const name = oracle.newName(req.body.name, 'role');
  const grants = Array.isArray(req.body.grants) ? req.body.grants : [];
  await mutate(req, 'createRole', name, { grants }, async (c) => [
    oracle.createRoleStatement(name),
    ...(grants.length ? await oracle.grantStatements(req.conn.id, c, name, grants) : []),
  ]);
  res.status(201).json({ ok: true, name });
}));

db.delete('/roles/:name', wrap(async (req, res) => {
  const { name } = req.params;
  await mutate(req, 'dropRole', name, {}, async () => [oracle.dropRoleStatement(name)]);
  res.json({ ok: true });
}));

// ----- Grants to a user, a role or PUBLIC -----

db.post('/grantees/:name/grant', wrap(async (req, res) => {
  const { name } = req.params;
  const grants = req.body.grants;
  // "All tables and views" can be many statements: run them all and report the ones that fail.
  const many = Array.isArray(grants) && grants.some((g) => g && g.kind === 'object' && g.object === '*');
  const r = await mutate(req, 'grant', name, { grants }, (c) => oracle.grantStatements(req.conn.id, c, name, grants), { continueOnError: many });
  res.json({ ok: true, done: r.done.length, failed: r.failed });
}));

db.post('/grantees/:name/revoke', wrap(async (req, res) => {
  const { name } = req.params;
  const grants = req.body.grants;
  const many = Array.isArray(grants) && grants.some((g) => g && g.kind === 'object' && g.object === '*');
  const r = await mutate(req, 'revoke', name, { grants }, (c) => oracle.revokeStatements(req.conn.id, c, name, grants), { continueOnError: many });
  res.json({ ok: true, done: r.done.length, failed: r.failed });
}));

// ---------- Static files and error handling ----------

app.use(express.static(path.join(__dirname, 'public')));

// Oracle errors that mean something more specific than "bad request".
const ORA_STATUS = {
  1031: 403, // insufficient privileges
  1917: 404, // user or role does not exist
  1918: 404, // user does not exist
  1919: 404, // role does not exist
  942: 404, // table or view does not exist
  4042: 404, // procedure, function, package, or package body does not exist
  1920: 409, // user name conflicts with another user or role name
  1921: 409, // role name conflicts with another user or role name
  1940: 409, // cannot drop a user that is currently connected
};

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || ORA_STATUS[err.errorNum] || 400;
  if (status >= 500 && !err.status) console.error(err);
  res.status(status).json({ error: err.message, code: err.code || (err.errorNum ? `ORA-${String(err.errorNum).padStart(5, '0')}` : undefined) });
});

// ---------- Start ----------

loadConnections();
let server;
let tlsInfo = null;
if (TLS === 'off') {
  server = http.createServer(app);
} else {
  try {
    const t = loadTls({ mode: TLS, dataDir: DATA_DIR, certFile: process.env.TLS_CERT_FILE, keyFile: process.env.TLS_KEY_FILE, extraNames: process.env.TLS_HOSTNAMES });
    tlsInfo = t;
    server = https.createServer({ key: t.key, cert: t.cert, minVersion: 'TLSv1.2' }, app);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
server.listen(PORT, HOST, () => {
  const scheme = TLS === 'off' ? 'http' : 'https';
  const shown = HOST === '0.0.0.0' || HOST === '::' ? os.hostname() : HOST;
  console.log(`Oracle Access Admin is running at ${scheme}://${shown}:${PORT}`);
  if (tlsInfo) {
    console.log(`HTTPS certificate (${TLS === 'files' ? 'your own' : 'self-signed'}${tlsInfo.created ? ', just created' : ''}): ${tlsInfo.info.subjectAltName}`);
    console.log(`  SHA-256 fingerprint: ${tlsInfo.info.sha256}`);
    console.log(`  Valid until: ${tlsInfo.info.validTo}`);
  }
  if (!AUTH) console.log('Sign-in is turned off (AUTH=off). Only use this on your own computer.');
  if (TLS === 'off' && !LOOPBACK) console.log('HTTPS is off: a proxy or OpenShift route in front of the app must provide HTTPS.');
  // The first admin can come from the environment (e.g. an OpenShift Secret) instead of the setup code.
  if (AUTH && process.env.INITIAL_ADMIN_USERNAME && process.env.INITIAL_ADMIN_PASSWORD) {
    try {
      if (auth.seedAdmin(process.env.INITIAL_ADMIN_USERNAME, process.env.INITIAL_ADMIN_PASSWORD)) {
        console.log(`Created the first admin "${process.env.INITIAL_ADMIN_USERNAME}" from INITIAL_ADMIN_USERNAME/INITIAL_ADMIN_PASSWORD. The password must be changed at the first sign-in.`);
      }
    } catch (err) {
      console.error(`Could not create the first admin from the environment: ${err.message}`);
    }
  }
  const code = auth.ensureSetupCode();
  if (code) {
    console.log('');
    console.log('No app accounts yet. Open the address above and create the first admin with this one-time setup code:');
    console.log(`  SETUP CODE: ${code}`);
    console.log('');
  }
  console.log(connections.length
    ? `Connections: ${connections.map((c) => `${c.name} (${c.env})`).join(', ')}`
    : 'No connections yet – add one in the browser.');
  console.log(`Data directory: ${DATA_DIR}`);
});

// Close the connection pools cleanly on shutdown.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    oracle.closeAll().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
