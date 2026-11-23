import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface IKeroProject {
  id: string;
  name: string;
  dir: string;
}

export interface IKeroSession {
  id: string;
  title: string;
  status: 'idle' | 'working' | 'waiting' | 'error' | 'exited';
  project: string;
  /** 最近活动时间戳，用于选出项目的当前会话。 */
  activity: number;
}

const keroJson = async <T>(args: string[]): Promise<T> => {
  const { stdout } = await execFileAsync('kero', [...args, '--json']);
  return JSON.parse(stdout) as T;
};

/** 项目带会话，有会话处于 working/waiting 的算活跃。 */
const isActive = (sessions: IKeroSession[]) =>
  sessions.some(session => session.status === 'working' || session.status === 'waiting');

/** 每个项目带上它自己的会话（最近的在前），活跃项目置顶。 */
export const loadKeroProjects = async () => {
  const [projects, sessions] = await Promise.all([
    keroJson<IKeroProject[]>(['projects']),
    keroJson<IKeroSession[]>(['ls']),
  ]);

  // 有会话在跑的项目置顶，其余按最近活动倒序，没有会话的留在 kero 侧边栏顺序。
  return projects
    .map(project => ({
      ...project,
      sessions: sessions.filter(session => session.project === project.id).toSorted((a, b) => b.activity - a.activity),
    }))
    .toSorted((a, b) => {
      const activeDiff = Number(isActive(b.sessions)) - Number(isActive(a.sessions));
      return activeDiff || (b.sessions[0]?.activity ?? 0) - (a.sessions[0]?.activity ?? 0);
    });
};

export const focusKeroSession = (sessionId: string) => execFileAsync('kero', ['focus', sessionId]);

/** 在项目里开一个会话，并让应用显示它。 */
export const newKeroProjectSession = (projectId: string) => execFileAsync('kero', ['new', '-p', projectId, '-f']);

const normalizeDir = (dir: string) => {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * 跳转到目录对应的 kero 项目：有会话就聚焦最近的，没有会话就在项目里开一个。
 * 目录还不是 kero 项目时，`kero new -d` 会按目录自动注册项目。
 */
export const openKeroProject = async (dir: string) => {
  const target = normalizeDir(dir);
  const project = (await loadKeroProjects()).find(candidate => normalizeDir(candidate.dir) === target);

  if (!project) {
    await execFileAsync('kero', ['new', '-d', dir, '-f']);
    return;
  }

  const latestSession = project.sessions[0];
  if (latestSession) {
    await focusKeroSession(latestSession.id);
  } else {
    await newKeroProjectSession(project.id);
  }
};

/** 切换只在应用内生效，系统层面另外把 kero 的窗口提到前台。 */
export const activateKeroApp = async () => {
  if (process.platform === 'win32') {
    const script = [
      '$p = Get-Process Kero -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
      'if ($p) { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) }',
    ].join('; ');
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
    }).catch(() => {});
  } else if (process.platform === 'darwin') {
    await execFileAsync('osascript', ['-e', 'tell application "Kero" to activate']).catch(() => {});
  }
};
