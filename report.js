// Builds the "who has access to what" Excel report for one or more connections.
const ExcelJS = require('exceljs');
const { summarize } = require('./matrix');

const LEVEL_LABEL = { owner: 'Owner', write: 'Write', read: 'Read', other: 'Other' };
const LEVEL_FILL = { owner: 'FFE9D7FE', write: 'FFD1FADF', read: 'FFD1E9FF', other: 'FFEAECF0' };
const SYSTEM_LABEL = { full: 'Full (can escalate)', admin: 'Admin', monitor: 'Monitor' };
const ENV_LABEL = { prod: 'Prod', test: 'Test', dev: 'Dev', other: 'Other' };
const ENV_FILL = { prod: 'FFFEE4E2', test: 'FFFEF0C7', dev: 'FFD1E9FF', other: 'FFEAECF0' };
const HEADER_FILL = 'FF1F2937';

const fill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const thin = { style: 'thin', color: { argb: 'FFD0D5DD' } };
const border = { top: thin, left: thin, bottom: thin, right: thin };

function cellText(c) {
  if (!c || !c.level) return '';
  let t = LEVEL_LABEL[c.level];
  if (c.partial) t += ' (partial)';
  const tags = [];
  if (c.ddl && c.level !== 'owner') tags.push('DDL');
  if (c.access && c.level !== 'owner') tags.push('can grant access');
  if (tags.length) t += ' + ' + tags.join(', ');
  return t;
}

function sourceText(s) {
  if (s.kind === 'role') return `Role ${s.role}${s.default ? '' : ' (not a default role)'}`;
  if (s.kind === 'public') return 'PUBLIC (everyone)';
  if (s.kind === 'owner') return 'Owns the schema';
  return 'Granted directly';
}

function scopeText(it) {
  if (it.kind === 'any') return 'All schemas (ANY privilege)';
  if (it.kind === 'schema') return 'Whole schema';
  if (it.kind === 'system') return 'System privilege';
  return `${it.objType ? it.objType.toLowerCase() + ' ' : ''}${it.object}`;
}

function styleHeader(row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = fill(HEADER_FILL);
    cell.alignment = { vertical: 'middle', wrapText: true };
    cell.border = border;
  });
  row.height = 22;
}

function sheetName(name, used) {
  const base = name.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 28) || 'Connection';
  let n = base, i = 2;
  while (used.has(n.toLowerCase())) n = `${base.slice(0, 26)} ${i++}`;
  used.add(n.toLowerCase());
  return n;
}

// Users shown in the report: the customers' own accounts and PUBLIC, not Oracle's own.
const reportUsers = (m) => m.users.filter((u) => !u.oracleMaintained);

/**
 * sections: [{ conn: {name, env, connectString}, who, matrix } | { conn, error }]
 */
