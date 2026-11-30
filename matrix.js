// Works out the effective access per user and schema from a snapshot of the data dictionary
// (see oracle.js snapshot()). Pure function: no database calls, so it can be tested with fixtures.
//
// A user's access is the sum of
//   - what is granted to the user directly,
//   - what is granted to every role the user has, at every level of the role hierarchy,
//   - what is granted to PUBLIC (that is, to everyone).
// Oracle has no deny rule, so more access always wins.

// System privileges that work on every schema ("ANY" privileges), and what they mean for data.
const ANY_TAGS = {
  'SELECT ANY TABLE': 'read',
  'READ ANY TABLE': 'read',
  'INSERT ANY TABLE': 'write',
  'UPDATE ANY TABLE': 'write',
  'DELETE ANY TABLE': 'write',
  'GRANT ANY OBJECT PRIVILEGE': 'grant',
  'EXECUTE ANY PROCEDURE': 'exec',
  'EXECUTE ANY TYPE': 'exec',
  'SELECT ANY SEQUENCE': 'other',
  'LOCK ANY TABLE': 'other',
  'FLASHBACK ANY TABLE': 'other',
  'COMMENT ANY TABLE': 'other',
  'ANALYZE ANY': 'other',
};
const DDL_ANY = /^(CREATE|ALTER|DROP) ANY (TABLE|VIEW|INDEX|PROCEDURE|SEQUENCE|TRIGGER|TYPE|MATERIALIZED VIEW|SYNONYM|CLUSTER|INDEXTYPE|OPERATOR|DIMENSION|MINING MODEL)$/;

// System privileges that let the holder give themselves (or anyone) more access everywhere.
const ESCALATION = ['GRANT ANY PRIVILEGE', 'GRANT ANY ROLE', 'GRANT ANY OBJECT PRIVILEGE', 'GRANT ANY SCHEMA', 'ALTER USER', 'BECOME USER'];
// Administration of the whole database.
const SYSTEM_ADMIN = [
  'ALTER SYSTEM', 'ALTER DATABASE', 'CREATE USER', 'DROP USER', 'CREATE TABLESPACE', 'ALTER TABLESPACE', 'DROP TABLESPACE',
  'AUDIT SYSTEM', 'AUDIT ANY', 'ADMINISTER DATABASE TRIGGER', 'CREATE PROFILE', 'ALTER PROFILE', 'DROP PROFILE',
  'RESTRICTED SESSION', 'EXEMPT ACCESS POLICY', 'EXEMPT REDACTION POLICY', 'DROP ANY ROLE', 'ALTER ANY ROLE',
  'CREATE ANY DIRECTORY', 'DROP ANY DIRECTORY', 'MANAGE TABLESPACE', 'ALTER RESOURCE COST', 'CREATE PUBLIC DATABASE LINK',
];
const SYSTEM_MONITOR = ['SELECT ANY DICTIONARY', 'ANALYZE ANY DICTIONARY', 'SELECT ANY TRANSACTION'];
const MONITOR_ROLES = ['SELECT_CATALOG_ROLE', 'AUDIT_VIEWER', 'PDB_DBA'];

const OBJ_TAGS = { SELECT: 'read', READ: 'read', INSERT: 'write', UPDATE: 'write', DELETE: 'write' };

// Levels in ascending order.
const LEVELS = ['other', 'read', 'write', 'owner'];
const rank = (level) => (level ? LEVELS.indexOf(level) : -1);

function anyTag(privilege) {
  if (ANY_TAGS[privilege]) return ANY_TAGS[privilege];
  if (DDL_ANY.test(privilege)) return 'ddl';
  if (ESCALATION.includes(privilege)) return 'grant';
  return null;
}

