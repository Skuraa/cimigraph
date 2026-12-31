import { KnowledgeImpact } from './components/KnowledgeImpact';
import { KnowledgeGraphExplorer } from './components/KnowledgeGraphExplorer';
import { KnowledgeBaseConsole } from './components/KnowledgeBaseConsole';

export default function App() {
  const view = new URLSearchParams(window.location.search).get('view');
  if (view === 'impact') return <KnowledgeImpact />;
  if (view === 'graph') return <KnowledgeGraphExplorer />;
  return <KnowledgeBaseConsole />;
}
