const path = require('node:path');
const { spawnSync } = require('node:child_process');

const target = `${process.platform}-${process.arch}`;
const supported = ['linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'];
if (!supported.includes(target)) {
    console.log(`CodeGraph local fix has no patch for ${target}.`);
    process.exit(0);
}
const root = path.resolve(__dirname, '..');
const result = spawnSync(process.execPath, [
    require.resolve('patch-package'), '--error-on-fail', '--patch-dir', `patches/${target}`
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
