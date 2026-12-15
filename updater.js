const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const APP_DIR = __dirname;
const VERSION_PATH = path.join(APP_DIR, 'version.json');
const LOG_PATH = path.join(APP_DIR, 'startup.log');

function log(msg) {
  try {
    fs.appendFileSync(LOG_PATH, `[updater ${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch {}
}

function isNewer(remoteVer, localVer) {
  // Migrate 1.0.x to 0.x pre-1.0 versioning once
  if (/^1\.0\./.test(String(localVer)) && /^0\./.test(String(remoteVer))) return true;
  const a = String(remoteVer || '0').split('.').map(n => parseInt(n, 10) || 0);
  const b = String(localVer || '0').split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

async function main() {
  if (!fs.existsSync(VERSION_PATH)) return;
  const local = JSON.parse(fs.readFileSync(VERSION_PATH, 'utf8').replace(/^\uFEFF/, ''));
  if (!local.baseUrl || local.baseUrl.includes('YOUR_GITHUB_USERNAME')) return;

  const cacheBust = `?t=${Date.now()}`;
  const res = await fetch(`${local.baseUrl}/version.json${cacheBust}`, {
    signal: AbortSignal.timeout(4000)
  });
  if (!res.ok) return;

  const remote = await res.json();
  if (!remote.version || !isNewer(remote.version, local.version)) return;

  const files = Array.isArray(remote.files) && remote.files.length > 0
    ? remote.files
    : ['server.js', 'ui.html', 'package.json', 'package-lock.json', 'launch.vbs', 'updater.js'];

  // Download all files into memory first so a dropped connection never corrupts the app
  const downloaded = [];
  for (const rel of files) {
    // Safety guard: never allow remote manifest to overwrite personal data or escape appDir
    if (rel.includes('..') || /accounts\.json|config\.json|chrome-profile/i.test(rel)) continue;
    const fRes = await fetch(`${local.baseUrl}/${rel}${cacheBust}`, {
      signal: AbortSignal.timeout(10000)
    });
    if (!fRes.ok) throw new Error(`Failed to download ${rel} (${fRes.status})`);
    downloaded.push({ rel, content: await fRes.text() });
  }

  const pkgPath = path.join(APP_DIR, 'package.json');
  const oldPkg = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf8') : '';

  for (const item of downloaded) {
    fs.writeFileSync(path.join(APP_DIR, item.rel), item.content, 'utf8');
  }
  fs.writeFileSync(VERSION_PATH, JSON.stringify({ ...remote, baseUrl: remote.baseUrl || local.baseUrl }, null, 2), 'utf8');

  const newPkg = fs.existsSync(pkgPath) ? fs.readFileSync(pkgPath, 'utf8') : '';
  if (newPkg !== oldPkg) {
    const npmCmd = fs.existsSync('C:\\Program Files\\nodejs\\npm.cmd') ? 'C:\\Program Files\\nodejs\\npm.cmd' : 'npm.cmd';
    spawnSync(npmCmd, ['install', '--omit=dev', '--silent'], { cwd: APP_DIR, windowsHide: true, timeout: 60000 });
  }

  log(`Updated automatically from v${local.version} to v${remote.version}`);
}

main()
  .catch(err => log(`Skipped update: ${err.message}`))
  .finally(() => process.exit(0));