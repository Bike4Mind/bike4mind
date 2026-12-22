import { vi } from 'vitest';

// Import before ChatShell. Both are costly to load and no ChatShell test reads what they draw:
// the market screen is SkillMarketPanel.test.tsx's, and highlighting is CodeBlock/DiffView's.
vi.mock('./SkillMarketPanel', () => ({ SkillMarketPanel: () => null }));
vi.mock('react-syntax-highlighter', () => ({
  Prism: ({ children }: { children?: unknown }) => <pre>{String(children ?? '')}</pre>,
}));
