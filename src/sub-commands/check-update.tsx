import { Action, ActionPanel, Icon, List, showToast, Toast } from '@vicinae/api';
import { useRequest } from 'ahooks';
import { checkForUpdate, UpdateCheckResult } from '../cmn/updater';
import { ISubCommandConfig } from '../i/command';

function showResultToast(result: UpdateCheckResult) {
  if (result.status === 'updated') {
    void showToast({
      style: Toast.Style.Success,
      title: `Updated to v${result.to}`,
      message: 'Reopen Dbox to use the new version',
    });
  } else if (result.status === 'up-to-date') {
    void showToast({ style: Toast.Style.Success, title: 'Dbox is up to date', message: `v${result.current}` });
  } else if (result.status === 'skipped') {
    void showToast({ style: Toast.Style.Failure, title: 'Update unavailable', message: result.reason });
  } else {
    void showToast({ style: Toast.Style.Failure, title: 'Update check failed', message: result.message });
  }
}

function describeResult(result?: UpdateCheckResult, loading?: boolean): string {
  if (loading || !result) return 'Checking GitHub releases…';
  switch (result.status) {
    case 'updated':
      return `Updated v${result.from} → v${result.to} · Reopen Dbox to apply`;
    case 'up-to-date':
      return `v${result.current} · Up to date`;
    case 'skipped':
      return result.reason;
    case 'failed':
      return result.message;
  }
}

function CheckUpdateCommand() {
  const { data, loading, run } = useRequest(checkForUpdate, { onSuccess: showResultToast });

  return (
    <List isLoading={loading} navigationTitle="Check Update">
      <List.Item
        title="Check for Updates"
        subtitle={describeResult(data, loading)}
        icon={Icon.Download}
        actions={
          <ActionPanel>
            <Action title="Check Again" icon={Icon.Download} onAction={() => run()} />
          </ActionPanel>
        }
      />
    </List>
  );
}

export const checkUpdateCommand: ISubCommandConfig = {
  id: 'check-update',
  title: 'Check Update',
  subtitle: 'Check GitHub releases and install the latest version',
  icon: Icon.Download,
  component: CheckUpdateCommand,
};
