/**
 * Read-only audit — touches no database.
 *   node src/scripts/checkPermissions.js
 * Checks that (1) every requirePermission()/requireAnyPermission() in the
 * routes is a section + operation the admin panel can grant, and (2) the
 * server's list matches the one in the Manage Admins screen.
 */
const fs = require('fs');
const path = require('path');
const { SECTIONS, fullPermissions } = require('../utils/adminPermissions');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));
const ops = new Map(SECTIONS.map((s) => [s.key, new Set([...s.ops, ...(s.extra || [])])]));
const problems = [];
const used = new Set();

for (const file of walk(path.join(__dirname, '..'))) {
  if (file.endsWith('adminPermissions.js') || file.endsWith('checkPermissions.js')) continue;
  const text = fs.readFileSync(file, 'utf8');
  const pairs = [
    ...[...text.matchAll(/requirePermission\(\s*'([A-Za-z]+)'\s*,\s*'([A-Za-z]+)'\s*\)/g)].map((m) => [m[1], m[2]]),
    ...[...text.matchAll(/\[\s*'([A-Za-z]+)'\s*,\s*'(view|add|edit|delete|uploadMedia|extend)'\s*\]/g)].map((m) => [m[1], m[2]]),
  ];
  for (const [section, op] of pairs) {
    used.add(`${section}_${op}`);
    if (!ops.has(section)) problems.push(`${path.relative(process.cwd(), file)}: unknown section "${section}"`);
    else if (!ops.get(section).has(op)) problems.push(`${path.relative(process.cwd(), file)}: "${section}" has no "${op}" permission to grant`);
  }
}

// Compare with the Manage Admins screen when the client is next door.
const clientFile = path.join(__dirname, '../../../client/app/admin/manage-admins/page.tsx');
let clientKeys = null;
if (fs.existsSync(clientFile)) {
  const src = fs.readFileSync(clientFile, 'utf8');
  const block = src.slice(src.indexOf('const SECTIONS'), src.indexOf('const GROUP_ORDER'));
  clientKeys = new Map();
  // A section has key, label, group and ops together; extra ops only have key and label.
  for (const m of block.matchAll(/key:\s*"([A-Za-z]+)",\s*label:\s*"[^"]*",\s*group:\s*"[^"]*",\s*ops:\s*\[([^\]]*)\]/g)) {
    clientKeys.set(m[1], new Set([...m[2].matchAll(/"([a-z]+)"/g)].map((x) => x[1])));
  }
  for (const [key, set] of clientKeys) {
    if (!ops.has(key)) problems.push(`Manage Admins screen has "${key}", the server list does not`);
    else for (const op of set) if (!ops.get(key).has(op)) problems.push(`"${key}": the screen offers "${op}", the server list does not`);
  }
  for (const [key, set] of ops) {
    if (!clientKeys.has(key)) problems.push(`Server list has "${key}", the Manage Admins screen does not`);
    else for (const op of set) if (!['uploadMedia', 'extend'].includes(op) && !clientKeys.get(key).has(op)) problems.push(`"${key}": the server list has "${op}", the screen does not`);
  }
}

const all = fullPermissions();
console.log(`${SECTIONS.length} sections, ${Object.keys(all).length} permission keys for a super admin.`);
console.log(`${used.size} different permissions are checked by the routes.${clientKeys ? ` Compared with ${clientKeys.size} sections on the Manage Admins screen.` : ' (client folder not found, screen not compared)'}`);
if (problems.length) { console.log('\nProblems:'); problems.forEach((p) => console.log(' - ' + p)); process.exit(1); }
console.log('All consistent.');