async function buildReport({ sections, generatedBy, generatedAt = new Date() }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Oracle Access Admin';
  wb.created = generatedAt;
  const used = new Set(['overview', 'details']);

  // ---------- Overview ----------
  const ov = wb.addWorksheet('Overview', { views: [{ showGridLines: false }] });
  ov.columns = [{ width: 24 }, { width: 12 }, { width: 34 }, { width: 22 }, { width: 12 }, { width: 12 }, { width: 14 }, { width: 10 }, { width: 16 }, { width: 14 }, { width: 40 }];
  ov.addRow(['Oracle access report']).font = { bold: true, size: 16 };
  ov.addRow([`Created ${generatedAt.toLocaleString('sv-SE')} by ${generatedBy}`]).font = { color: { argb: 'FF667085' } };
  ov.addRow([]);
  styleHeader(ov.addRow(['Connection', 'Environment', 'Database', 'Signed in as', 'Users', 'Schemas', 'With write access', 'Owners', 'Can grant access', 'No access', 'Status']));
  for (const s of sections) {
    const dbText = s.who ? `${s.conn.connectString}${s.who.container ? ` (${s.who.container})` : ''}` : s.conn.connectString;
    const row = s.error
      ? ov.addRow([s.conn.name, ENV_LABEL[s.conn.env] || s.conn.env, dbText, '', '', '', '', '', '', '', `Could not be read: ${s.error}`])
      : (() => {
        const sum = summarize(s.matrix);
        return ov.addRow([s.conn.name, ENV_LABEL[s.conn.env] || s.conn.env, dbText, s.who ? s.who.user : '', sum.users, sum.schemas, sum.writers, sum.owners, sum.accessAdmins, sum.noAccess,
          s.matrix.unknownRoles.length ? `OK (could not read the roles ${s.matrix.unknownRoles.join(', ')})` : 'OK']);
      })();
    row.eachCell({ includeEmpty: true }, (c) => { c.border = border; c.alignment = { vertical: 'top', wrapText: true }; });
    row.getCell(2).fill = fill(ENV_FILL[s.conn.env] || ENV_FILL.other);
    if (s.error) row.getCell(11).font = { color: { argb: 'FFB42318' } };
  }
  ov.addRow([]);
  ov.addRow(['Legend']).font = { bold: true, size: 12 };
  const legend = [
    ['Owner', 'Owns the schema, or can read, write, change structure and grant access in it (e.g. the DBA role).', 'owner'],
    ['Write', 'Read and change data (INSERT, UPDATE, DELETE).', 'write'],
    ['Read', 'Read data (SELECT or READ).', 'read'],
    ['Other', 'Other privileges without being able to read data, e.g. EXECUTE only.', 'other'],
    ['(partial)', 'Applies to some objects only, see the Details sheet.', null],
    ['+ DDL', 'Can create, change or drop objects in the schema (CREATE/ALTER/DROP ANY …).', null],
    ['+ can grant access', 'Can grant privileges to others (WITH GRANT OPTION, GRANT ANY …), and in some cases to itself.', null],
    ['System', 'Privileges for the whole database: Full (can give itself anything), Admin or Monitor.', null],
    ['PUBLIC', 'The row PUBLIC shows what every account gets automatically.', null],
    ['Oracle accounts', "Oracle's own accounts (SYS, SYSTEM …) and schemas are left out of this report.", null],
  ];
  for (const [k, v, lvl] of legend) {
    const r = ov.addRow([k, v]);
    ov.mergeCells(r.number, 2, r.number, 11);
    r.getCell(1).font = { bold: true };
    if (lvl) r.getCell(1).fill = fill(LEVEL_FILL[lvl]);
  }

  // ---------- One matrix per connection ----------
  for (const s of sections) {
    if (s.error) continue;
    const m = s.matrix;
    const users = reportUsers(m);
    const ws = wb.addWorksheet(sheetName(s.conn.name, used), {
      views: [{ state: 'frozen', xSplit: 2, ySplit: 3 }],
      properties: { tabColor: { argb: (ENV_FILL[s.conn.env] || ENV_FILL.other) } },
    });
    ws.addRow([`${s.conn.name} (${ENV_LABEL[s.conn.env] || s.conn.env})`]).font = { bold: true, size: 13 };
    ws.addRow([`Signed in as ${(s.who && s.who.user) || '–'} · ${users.length - 1} users · ${m.schemas.length} schemas`]).font = { color: { argb: 'FF667085' } };
    styleHeader(ws.addRow(['User', 'Status', ...m.schemas, 'System', 'Direct roles']));
    ws.getColumn(1).width = 26;
    ws.getColumn(2).width = 14;
    m.schemas.forEach((_, i) => { ws.getColumn(3 + i).width = 16; });
    ws.getColumn(3 + m.schemas.length).width = 16;
    ws.getColumn(4 + m.schemas.length).width = 50;

    for (const u of users) {
      const row = ws.addRow([
        u.isPublic ? 'PUBLIC (everyone)' : u.user, u.isPublic ? '' : u.status,
        ...m.schemas.map((d) => cellText(u.cells[d])),
        SYSTEM_LABEL[u.system.level] || '',
        u.roles.map((r) => r.role + (r.admin ? ' (admin option)' : '')).join(', '),
      ]);
      row.eachCell({ includeEmpty: true }, (c) => { c.border = border; c.alignment = { vertical: 'top', wrapText: true }; });
      row.getCell(1).font = { bold: true, italic: u.isPublic };
      m.schemas.forEach((d, i) => {
        const c = u.cells[d];
        if (c && c.level) {
          const cell = row.getCell(3 + i);
          cell.fill = fill(LEVEL_FILL[c.level]);
          if (c.access) cell.font = { bold: true };
        }
      });
      if (u.system.level === 'full') row.getCell(3 + m.schemas.length).fill = fill(LEVEL_FILL.owner);
    }
    ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: 4 + m.schemas.length } };
  }

  // ---------- Details ----------
  const dt = wb.addWorksheet('Details', { views: [{ state: 'frozen', ySplit: 1 }] });
  dt.columns = [
    { header: 'Connection', width: 18 }, { header: 'Environment', width: 12 },
    { header: 'User', width: 22 }, { header: 'Schema', width: 16 }, { header: 'Level', width: 22 },
    { header: 'Comes from', width: 26 }, { header: 'Via roles', width: 26 },
    { header: 'Scope', width: 30 }, { header: 'Privileges', width: 50 }, { header: 'Can pass on', width: 12 },
  ];
  styleHeader(dt.getRow(1));
  const addDetail = (s, u, schema, c, src, it) => {
    const row = dt.addRow([
      s.conn.name, ENV_LABEL[s.conn.env] || s.conn.env, u.isPublic ? 'PUBLIC' : u.user, schema, c ? cellText(c) : '',
      sourceText(src), it ? it.via.join(' → ') : '', it ? scopeText(it) : '', it ? it.privileges.join(', ') : '',
      it && (it.admin || it.grantable) ? 'Yes' : '',
    ]);
    row.alignment = { vertical: 'top', wrapText: true };
    if (c && c.level) row.getCell(5).fill = fill(LEVEL_FILL[c.level]);
  };
  for (const s of sections) {
    if (s.error) continue;
    for (const u of reportUsers(s.matrix)) {
      for (const d of s.matrix.schemas) {
        const c = u.cells[d];
        if (!c) continue;
        for (const src of c.sources) {
          if (src.kind === 'owner') addDetail(s, u, d, c, src, null);
          else for (const it of src.items) addDetail(s, u, d, c, src, it);
        }
      }
      // ANY privileges apply to all schemas: listed once per user.
      for (const src of u.wide.sources) for (const it of src.items) addDetail(s, u, '(all schemas)', null, src, it);
    }
  }
  dt.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 10 } };

  // Same font everywhere, and landscape printing fitted to the page width.
  for (const ws of wb.worksheets) {
    ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } };
    ws.headerFooter = { oddFooter: '&L&8Oracle Access Admin&C&8&A&R&8Page &P of &N' };
    ws.eachRow({ includeEmpty: true }, (row) => row.eachCell({ includeEmpty: true }, (c) => {
      c.font = { name: 'Calibri', size: 11, ...(c.font || {}) };
    }));
  }
  return wb.xlsx.writeBuffer();
}

module.exports = { buildReport };
