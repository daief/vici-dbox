import {
  Action,
  ActionPanel,
  Alert,
  closeMainWindow,
  Color,
  confirmAlert,
  getApplications,
  Icon,
  List,
  open,
  showToast,
  Toast,
} from '@vicinae/api';
import { useMemoizedFn, useRequest } from 'ahooks';
import { execFile, spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { useMemo, useState } from 'react';
import { promisify } from 'util';
import { uniq } from 'es-toolkit';
import {
  activateKeroApp,
  getWorkspaceFolders,
  loadCodeProjects,
  loadWincRecentProjects,
  loadZedRecentProjects,
  openKeroProject,
  removeWincRecentProject,
  removeZedRecentProject,
  useFuse,
  useRecentItems,
} from '../cmn';

const execFileAsync = promisify(execFile);
const RecentProjectsKey = 'projects/recent-projects';

type ProjectSource = 'dir' | 'winc' | 'zed' | 'recent';

/** 目录在前，历史来源在后；同类内按名称排序。 */
const sourceRank: Record<ProjectSource, number> = { dir: 0, winc: 1, zed: 2, recent: 3 };

interface ProjectItem {
  name: string;
  /** 一个项目可以包含多个根目录（Zed 多根 workspace）。 */
  paths: string[];
  isWorkspace: boolean;
  source: ProjectSource;
  isRecent: boolean;
  /** 名称之外的搜索字段：所有根路径。 */
  searchText: string;
}

interface StoredProject {
  name: string;
  paths: string[];
}

/** 项目身份是根目录集合而非首根路径：多根 workspace 与独立项目可能共用首根。 */
const getIdentity = (paths: string[]) => paths.toSorted().join('\n');

/** 每条路径单独加引号，多个用空格连接，方便直接粘进终端。 */
const quotePaths = (paths: string[]) => paths.map(target => `"${target}"`).join(' ');

const isWindows = process.platform === 'win32';

/** 经 cmd.exe 传参时，路径里的空格必须由调用方加引号。 */
const quoteTarget = (target: string) => `"${target.replace(/"/g, '""')}"`;

/**
 * winc 的项目名只由项目文件名决定（`display_name(file)`，项目文件里没有项目名的字段），
 * 因此文件名取各目录名用 ` + ` 连接；过长时截断。
 */
const wincProjectName = (paths: string[]) => {
  const chars = Array.from(paths.map(target => basename(target)).join(' + '));
  return chars.length > 120 ? `${chars.slice(0, 117).join('')}...` : chars.join('');
};

/** 已有项目文件是否列着同一组目录（winc 可能已把路径改写成相对路径）。 */
const listsSameFolders = (file: string, paths: string[]) => {
  if (!existsSync(file)) return false;
  try {
    const { folders } = JSON.parse(readFileSync(file, 'utf8')) as { folders?: { path?: string }[] };
    const listed = (folders ?? []).map(folder => resolve(dirname(file), folder.path ?? ''));
    return listed.length === paths.length && listed.every((path, index) => path === resolve(paths[index]));
  } catch {
    return false;
  }
};

/**
 * 把多目录写成一个临时 .winc-project 并返回其路径：winc 一次只能开一个目录，
 * 项目文件里的第一项是打开的目录、其余是附加目录，同一窗口多根只能靠它。
 * 同名文件已属于另一组目录时加序号，重复打开同一组目录复用同一个文件。
 */
const writeWincProject = (paths: string[]) => {
  const dir = join(tmpdir(), 'dbox-winc');
  mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify({ folders: paths.map(path => ({ path })) }, undefined, 4)}\n`;
  const name = wincProjectName(paths);
  for (let index = 1; ; index += 1) {
    const file = join(dir, `${name}${index === 1 ? '' : ` (${index})`}.winc-project`);
    if (existsSync(file) && !listsSameFolders(file, paths)) continue;
    writeFileSync(file, content);
    return file;
  }
};

/**
 * 用 winc 打开一个目录或项目文件，返回失败说明（成功时 undefined）。
 * stdio 必须 ignore：winc 会继承管道句柄，捕获输出会让等待阻塞到编辑器关闭。
 */
const launchWinc = (target: string) => {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const child = spawn('winc', isWindows ? [quoteTarget(target)] : [target], {
    shell: isWindows,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', error => resolve(error.message));
  child.on('exit', code => resolve(code ? `winc 退出码 ${code}，检查 PATH 里是否有 winc` : undefined));
  child.unref();
  return promise;
};

export function ProjectsCommand() {
  const { data: codeProjects = [], loading: isLoading } = useRequest(loadCodeProjects);
  const {
    items: recentProjects,
    addItem: addRecentProject,
    removeItem: removeRecentProject,
    isIniting: isRecentProjectsIniting,
  } = useRecentItems<StoredProject>(RecentProjectsKey, project => getIdentity(project.paths));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  /** 已删除的历史项：内存里先隐藏，磁盘上的历史由各来源自己删除。 */
  const [hiddenHistory, setHiddenHistory] = useState<Set<string>>(() => new Set());

  const sourceItems = useMemo<ProjectItem[]>(() => {
    const wincItems = loadWincRecentProjects().map<ProjectItem>(project => ({
      name: project.name,
      paths: project.paths,
      isWorkspace: false,
      source: 'winc',
      isRecent: false,
      searchText: project.paths.join(' '),
    }));
    const zedItems = loadZedRecentProjects().map<ProjectItem>(project => {
      const paths = [project.path, ...project.extraPaths];
      return {
        name: project.name,
        paths,
        isWorkspace: false,
        source: 'zed',
        isRecent: false,
        searchText: paths.join(' '),
      };
    });
    const dirItems = codeProjects.map<ProjectItem>(project => ({
      name: project.name,
      paths: [project.path],
      isWorkspace: project.isWorkspace,
      source: 'dir',
      isRecent: false,
      searchText: project.path,
    }));

    return [...wincItems, ...zedItems, ...dirItems];
  }, [codeProjects]);

  // 等目录扫描和最近记录都就绪后再一次性渲染，避免后到的目录项把焦点挤到下方。
  const allProjects = useMemo(() => {
    if (isLoading || isRecentProjectsIniting) return [];

    const sourceByIdentity = new Map(sourceItems.map(item => [getIdentity(item.paths), item] as const));
    const recentItems = recentProjects
      .map<ProjectItem>(stored => {
        const current = sourceByIdentity.get(getIdentity(stored.paths));
        return current
          ? { ...current, isRecent: true }
          : {
              name: stored.name,
              paths: stored.paths,
              isWorkspace: false,
              source: 'recent',
              isRecent: true,
              searchText: stored.paths.join(' '),
            };
      })
      .filter(item => !hiddenHistory.has(`${item.source}|${getIdentity(item.paths)}`));

    const seenIdentities = new Set(recentItems.map(item => getIdentity(item.paths)));
    const rest = sourceItems
      .filter(item => {
        const identity = getIdentity(item.paths);
        if (hiddenHistory.has(`${item.source}|${identity}`)) return false;
        if (seenIdentities.has(identity)) return false;
        seenIdentities.add(identity);
        return true;
      })
      .toSorted((a, b) =>
        a.source === b.source ? a.name.localeCompare(b.name) : sourceRank[a.source] - sourceRank[b.source],
      );

    return [...recentItems, ...rest];
  }, [isLoading, isRecentProjectsIniting, recentProjects, sourceItems, hiddenHistory]);

  const itemsByIdentity = useMemo(
    () => new Map(allProjects.map(item => [getIdentity(item.paths), item])),
    [allProjects],
  );
  const selectedItems = useMemo(
    () => [...selectedIds].flatMap(identity => itemsByIdentity.get(identity) ?? []),
    [itemsByIdentity, selectedIds],
  );
  const selectedPaths = useMemo(() => uniq(selectedItems.flatMap(item => item.paths)), [selectedItems]);

  const toggleSelection = useMemoizedFn((identity: string) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (next.has(identity)) {
        next.delete(identity);
      } else {
        next.add(identity);
      }
      return next;
    });
  });

  const recordRecent = useMemoizedFn((items: ProjectItem[]) => {
    const paths = uniq(items.flatMap(item => item.paths));
    if (!paths.length) return;
    addRecentProject({ name: items.length === 1 ? items[0].name : `Composite (${items.length})`, paths });
  });

  /** 删 winc / zed 自己的历史；dbox 的最近记录也一起清，避免删掉后又被它顶回来。 */
  const deleteHistoryEntry = useMemoizedFn(async (project: ProjectItem) => {
    const { source } = project;
    if (source !== 'winc' && source !== 'zed') return;

    const confirmed = await confirmAlert({
      title: 'Delete History Entry',
      message: `${project.name}\n${project.paths.join(', ')}`,
      primaryAction: { title: 'Delete', style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;

    const { removed, appRunning } =
      source === 'winc' ? removeWincRecentProject(project.paths) : removeZedRecentProject(project.paths);
    if (!removed) {
      await showToast({ style: Toast.Style.Failure, title: 'Cannot delete history entry' });
      return;
    }

    const identity = getIdentity(project.paths);
    removeRecentProject(identity);
    setHiddenHistory(previous => new Set(previous).add(`${source}|${identity}`));
    await showToast({
      style: Toast.Style.Success,
      title: 'Deleted history entry',
      message: appRunning ? `${source === 'winc' ? 'Winc' : 'Zed'} is running and may restore it.` : undefined,
    });
  });

  const resolveOpenPaths = useMemoizedFn(async (items: ProjectItem[]) => {
    const paths: string[] = [];
    for (const item of items) {
      if (item.isWorkspace) {
        paths.push(...(await getWorkspaceFolders(item.paths[0]).catch(() => [])));
      } else {
        paths.push(...item.paths);
      }
    }
    return uniq(paths);
  });

  const openInZed = useMemoizedFn(async (items: ProjectItem[]) => {
    const targets = await resolveOpenPaths(items);
    if (!targets.length) return;

    recordRecent(items);
    setSelectedIds(new Set());

    if (items.length === 1 && !items[0].isWorkspace && targets.length === 1) {
      // 单目录优先走系统关联。
      const applications = await getApplications(targets[0]).catch(() => []);
      const targetApplication = applications.find(candidate => candidate.name.toLowerCase() === 'zed');
      await open(targets[0], targetApplication);
      return;
    }

    await execFileAsync('zed', targets);
  });

  const openInWinc = useMemoizedFn(async (items: ProjectItem[]) => {
    const targets = await resolveOpenPaths(items);
    if (!targets.length) return;

    recordRecent(items);
    setSelectedIds(new Set());

    const failure = await launchWinc(targets.length === 1 ? targets[0] : writeWincProject(targets));
    if (!failure) return;
    await showToast({ style: Toast.Style.Failure, title: 'Cannot open in Winc', message: failure });
  });

  const copyPaths = useMemoizedFn((items: ProjectItem[]) => {
    recordRecent(items);
    setSelectedIds(new Set());
  });

  const openInKero = useMemoizedFn(async (project: ProjectItem) => {
    try {
      await openKeroProject(project.paths[0]);
      recordRecent([project]);
      await closeMainWindow();
      await activateKeroApp();
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: 'Cannot open in Kero',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

  const openInVscode = useMemoizedFn(async (project: ProjectItem) => {
    const applications = await getApplications(project.paths[0]).catch(() => []);
    const targetApplication = applications.find(candidate => candidate.name.toLowerCase() === 'visual studio code');
    await open(project.paths[0], targetApplication);
    recordRecent([project]);
  });

  const fuse = useFuse(allProjects, { keys: ['name', 'searchText'], maxResults: 200 });
  const projects = fuse.results;

  const compositeItem = selectedItems.length ? (
    <List.Item
      key="__composite__"
      title={`Composite (${selectedItems.length})`}
      subtitle={selectedPaths.join(', ')}
      icon={Icon.Layers}
      actions={
        <ActionPanel>
          <Action title="Open In Winc" icon={Icon.AppWindow} onAction={() => openInWinc(selectedItems)} />
          <Action title="Open In Zed" icon={Icon.ArrowRight} onAction={() => openInZed(selectedItems)} />
          <Action.CopyToClipboard
            title="Copy Paths"
            content={quotePaths(selectedPaths)}
            onCopy={() => copyPaths(selectedItems)}
          />
          <Action
            title="Clear Selection"
            icon={Icon.Xmark}
            style="destructive"
            onAction={() => setSelectedIds(new Set())}
          />
        </ActionPanel>
      }
    />
  ) : null;

  const renderProjectItem = (project: ProjectItem) => {
    const identity = getIdentity(project.paths);
    const isSelected = selectedIds.has(identity);

    return (
      <List.Item
        key={identity}
        title={`${project.isWorkspace ? '[📂] ' : ''}${project.name}`}
        subtitle={project.paths.join(', ')}
        icon={project.source === 'zed' || project.source === 'winc' ? Icon.Clock : Icon.Folder}
        keywords={[project.source]}
        accessories={[
          ...(project.source === 'dir'
            ? [{ tag: { value: 'Dir', color: Color.Green } }]
            : project.source === 'zed'
              ? [{ tag: { value: 'Zed History', color: Color.Blue } }]
              : project.source === 'winc'
                ? [{ tag: { value: 'Winc History', color: Color.Purple } }]
                : []),
          ...(project.isRecent ? [{ icon: Icon.Clock, tooltip: 'Recently opened' }] : []),
          ...(isSelected ? [{ icon: Icon.CheckCircle, tooltip: 'Selected' }] : []),
        ]}
        actions={
          <ActionPanel>
            <Action title="Open In Winc" icon={Icon.AppWindow} onAction={() => openInWinc([project])} />
            <Action title="Open In Zed" icon={Icon.ArrowRight} onAction={() => openInZed([project])} />
            {project.paths.length === 1 && !project.isWorkspace ? (
              <Action title="Open In Kero" icon={Icon.Terminal} onAction={() => openInKero(project)} />
            ) : null}
            {project.paths.length === 1 ? (
              <Action title="Open In VSCode" icon={Icon.Vscode} onAction={() => openInVscode(project)} />
            ) : null}
            <Action.CopyToClipboard
              title="Copy Path"
              content={quotePaths(project.paths)}
              onCopy={() => copyPaths([project])}
            />
            {project.source === 'zed' || project.source === 'winc' ? (
              <Action
                title="Delete History Entry"
                icon={Icon.Trash}
                style="destructive"
                onAction={() => deleteHistoryEntry(project)}
              />
            ) : null}
            <Action
              title={isSelected ? 'Deselect' : 'Select'}
              icon={isSelected ? Icon.CheckCircle : Icon.Plus}
              shortcut={{ modifiers: ['ctrl'], key: 'return' }}
              onAction={() => toggleSelection(identity)}
            />
            <Action.ShowInFinder
              title="Show In Finder"
              path={project.paths[0]}
              shortcut={{ modifiers: ['cmd'], key: 'f' }}
            />
          </ActionPanel>
        }
      />
    );
  };

  return (
    <List
      isLoading={isLoading || isRecentProjectsIniting}
      navigationTitle="Projects"
      searchBarPlaceholder="Search project..."
      searchText={fuse.query}
      onSearchTextChange={fuse.search}
    >
      {compositeItem}
      {projects.length ? (
        projects.map(renderProjectItem)
      ) : isLoading || isRecentProjectsIniting ? null : (
        <List.EmptyView title="No projects found" />
      )}
    </List>
  );
}
