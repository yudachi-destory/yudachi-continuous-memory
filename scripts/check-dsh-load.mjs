import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const lab = process.argv[2];
if (!lab) throw Error('Pass the existing isolated laboratory directory');
const runtime = join(lab, 'desktop-prep', 'dependencies');
const template = join(lab, 'runtime', 'dsh-home', 'profiles', 'desktop');
const root = join(project, 'runtime', 'dsh-load-' + Date.now());
const profile = join(root, 'dsh-home', 'profiles', 'desktop');
const workspace = join(root, 'workspace');
const user = join(root, 'user-data');
for (const dir of [profile, workspace, user]) mkdirSync(dir, { recursive: true });
for (const file of ['cordis.yml', 'package.json']) writeFileSync(join(profile, file), readFileSync(join(template, file)));
const yamlPath = file => relative(profile, file).split(sep).join('/');
const old = readFileSync(join(template, 'cordis.patch.yml'), 'utf8');
assert.ok(old.includes('name: ../../../../lab/plugin.mjs'));
const mainEntry = yamlPath(join(project, 'dist', 'dsh.js'));
let patch = old.replace('name: ../../../../lab/plugin.mjs', 'name: ' + mainEntry)
  .replace('        loadOnly: true', '        enabled: true\n        agentId: isolated-yudachi\n        ownerId: isolated-owner\n        storageDirectory: ' +
    JSON.stringify(join(root, 'memory')));
patch += '\n- insert:\n    - id: continuous-memory-synthetic-desktop\n      name: ' +
  yamlPath(join(project, 'examples', 'trusted-desktop.mjs')) +
  '\n      config:\n        ownerId: isolated-owner\n        workspace: ' + JSON.stringify(workspace) + '\n';
writeFileSync(join(profile, 'cordis.patch.yml'), patch);
const env = { SystemRoot: process.env.SystemRoot, Path: join(process.env.SystemRoot, 'System32'),
  USERPROFILE: user, APPDATA: user, LOCALAPPDATA: user, TEMP: user, TMP: user,
  DSH_HOME: join(root, 'dsh-home'), DSH_DESKTOP_USER_DATA_DIR: user,
  ELECTRON_RUN_AS_NODE: '1', YUDACHI_QQ_HOST_PORT: '18737' };
const guard = pathToFileURL(join(lab, 'desktop-prep', 'load-only-network.mjs')).href;
const child = fork(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
  [runtime, profile, join(runtime, 'primary-runtime')], {
    cwd: profile, env, execPath: join(lab, 'desktop-prep', 'electron', 'electron.exe'),
    execArgv: ['--expose-internals', '--import', guard], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
let diagnostic = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
  diagnostic += String(data);
  writeFileSync(join(root, 'host.log'), diagnostic);
});
const result = { status: 'failed', root, realModelRequests: 0, memoryCasesRun: 0, agentPrompts: 0 };
try {
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Host startup timed out')), 45000);
    child.on('message', message => {
      if (message.type === 'ready') { clearTimeout(timer); resolve(message); }
      if (message.type === 'fatal') { clearTimeout(timer); reject(Error(message.message)); }
    });
    child.once('exit', code => { clearTimeout(timer); reject(Error('Host exited: ' + code)); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
  assert.equal(new URL(ready.url).origin, 'http://127.0.0.1:18737');
  assert.ok(diagnostic.includes('continuous-memory-plugin-ready'), 'Plugin did not satisfy its service consumer');
  assert.ok(patch.includes('- id: llm-pi-ai\n  disabled: true') || patch.includes('- id: llm-pi-ai\r\n  disabled: true'));
  assert.ok(!JSON.stringify(env).includes('OPENCODE_KEY'));
  result.status = 'pass';
  result.profile = join(profile, 'cordis.patch.yml');
  result.pluginSha256 = createHash('sha256').update(readFileSync(join(project, 'dist', 'dsh.js'))).digest('hex');
} catch (error) {
  result.error = String(error.stack ?? error);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    child.send({ type: 'shutdown' });
    const timer = setTimeout(() => child.kill(), 4000);
    await exit;
    clearTimeout(timer);
  }
  writeFileSync(join(root, 'load-result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
}
