import { ResourcePage } from '@/pages/ResourcePage';
import { useTeams } from '@/services';
import CodeSourcesPanel from './components/CodeSourcesPanel';

export function CodePage() {
  const { activeTeamId } = useTeams();
  return (
    <ResourcePage>
      <CodeSourcesPanel key={activeTeamId ?? '__none__'} teamId={activeTeamId} />
    </ResourcePage>
  );
}
