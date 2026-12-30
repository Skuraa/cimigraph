import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App from './App';

vi.mock('./components/KnowledgeBaseConsole', () => ({ KnowledgeBaseConsole: () => <h1>Console</h1> }));
vi.mock('./components/KnowledgeImpact', () => ({ KnowledgeImpact: () => <h1>Impact</h1> }));
vi.mock('./components/KnowledgeGraphExplorer', () => ({ KnowledgeGraphExplorer: () => <h1>Graph</h1> }));

afterEach(() => {
  cleanup();
  history.replaceState({}, '', '/');
});

it.each([
  ['/', 'Console'],
  ['/?view=kb', 'Console'],
  ['/?view=unknown', 'Console'],
  ['/?view=graph', 'Graph'],
  ['/?view=impact', 'Impact'],
])('opens the enterprise page at %s', (url, heading) => {
  history.replaceState({}, '', url);
  render(<App />);
  expect(screen.getByRole('heading').textContent).toBe(heading);
});
