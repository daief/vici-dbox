import {
  Action,
  ActionPanel,
  closeMainWindow,
  Color,
  Icon,
  List,
  showToast,
  Toast,
  useNavigation,
} from '@vicinae/api';
import { useMemoizedFn, useRequest } from 'ahooks';
import {
  activateKeroApp,
  focusKeroSession,
  loadKeroProjects,
  newKeroProjectSession,
  useFuse,
  type IKeroProject,
  type IKeroSession,
} from '../cmn';

type KeroProject = IKeroProject & { sessions: IKeroSession[] };

const statusColor: Record<IKeroSession['status'], Color> = {
  working: Color.Blue,
  waiting: Color.Orange,
  error: Color.Red,
  idle: Color.Green,
  exited: Color.SecondaryText,
};

const switchToKero = async (action: () => Promise<unknown>, failureTitle: string) => {
  try {
    await action();
    await closeMainWindow();
    await activateKeroApp();
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title: failureTitle,
      message: error instanceof Error ? error.message : String(error),
    });
  }
};

function KeroSessionList({ project }: { project: KeroProject }) {
  const fuse = useFuse(project.sessions, { keys: ['title'], maxResults: 100 });

  return (
    <List
      navigationTitle={project.name}
      searchBarPlaceholder="Search session..."
      searchText={fuse.query}
      onSearchTextChange={fuse.search}
    >
      {fuse.results.map(session => (
        <List.Item
          key={session.id}
          title={session.title}
          subtitle={session.id}
          icon={Icon.Terminal}
          accessories={[{ tag: { value: session.status, color: statusColor[session.status] } }]}
          actions={
            <ActionPanel>
              <Action
                title="Focus Session"
                icon={Icon.ArrowRight}
                onAction={() => switchToKero(() => focusKeroSession(session.id), 'Cannot focus session')}
              />
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}

export function KeroProjectsCommand() {
  const { data: projects = [], loading, error } = useRequest(loadKeroProjects);
  const { push } = useNavigation();
  const fuse = useFuse(projects, { keys: ['name', 'dir'], maxResults: 100 });

  const selectProject = useMemoizedFn((project: KeroProject) => {
    if (project.sessions.length > 1) {
      push(<KeroSessionList project={project} />);
      return;
    }
    if (project.sessions.length === 1) {
      switchToKero(() => focusKeroSession(project.sessions[0].id), 'Cannot focus session');
      return;
    }
    switchToKero(() => newKeroProjectSession(project.id), 'Cannot start session');
  });

  if (error) {
    return (
      <List>
        <List.EmptyView icon={Icon.Warning} title="kero is unavailable" description={error.message} />
      </List>
    );
  }

  return (
    <List
      isLoading={loading}
      searchBarPlaceholder="Search kero project..."
      searchText={fuse.query}
      onSearchTextChange={fuse.search}
    >
      {fuse.results.map(project => {
        const latestSession = project.sessions[0];
        return (
          <List.Item
            key={project.id}
            title={project.name}
            subtitle={project.dir}
            icon={Icon.Terminal}
            accessories={[
              ...(latestSession
                ? [{ tag: { value: latestSession.status, color: statusColor[latestSession.status] } }]
                : []),
              ...(project.sessions.length > 1
                ? [{ tag: { value: `${project.sessions.length} sessions`, color: Color.SecondaryText } }]
                : []),
            ]}
            actions={
              <ActionPanel>
                <Action
                  title={
                    project.sessions.length === 0
                      ? 'New Session'
                      : project.sessions.length > 1
                        ? 'Choose Session'
                        : 'Focus Session'
                  }
                  icon={Icon.ArrowRight}
                  onAction={() => selectProject(project)}
                />
                <Action.ShowInFinder title="Show In Finder" path={project.dir} />
              </ActionPanel>
            }
          />
        );
      })}
      {!loading && !fuse.results.length && <List.EmptyView title="No kero project" />}
    </List>
  );
}
