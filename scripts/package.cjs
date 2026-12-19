'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const runtime = ['server.js', 'package.json', 'package-lock.json', 'modules/stream-properties.cjs', 'modules/auth.cjs', 'modules/private-calls.cjs', 'modules/lifecycle.cjs', 'modules/lifecycle-reader.cjs', 'modules/conference.cjs', 'modules/statistics.cjs', 'modules/status-resources.cjs', 'modules/database.js', 'modules/webrtc.js', 'modules/room.js', 'modules/runtime-limits.cjs'];
function packageRuntime(output = path.join(root, 'release', 'runtime')) {
  fs.mkdirSync(output, { recursive: true });
  const manifest = { version: require(path.join(root, 'package.json')).version, files: {} };
  for (const relative of runtime) {
    const bytes = fs.readFileSync(path.join(root, relative));
    manifest.files[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
    const target = path.join(output, relative); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
  }
  const allowed = new Set([...runtime, 'manifest.json']);
  const walk = (directory, base = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = path.posix.join(base, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Symlinks prohibited in runtime package');
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
      else if (!allowed.has(relative)) throw new Error('Unallowlisted runtime file: ' + relative);
    }
  };
  walk(output); fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { output, manifest };
}
if (require.main === module) {
  const { output, manifest } = packageRuntime(process.argv[2]);
  const archive = path.join(path.dirname(output), `videowhisper-webrtc-${manifest.version}.tar.gz`);
  execFileSync('tar', [...(process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : []), '-czf', archive, '-C', output, ...runtime, 'manifest.json'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  console.log(JSON.stringify({ archive, sha256: crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), files: runtime.length + 1 }));
}
module.exports = { runtime, packageRuntime };