function classify(tags) {
  if (!tags.size) return { level: null, ddl: false, access: false };
  const read = tags.has('read');
  const write = tags.has('write');
  const ddl = tags.has('ddl') || tags.has('owner');
  const access = tags.has('grant') || tags.has('owner');
  let level = write ? 'write' : read ? 'read' : 'other';
  if (tags.has('owner') || (write && ddl && access)) level = 'owner';
  return { level, ddl, access };
}

function groupBy(list, key) {
  const m = new Map();
  for (const x of list) {
    const k = x[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

function buildMatrix(snap) {
  const roleNames = new Set(snap.roles.map((r) => r.name));
  const rolesOf = groupBy(snap.rolePrivs, 'grantee');
  const sysOf = groupBy(snap.sysPrivs, 'grantee');
  const objOf = groupBy(snap.tabPrivs, 'grantee');
  const schOf = groupBy(snap.schemaPrivs || [], 'grantee');
  const maintained = new Set(snap.users.filter((u) => u.oracleMaintained).map((u) => u.name));

  // Columns: the customers' own schemas that own objects or that something is granted on.
  const schemaSet = new Set(Object.keys(snap.objectCounts || {}).filter((s) => !maintained.has(s)));
  for (const p of snap.tabPrivs) if (!maintained.has(p.owner)) schemaSet.add(p.owner);
  for (const p of snap.schemaPrivs || []) if (!maintained.has(p.schema)) schemaSet.add(p.schema);
  const schemas = [...schemaSet].sort();
  const isColumn = (s) => schemaSet.has(s);

  // Privileges granted directly to one grantee (user, role or PUBLIC).
  function ownPrivs(grantee) {
    const out = [];
    for (const p of sysOf.get(grantee) || []) out.push({ type: 'sys', privilege: p.privilege, admin: p.admin });
    for (const p of schOf.get(grantee) || []) out.push({ type: 'schema', schema: p.schema, privilege: p.privilege, admin: p.admin });
    for (const p of objOf.get(grantee) || []) out.push({ type: 'obj', owner: p.owner, object: p.object, objType: p.objType, privilege: p.privilege, grantable: p.grantable });
    return out;
  }

  // Everything a role gives, with the chain of roles below it. Memoized; guards against cycles.
  const closureMemo = new Map();
  function roleClosure(role, stack = []) {
    if (closureMemo.has(role)) return closureMemo.get(role);
    if (stack.includes(role)) return { privs: [], roles: [] };
    const out = ownPrivs(role).map((p) => ({ ...p, via: [] }));
    const roles = [role];
    for (const sub of rolesOf.get(role) || []) {
      const c = roleClosure(sub.role, [...stack, role]);
      roles.push(...c.roles);
      for (const p of c.privs) out.push({ ...p, via: [sub.role, ...p.via] });
    }
    const res = { privs: out, roles: [...new Set(roles)] };
    closureMemo.set(role, res);
    return res;
  }

  // Top-level sources for one grantee: direct grants, each directly granted role, and PUBLIC.
  function sourcesFor(name) {
    const sources = [];
    sources.push({ kind: 'direct', privs: ownPrivs(name).map((p) => ({ ...p, via: [] })) });
    for (const r of rolesOf.get(name) || []) {
      const c = roleClosure(r.role);
      sources.push({ kind: 'role', role: r.role, admin: r.admin, default: r.default, known: roleNames.has(r.role), privs: c.privs, roles: c.roles });
    }
    if (name !== 'PUBLIC') {
      const pub = ownPrivs('PUBLIC').map((p) => ({ ...p, via: [] }));
      for (const r of rolesOf.get('PUBLIC') || []) for (const p of roleClosure(r.role).privs) pub.push({ ...p, via: [r.role, ...p.via] });
      if (pub.length) sources.push({ kind: 'public', privs: pub });
    }
    return sources;
  }

  const unknownRoles = [...new Set(snap.rolePrivs.filter((r) => !roleNames.has(r.role)).map((r) => r.role))];

  function rowFor(name, info) {
    const sources = sourcesFor(name);
    const viaRoles = new Set(sources.flatMap((s) => s.roles || []));

    // Privileges that apply to every schema (ANY privileges), kept once per user.
    const wideTags = new Set();
    const wideSources = [];
    // System column.
    const sysSet = new Set();
    const sysSources = [];
    for (const s of sources) {
      const wideItems = [], sysItems = [];
      for (const p of s.privs) {
        if (p.type !== 'sys') continue;
        sysSet.add(p.privilege);
        sysItems.push({ kind: 'system', privileges: [p.privilege], admin: p.admin, via: p.via });
        const tag = anyTag(p.privilege);
        if (tag) { wideTags.add(tag); wideItems.push({ kind: 'any', privileges: [p.privilege], admin: p.admin, via: p.via }); }
      }
      if (wideItems.length) wideSources.push(sourceHead(s, mergeItems(wideItems)));
      if (sysItems.length) sysSources.push(sourceHead(s, mergeItems(sysItems)));
    }

    const cells = {};
    for (const schema of schemas) {
      const whole = new Set(wideTags);
      const perObj = new Map();
      const cellSources = [];
      if (schema === name) { whole.add('owner'); cellSources.push({ kind: 'owner' }); }
      for (const s of sources) {
        const items = [];
        for (const p of s.privs) {
          if (p.type === 'schema' && p.schema === schema) {
            const tag = anyTag(p.privilege);
            if (tag) whole.add(tag);
            items.push({ kind: 'schema', privileges: [p.privilege], admin: p.admin, via: p.via });
          } else if (p.type === 'obj' && p.owner === schema) {
            const key = p.object;
            if (!perObj.has(key)) perObj.set(key, new Set());
            const tag = OBJ_TAGS[p.privilege] || 'other';
            perObj.get(key).add(tag);
            if (p.grantable) perObj.get(key).add('grant');
            items.push({ kind: 'object', object: p.object, objType: p.objType, privileges: [p.privilege], grantable: p.grantable, via: p.via });
          }
        }
        if (items.length) cellSources.push(sourceHead(s, mergeItems(items)));
      }

      const base = classify(whole);
      let { level } = base;
      let partial = false;
      let objects = [];
      let objAccess = false;
      const candidates = [];
      for (const [obj, tags] of perObj) {
        if (tags.has('grant')) objAccess = true;
        const c = classify(new Set([...whole, ...tags]));
        if (rank(c.level) > rank(base.level)) candidates.push({ obj, level: c.level });
      }
      if (candidates.length) {
        const best = candidates.reduce((m, c) => (rank(c.level) > rank(m) ? c.level : m), null);
        if (rank(best) > rank(level)) {
          level = best;
          partial = true;
          objects = candidates.filter((c) => c.level === best).map((c) => c.obj).sort();
        }
      }
      if (level || cellSources.length) {
        cells[schema] = {
          level,
          partial,
          objects,
          ddl: base.ddl,
          access: base.access || (objAccess && level !== 'owner'),
          wide: wideTags.size > 0,
          sources: cellSources,
        };
      }
    }

    let system = null;
    // GRANT ANY OBJECT PRIVILEGE and GRANT ANY SCHEMA reach all data, but not system privileges.
    if (ESCALATION.some((p) => sysSet.has(p) && p !== 'GRANT ANY OBJECT PRIVILEGE' && p !== 'GRANT ANY SCHEMA')) system = 'full';
    else if (SYSTEM_ADMIN.some((p) => sysSet.has(p))) system = 'admin';
    else if (SYSTEM_MONITOR.some((p) => sysSet.has(p)) || MONITOR_ROLES.some((r) => viaRoles.has(r))) system = 'monitor';

    return {
      user: name,
      status: info.status,
      oracleMaintained: !!info.oracleMaintained,
      common: !!info.common,
      isPublic: name === 'PUBLIC',
      roles: (rolesOf.get(name) || []).map((r) => ({ role: r.role, admin: r.admin, default: r.default })),
      cells,
      wide: { tags: [...wideTags].sort(), sources: wideSources },
      system: { level: system, privileges: [...sysSet].sort(), sources: sysSources },
    };
  }

  const rows = snap.users.map((u) => rowFor(u.name, u));
  rows.sort((a, b) => a.user.localeCompare(b.user));
  rows.push(rowFor('PUBLIC', { status: 'everyone' }));
  return { schemas, users: rows, unknownRoles, features: snap.features || {} };
}

// The head of a source as shown in the cell dialog.
function sourceHead(s, items) {
  if (s.kind === 'role') return { kind: 'role', role: s.role, admin: s.admin, default: s.default, items };
  return { kind: s.kind, items };
}

// Merges items that differ only in privilege (same object/scope and same role chain).
function mergeItems(items) {
  const map = new Map();
  for (const it of items) {
    const key = [it.kind, it.object || '', it.via.join('>'), it.grantable ? 'g' : '', it.admin ? 'a' : ''].join('|');
    const m = map.get(key);
    if (m) { for (const p of it.privileges) if (!m.privileges.includes(p)) m.privileges.push(p); }
    else map.set(key, { ...it, privileges: [...it.privileges] });
  }
  const out = [...map.values()];
  out.forEach((x) => x.privileges.sort());
  out.sort((a, b) => (a.via.length - b.via.length) || (a.object || '').localeCompare(b.object || ''));
  return out;
}

// Summary per connection (used in the report). The PUBLIC row is not counted as a user.
function summarize(matrix) {
  let writers = 0, owners = 0, accessAdmins = 0, noAccess = 0, users = 0;
  for (const u of matrix.users) {
    if (u.isPublic || u.oracleMaintained) continue;
    users++;
    const cells = Object.values(u.cells);
    if (cells.some((c) => c.level === 'write' || c.level === 'owner')) writers++;
    if (cells.some((c) => c.level === 'owner') || u.system.level === 'full') owners++;
    if (cells.some((c) => c.access) || u.system.level === 'full') accessAdmins++;
    if (!cells.some((c) => c.level) && !u.system.level) noAccess++;
  }
  return { users, schemas: matrix.schemas.length, writers, owners, accessAdmins, noAccess };
}

// The grants a user or role has directly (for the Users and Roles tabs).
function directGrants(snap, grantee) {
  const objs = new Map();
  for (const p of snap.tabPrivs) {
    if (p.grantee !== grantee) continue;
    const key = `${p.owner}.${p.object}`;
    if (!objs.has(key)) objs.set(key, { owner: p.owner, object: p.object, objType: p.objType, privileges: [], grantable: [] });
    const o = objs.get(key);
    o.privileges.push(p.privilege);
    if (p.grantable) o.grantable.push(p.privilege);
  }
  return {
    roles: snap.rolePrivs.filter((r) => r.grantee === grantee).map((r) => ({ role: r.role, admin: r.admin, default: r.default }))
      .sort((a, b) => a.role.localeCompare(b.role)),
    system: snap.sysPrivs.filter((p) => p.grantee === grantee).map((p) => ({ privilege: p.privilege, admin: p.admin }))
      .sort((a, b) => a.privilege.localeCompare(b.privilege)),
    schema: (snap.schemaPrivs || []).filter((p) => p.grantee === grantee).map((p) => ({ schema: p.schema, privilege: p.privilege, admin: p.admin }))
      .sort((a, b) => (a.schema + a.privilege).localeCompare(b.schema + b.privilege)),
    objects: [...objs.values()].map((o) => ({ ...o, privileges: o.privileges.sort() }))
      .sort((a, b) => (a.owner + '.' + a.object).localeCompare(b.owner + '.' + b.object)),
  };
}

module.exports = { buildMatrix, summarize, directGrants, classify, anyTag, LEVELS };
