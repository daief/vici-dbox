import { Icon } from '@vicinae/api';
import { ISubCommandConfig } from '../i/command';
import { ProjectsCommand } from '../components/projects';

export const projectsCommand: ISubCommandConfig = {
  id: 'projects',
  title: 'Projects',
  subtitle: 'Open in Zed, Winc, VSCode or Kero',
  icon: Icon.Layers,
  component: ProjectsCommand,
};
