import { environment } from '@vicinae/api';
import { createHash } from 'crypto';
import { unzipSync } from 'fflate';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const REPO = 'daief/vici-dbox';
const ASSET_NAME = 'dbox.zip';
const CHECKSUM_ASSET_NAME = 'dbox.zip.sha256';
const TEMP_ROOT = path.join(os.tmpdir(), 'vicinae-dbox');
const STALE_AGE_MS = 24 * 60 * 60 * 1000;
const API_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const API_VERSION = '2022-11-28';

export type UpdateCheckResult =
  | { status: 'skipped'; reason: string }
  | { status: 'up-to-date'; current: string; latest: string; publishedAt?: string }
  | { status: 'updated'; from: string; to: string; publishedAt?: string }
  | { status: 'failed'; message: string };

interface ReleaseAsset {
  name: string;
  url: string;
}

interface Release {
  tag_name: string;
  published_at?: string | null;
  assets: ReleaseAsset[];
}

function isLocalInstall(installDir: string): boolean {
  if (environment.isDevelopment) return false;
  const id = path.basename(installDir);
  return !id.startsWith('store.vicinae.') && !id.startsWith('store.raycast.');
}

function parseVersion(version: string): [number, number, number] | null {
  const match = version.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewerVersion(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

async function readVersion(installDir: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(installDir, 'package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

function githubHeaders(accept: string): Record<string, string> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'vici-dbox',
    'X-GitHub-Api-Version': API_VERSION,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchLatestRelease(): Promise<Release> {
  const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: githubHeaders('application/vnd.github+json'),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
  return (await response.json()) as Release;
}

async function extractZip(zipPath: string, destDir: string): Promise<void> {
  const entries = unzipSync(new Uint8Array(await fsp.readFile(zipPath)));
  for (const [name, data] of Object.entries(entries)) {
    const target = path.resolve(destDir, name);
    if (!target.startsWith(destDir + path.sep)) {
      throw new Error(`Invalid archive entry: ${name}`);
    }
    if (name.endsWith('/')) {
      await fsp.mkdir(target, { recursive: true });
      continue;
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, data);
  }
}

async function findBundleDir(extractDir: string): Promise<string> {
  const isBundle = async (dir: string) => {
    try {
      return (await fsp.stat(path.join(dir, 'package.json'))).isFile();
    } catch {
      return false;
    }
  };
  if (await isBundle(extractDir)) return extractDir;
  const entries = await fsp.readdir(extractDir, { withFileTypes: true });
  const dirs = entries.filter(entry => entry.isDirectory());
  if (dirs.length === 1) {
    const candidate = path.join(extractDir, dirs[0].name);
    if (await isBundle(candidate)) return candidate;
  }
  throw new Error('Invalid update archive: package.json not found');
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

async function withFsRetry<T>(action: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !TRANSIENT_FS_CODES.has(code) || attempt >= attempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

async function removeStaleEntries(dir: string, prefix?: string): Promise<void> {
  const cutoff = Date.now() - STALE_AGE_MS;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (prefix && !entry.name.startsWith(prefix)) continue;
    const fullPath = path.join(dir, entry.name);
    try {
      const stat = await fsp.stat(fullPath);
      if (stat.mtimeMs < cutoff) await fsp.rm(fullPath, { recursive: true, force: true });
    } catch {
      // Another process may be removing the same entry.
    }
  }
}

async function replaceInstallDir(installDir: string, bundleDir: string): Promise<void> {
  const parent = path.dirname(installDir);
  const suffix = `${Date.now()}-${process.pid}`;
  const stagingDir = path.join(parent, `.dbox-update-${suffix}`);
  const backupDir = path.join(parent, `.dbox-old-${suffix}`);
  await removeStaleEntries(parent, '.dbox-');
  await fsp.cp(bundleDir, stagingDir, { recursive: true });
  try {
    await withFsRetry(() => fsp.rename(installDir, backupDir));
    try {
      await withFsRetry(() => fsp.rename(stagingDir, installDir));
    } catch (error) {
      await withFsRetry(() => fsp.rename(backupDir, installDir));
      throw error;
    }
  } catch (error) {
    await withFsRetry(() => fsp.rm(stagingDir, { recursive: true, force: true })).catch(() => {});
    throw error;
  }
  // Windows may keep handles on the old bundle briefly; leaving a hidden backup is harmless.
  await withFsRetry(() => fsp.rm(backupDir, { recursive: true, force: true }), 3).catch(() => {});
}

async function fetchChecksum(asset: ReleaseAsset): Promise<string> {
  const response = await fetch(asset.url, {
    headers: githubHeaders('application/octet-stream'),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Failed to download checksum: ${response.status}`);
  const checksum = (await response.text()).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!/^[a-f0-9]{64}$/.test(checksum)) throw new Error('Invalid checksum asset');
  return checksum;
}

async function downloadAndReplace(
  installDir: string,
  latest: string,
  asset: ReleaseAsset,
  checksumAsset: ReleaseAsset,
) {
  await fsp.mkdir(TEMP_ROOT, { recursive: true });
  await removeStaleEntries(TEMP_ROOT);
  const runDir = await fsp.mkdtemp(path.join(TEMP_ROOT, 'update-'));
  try {
    const expectedChecksum = await fetchChecksum(checksumAsset);
    const zipPath = path.join(runDir, ASSET_NAME);
    const response = await fetch(asset.url, {
      headers: githubHeaders('application/octet-stream'),
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Failed to download update: ${response.status}`);
    const archive = new Uint8Array(await response.arrayBuffer());
    if (createHash('sha256').update(archive).digest('hex') !== expectedChecksum) {
      throw new Error('Update checksum mismatch');
    }
    await fsp.writeFile(zipPath, archive);

    const extractDir = path.join(runDir, 'extract');
    await extractZip(zipPath, extractDir);
    const bundleDir = await findBundleDir(extractDir);
    const manifest = JSON.parse(await fsp.readFile(path.join(bundleDir, 'package.json'), 'utf8'));
    if (manifest.name !== 'dbox') throw new Error('Invalid update archive: unexpected extension name');
    if (parseVersion(String(manifest.version ?? ''))?.join('.') !== parseVersion(latest)?.join('.')) {
      throw new Error(`Update archive version ${manifest.version} does not match release ${latest}`);
    }
    await replaceInstallDir(installDir, bundleDir);
  } finally {
    await fsp.rm(runDir, { recursive: true, force: true });
  }
}

export async function checkForUpdate(): Promise<UpdateCheckResult> {
  const installDir = __dirname;
  if (!isLocalInstall(installDir)) {
    return { status: 'skipped', reason: 'Updates are only available for local installs' };
  }
  const current = await readVersion(installDir);
  if (!current || !parseVersion(current)) {
    return { status: 'failed', message: 'Invalid or missing version in package.json' };
  }
  try {
    const release = await fetchLatestRelease();
    const latest = release.tag_name.replace(/^v/i, '');
    if (!parseVersion(latest)) {
      return { status: 'failed', message: `Invalid release tag: ${release.tag_name}` };
    }
    const publishedAt = release.published_at ?? undefined;
    if (!isNewerVersion(latest, current)) {
      return { status: 'up-to-date', current, latest, publishedAt };
    }
    const asset = release.assets.find(item => item.name === ASSET_NAME);
    const checksumAsset = release.assets.find(item => item.name === CHECKSUM_ASSET_NAME);
    if (!asset || !checksumAsset) {
      return { status: 'failed', message: `Release ${release.tag_name} is missing ${ASSET_NAME} or ${CHECKSUM_ASSET_NAME}` };
    }
    await downloadAndReplace(installDir, latest, asset, checksumAsset);
    return { status: 'updated', from: current, to: latest, publishedAt };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}
