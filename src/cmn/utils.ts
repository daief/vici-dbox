import { exec, execFileSync } from 'child_process';
import * as fs from 'fs';
import { promisify } from 'util';

export const execAsync = promisify(exec);

/** 路径全部存在、且至少一个是目录，才算一个可打开的项目。 */
export const isLiveProject = (paths: string[]) =>
  paths.length > 0 &&
  paths.every(target => fs.existsSync(target)) &&
  paths.some(target => {
    try {
      return fs.statSync(target).isDirectory();
    } catch {
      return false;
    }
  });

export interface IRemoveHistoryResult {
  removed: boolean;
  /** 应用还在运行：它内存里的状态可能把删掉的历史写回去。 */
  appRunning: boolean;
}

/** 按可执行文件名（不含 .exe）判断应用是否在运行。 */
export const isProcessRunning = (name: string) => {
  try {
    if (process.platform === 'win32') {
      const output = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}.exe`, '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      return output.toLowerCase().includes(`${name}.exe`);
    }

    execFileSync('pgrep', ['-x', name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
