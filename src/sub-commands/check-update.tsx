import { Action, ActionPanel, Detail, Icon, showToast, Toast } from '@vicinae/api';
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

function formatPublishedAt(publishedAt?: string): string {
  if (!publishedAt) return 'Unknown';
  const date = new Date(publishedAt);
  return Number.isNaN(date.getTime()) ? publishedAt : date.toLocaleString();
}

function renderDetail(result?: UpdateCheckResult, loading?: boolean): string {
  if (loading || !result) return 'Checking GitHub releases…';
  if (result.status === 'up-to-date') {
    return [
      `**Current version:** v${result.current}`,
      `**Latest version:** v${result.latest}`,
      `**Published:** ${formatPublishedAt(result.publishedAt)}`,
      '',
      'Up to date.',
    ].join('\n');
  }
  if (result.status === 'updated') {
    return [
      `**Current version:** v${result.from}`,
      `**Target version:** v${result.to}`,
      `**Published:** ${formatPublishedAt(result.publishedAt)}`,
      '',
      'Updated. Reopen Dbox to use the new version.',
    ].join('\n');
  }
  if (result.status === 'skipped') return result.reason;
  return `Update check failed: ${result.message}`;
}

function CheckUpdateCommand() {
  const { data, loading, run } = useRequest(checkForUpdate, { onSuccess: showResultToast });

  return (
    <Detail
      navigationTitle="Check Update"
      markdown={renderDetail(data, loading)}
      actions={
        <ActionPanel>
          <Action title="Check Again" icon={Icon.Download} onAction={() => run()} />
        </ActionPanel>
      }
    />
  );
}

export const checkUpdateCommand: ISubCommandConfig = {
  id: 'check-update',
  title: 'Check Update',
  subtitle: 'Check GitHub releases and install the latest version',
  icon: Icon.Download,
  component: CheckUpdateCommand,
};
