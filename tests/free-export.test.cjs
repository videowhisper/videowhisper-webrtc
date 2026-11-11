'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { exportFree, sourceFiles } = require('../scripts/export-free.cjs');
test('Free source export contains only public core, examples, tests and marketing assets', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vws-free-export-'));
  try {
    const { output, manifest } = exportFree(path.join(temp, 'source'));
    assert.equal(manifest.edition, 'free');
    assert.equal(manifest.version, require('../package.json').version);
    for (const file of sourceFiles) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(output, file))).digest('hex'), manifest.files[file]);
    const files = fs.readdirSync(output, { recursive: true }).filter(f => fs.statSync(path.join(output, f)).isFile());
    assert.deepEqual(files.sort(), [...sourceFiles, 'free-source-manifest.json'].sort());
    for (const file of ['.env', '.vscode/sftp.json', 'CLAUDE.md', 'docs/publishing.md', 'modules/nginx.js', 'modules/restream.js', 'modules/schedule.js', 'node_modules', '.runtime']) assert.ok(!fs.existsSync(path.join(output, file)));
    assert.throws(() => exportFree(output), /new or empty/);
    assert.throws(() => exportFree(path.resolve(__dirname, '..')), /must not overwrite/);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
