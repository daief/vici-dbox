import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isLiveProject, isProcessRunning, type IRemoveHistoryResult } from './utils';

/**
 * Zed 把最近项目存在本地 SQLite 里（`<user-data-dir>/db/0-<channel>/db.sqlite` 的 `workspaces` 表），
 * CLI 没有导出历史的接口，只能读库。
 *
 * 参考：
 * - https://zed.dev/docs/troubleshooting#startup-and-workspace-issues
 * - crates/workspace/src/persistence.rs `recent_workspaces_query` / `recent_project_workspaces_ungrouped`
 * - crates/util/src/path_list.rs `PathList::deserialize`
 */

/** Zed 的发布渠道决定库目录名，按使用频率排序。 */
const ZED_CHANNELS = ['0-stable', '0-preview', '0-nightly', '0-dev'];

const getZedDataDir = () => {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    return localAppData ? path.join(localAppData, 'Zed') : null;
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Zed');
  }

  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'zed');
};

const getZedDbFile = () => {
  const dataDir = getZedDataDir();
  if (!dataDir) return null;

  const dbRoot = path.join(dataDir, 'db');
  return ZED_CHANNELS.map(channel => path.join(dbRoot, channel, 'db.sqlite')).find(file => fs.existsSync(file)) ?? null;
};

export interface IZedRecentProject {
  name: string;
  path: string;
  /** Zed 里一个 workspace 可以有多个根目录，除 path 外的其余根。 */
  extraPaths: string[];
}

interface IZedWorkspaceRow {
  paths: string;
  paths_order: string;
}

interface IZedWorkspaceSchema {
  pathsColumn: string;
  orderColumn: string;
  remoteColumn: string;
  separator: string;
}

/** 表结构随 Zed 版本变化：新版把根目录存在逗号分隔的 local_paths_array，旧版是换行分隔的 paths。 */
const getWorkspaceSchema = (db: DatabaseSync): IZedWorkspaceSchema | null => {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(workspaces)').all() as unknown as { name: string }[]).map(column => column.name),
  );
  const pathsColumn = columns.has('paths') ? 'paths' : 'local_paths_array';
  if (!columns.has(pathsColumn)) return null;

  return {
    pathsColumn,
    orderColumn: columns.has('paths_order')
      ? 'paths_order'
      : columns.has('local_paths_order_array')
        ? 'local_paths_order_array'
        : 'NULL',
    // 远端项目没有本地路径：旧库记 remote_connection_id，新库记 ssh_project_id。
    remoteColumn: columns.has('remote_connection_id')
      ? 'remote_connection_id'
      : columns.has('ssh_project_id')
        ? 'ssh_project_id'
        : 'NULL',
    separator: pathsColumn === 'paths' ? '\n' : ',',
  };
};

/** 与 PathList::deserialize 一致：paths 已按字典序存储，order 记录原始顺序。 */
const decodePaths = (row: IZedWorkspaceRow, separator: string) => {
  const sortedPaths = (row.paths || '').split(separator).filter(Boolean);
  const order = (row.paths_order || '')
    .split(',')
    .map(Number)
    .filter((value): value is number => Number.isInteger(value));

  if (order.length !== sortedPaths.length) {
    return sortedPaths.toSorted();
  }

  return sortedPaths
    .map((target, index) => ({ order: order[index], target }))
    .toSorted((a, b) => a.order - b.order)
    .map(entry => entry.target);
};

/** 读取 Zed 自身的最近项目列表；任何一步失败都返回空列表，不影响原有功能。 */
export const loadZedRecentProjects = (): IZedRecentProject[] => {
  const dbFile = getZedDbFile();
  if (!dbFile) return [];

  let rows: IZedWorkspaceRow[];
  let separator = '\n';
  try {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const schema = getWorkspaceSchema(db);
      if (!schema) return [];

      separator = schema.separator;
      rows = db
        .prepare(
          `SELECT ${schema.pathsColumn} AS paths, ${schema.orderColumn} AS paths_order
           FROM workspaces
           WHERE ${schema.pathsColumn} IS NOT NULL AND ${schema.remoteColumn} IS NULL
           ORDER BY timestamp DESC`,
        )
        .all() as unknown as IZedWorkspaceRow[];
    } finally {
      db.close();
    }
  } catch {
    return [];
  }

  const workspaces = rows.map(row => decodePaths(row, separator));

  const seenWorkspace = new Set<string>();
  const projects: IZedRecentProject[] = [];

  for (const paths of workspaces) {
    if (!isLiveProject(paths)) continue;

    // Zed 按 workspace 的根目录集合去重，保留时间戳最新的那条。
    const key = paths.toSorted().join('\n');
    if (seenWorkspace.has(key)) continue;
    seenWorkspace.add(key);

    projects.push({
      name: paths.map(target => path.basename(target)).join(', '),
      path: paths[0],
      extraPaths: paths.slice(1),
    });
  }

  return projects;
};

/**
 * 删除这些根目录对应的历史：Zed 按根目录集合展示最近项目，同集合的多条记录要一起删，
 * 否则较旧的一条会顶上来。删 `workspaces` 行会级联清掉该窗口的 panes/editors 等会话数据。
 */
export const removeZedRecentProject = (paths: string[]): IRemoveHistoryResult => {
  const dbFile = getZedDbFile();
  const appRunning = isProcessRunning('zed');
  if (!dbFile) return { removed: false, appRunning };

  const target = paths.toSorted().join('\n');
  let db: DatabaseSync | undefined;

  try {
    db = new DatabaseSync(dbFile);
    db.exec('PRAGMA busy_timeout = 2000');
    const schema = getWorkspaceSchema(db);
    if (!schema) return { removed: false, appRunning };

    const rows = db
      .prepare(
        `SELECT workspace_id AS id, ${schema.pathsColumn} AS paths, ${schema.orderColumn} AS paths_order
         FROM workspaces
         WHERE ${schema.pathsColumn} IS NOT NULL AND ${schema.remoteColumn} IS NULL`,
      )
      .all() as unknown as (IZedWorkspaceRow & { id: number })[];
    const ids = rows
      .filter(row => decodePaths(row, schema.separator).toSorted().join('\n') === target)
      .map(row => row.id);
    if (!ids.length) return { removed: false, appRunning };

    db.exec('BEGIN IMMEDIATE');
    try {
      const remove = db.prepare('DELETE FROM workspaces WHERE workspace_id = ?');
      for (const id of ids) remove.run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return { removed: true, appRunning };
  } catch {
    return { removed: false, appRunning };
  } finally {
    db?.close();
  }
};
