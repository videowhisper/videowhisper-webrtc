'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const { runtime } = require('./package.cjs');
const sourceFiles = [...runtime, '.env.example', '.gitignore', 'ecosystem.config.js', 'README.md',
  'LICENSE', 'NOTICE.md', 'LICENSES.md', 'SECURITY.md', 'docs/free-publishing.md',
  'docs/free-conference.md', 'docs/statistics-v2.md', 'scripts/package.cjs',
  'scripts/prepublish.cjs', 'scripts/export-free.cjs',
  'tests/stream-properties.test.cjs', 'tests/lifecycle.test.cjs', 'tests/lifecycle-domains.json', 'tests/auth.test.cjs', 'tests/conference.test.cjs', 'tests/legacy-room.test.cjs',
  'tests/statistics.test.cjs', 'tests/webrtc.test.cjs', 'tests/private-calls.test.cjs', 'tests/status-resources.test.cjs', 'tests/free-export.test.cjs',
  'tests/mysql.integration.cjs', 'tests/runtime.integration.cjs', 'tests/runtime-limits.test.cjs',
  'snapshots/video-conference.png', 'snapshots/webcam-broadcast-v2.png',
  'snapshots/webcam-call-v2.png', 'snapshots/webcam-random-v2.png'];
const forbiddenContent = /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|\/(?:Users\/ntm|home\/demovideowhisper|root\/videowhisper-releases)\//;
function exportFree(output = path.join(root, 'release', 'free-source')) {
  output = path.resolve(output);
  if (output === root || root.startsWith(output + path.sep)) throw new Error('Export must not overwrite source or a parent directory');
  if (fs.existsSync(output) && (fs.lstatSync(output).isSymbolicLink() || fs.readdirSync(output).length)) throw new Error('Export destination must be new or empty');
  const manifest = { edition: 'free', version: require(path.join(root, 'package.json')).version, files: {} };
  // Validate the entire allowlist before writing anything.
  const files = sourceFiles.map(relative => {
    const file = path.join(root, relative);
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) throw new Error('Only regular source files may be exported: ' + relative);
    const bytes = fs.readFileSync(file);
    if (!/\.(png|jpg)$/.test(relative) && forbiddenContent.test(bytes.toString('utf8'))) throw new Error('Private material detected in: ' + relative);
    return [relative, bytes];
  });
  for (const [relative, bytes] of files) {
    const target = path.join(output, relative); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
    manifest.files[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  fs.writeFileSync(path.join(output, 'free-source-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { output, manifest };
}
if (require.main === module) console.log(JSON.stringify(exportFree(process.argv[2]), null, 2));
module.exports = { exportFree, sourceFiles };
