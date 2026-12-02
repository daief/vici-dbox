import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isLiveProject, isProcessRunning, type IRemoveHistoryResult } from './utils';

/**
 * winc 把最近打开的目录存在 `<data-dir>/winc/state.json` 的 `recent` 数组里（最新在前）。
 * `recent` 里混有 `.winc-project` 项目文件（dbox 自己写的多根项目就是这种），需要展开 folders。
 */

const ProjectSuffix = '.winc-project';

const getWincDataDir = () => {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'winc') : null;
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'winc');
  }

  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'winc');
};

const getStatePath = () => {
  const dir = getWincDataDir();
  return dir ? path.join(dir, 'state.json') : null;
};

const readState = () => {
  const statePath = getStatePath();
  if (!statePath || !fs.existsSync(statePath)) return null;

  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    return { statePath, state };
  } catch {
    return null;
  }
};

/** 条目可能是目录，也可能是项目文件；项目文件里的相对路径按文件所在目录解析。 */
const resolveEntryPaths = (entry: string) => {
  if (!entry.endsWith(ProjectSuffix)) return [entry];

  try {
    const { folders } = JSON.parse(fs.readFileSync(entry, 'utf8')) as { folders?: { path?: string }[] };
    return (folders ?? [])
      .map(folder => folder.path)
      .filter((target): target is string => Boolean(target))
      .map(target => path.resolve(path.dirname(entry), target));
  } catch {
    return [];
  }
};

export interface IWincRecentProject {
  name: string;
  paths: string[];
}

/** 读取 winc 自身的最近目录列表；任何一步失败都返回空列表，不影响原有功能。 */
export const loadWincRecentProjects = (): IWincRecentProject[] => {
  const loaded = readState();
  if (!loaded) return [];

  const entries = Array.isArray(loaded.state.recent) ? loaded.state.recent : [];
  const seen = new Set<string>();
  const projects: IWincRecentProject[] = [];

  for (const entry of entries) {
    if (typeof entry !== 'string') continue;

    const paths = resolveEntryPaths(entry);
    if (!isLiveProject(paths)) continue;

    const key = paths.toSorted().join('\n');
    if (seen.has(key)) continue;
    seen.add(key);

    projects.push({ name: paths.map(target => path.basename(target)).join(' + '), paths });
  }

  return projects;
};

/** 从 `recent` 里删掉与这些根目录对应的条目；winc 运行时可能用它内存里的状态覆盖回去。 */
export const removeWincRecentProject = (paths: string[]): IRemoveHistoryResult => {
  const loaded = readState();
  if (!loaded) return { removed: false, appRunning: false };

  const { statePath, state } = loaded;
  const target = paths.toSorted().join('\n');
  const entries = Array.isArray(state.recent) ? state.recent : [];
  const kept = entries.filter(
    entry => typeof entry !== 'string' || resolveEntryPaths(entry).toSorted().join('\n') !== target,
  );
  if (kept.length === entries.length) return { removed: false, appRunning: isProcessRunning('winc') };

  state.recent = kept;
  const tempPath = `${statePath}.dbox.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(state, undefined, 2));
  fs.renameSync(tempPath, statePath);

  return { removed: true, appRunning: isProcessRunning('winc') };
};
