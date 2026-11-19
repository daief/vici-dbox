import { Icon } from '@vicinae/api';
import { KeroProjectsCommand } from '../components/kero-projects';
import { ISubCommandConfig } from '../i/command';

export const keroCommand: ISubCommandConfig = {
  id: 'kero',
  title: 'Kero',
  subtitle: 'Switch to a session of a kero project',
  icon: Icon.Terminal,
  component: KeroProjectsCommand,
};
