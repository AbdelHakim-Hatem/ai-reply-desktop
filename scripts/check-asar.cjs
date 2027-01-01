// Fails the build when a file main.cjs requires at runtime never made it into
// the packaged app. 1.0.7 shipped without instructions.cjs because the
// electron-builder files list is explicit, so this check reads the real asar.
const fs = require('node:fs');
const path = require('node:path');

function findAsar(candidate) {
  if (candidate && fs.existsSync(candidate)) return candidate;
  const roots = ['release', 'dist'];
  const found = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'app.asar') found.push(full);
    }
  };
  for (const root of roots) walk(root);
  return found[0];
}

function listAsar(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const sizeBuf = Buffer.alloc(8);
    fs.readSync(fd, sizeBuf, 0, 8, 0);
    const headerSize = sizeBuf.readUInt32LE(4);
    const headerBuf = Buffer.alloc(headerSize);
    fs.readSync(fd, headerBuf, 0, headerSize, 8);
    const jsonLength = headerBuf.readUInt32LE(4);
    const header = JSON.parse(headerBuf.slice(8, 8 + jsonLength).toString('utf8'));
    const files = [];
    const walk = (node, prefix) => {
      for (const [name, value] of Object.entries(node.files || {})) {
        const full = prefix ? `${prefix}/${name}` : name;
        if (value.files) walk(value, full);
        else files.push(full);
      }
    };
    walk(header, '');
    return files;
  } finally { fs.closeSync(fd); }
}

const asarPath = findAsar(process.argv[2]);
if (!asarPath) {
  console.error('check-asar: no app.asar found under release/ or dist/');
  process.exit(1);
}
const files = listAsar(asarPath);
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
const required = [...mainSource.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)].map(match => match[1].replace(/^\.\//, ''));
const missing = required.filter(name => !files.includes(name));
console.log(`check-asar: ${asarPath}`);
console.log(`check-asar: local requires = ${required.join(', ') || '(none)'}`);
console.log(`check-asar: files in asar = ${files.length}`);
if (missing.length) {
  console.error(`check-asar: MISSING from the package: ${missing.join(', ')}`);
  process.exit(1);
}
for (const requiredFile of ['main.cjs', 'preload.cjs', 'index.html', 'renderer.js', 'style.css', 'package.json']) {
  if (!files.includes(requiredFile)) { console.error(`check-asar: MISSING from the package: ${requiredFile}`); process.exit(1); }
}
console.log('check-asar: every local require and app file is inside the package');
