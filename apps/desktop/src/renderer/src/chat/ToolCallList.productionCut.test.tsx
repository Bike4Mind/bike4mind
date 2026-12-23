// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import type { ChatToolCall } from '@shared/chat';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from './lazyPanel.testHelper';
import { ToolCallList } from './ToolCallList';
import { PRODUCTION_ASSEMBLE_TOOL_NAME } from './studio/productions/productionNavigation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./studio/productions/ProductionCutCard', () => ({
  ProductionCutCard: () => <div data-testid="production-cut-card-stub" />,
}));

function assemble(status: ChatToolCall['status']): ChatToolCall {
  return { id: 'call-1', name: PRODUCTION_ASSEMBLE_TOOL_NAME, input: {}, status };
}

describe('ToolCallList production cut card', () => {
  let root: Root | undefined;
  let container: HTMLElement | undefined;

  afterEach(async () => {
    const mounted = root;
    if (mounted) await act(() => mounted.unmount());
    container?.remove();
    root = undefined;
  });

  async function renderCall(call: ChatToolCall) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const mounted = root;
    await act(() => mounted.render(<ToolCallList calls={[call]} onRespond={() => undefined} />));
    return container;
  }

  it('renders the lazy card for a finished production_assemble call', async () => {
    const view = await renderCall(assemble('done'));
    expect(view.querySelector('[data-testid="production-cut-card-stub"]')).not.toBeNull();
  });

  it('does not load the card while the call is still running', async () => {
    const view = await renderCall(assemble('running'));
    expect(view.querySelector('[data-testid="production-cut-card-stub"]')).toBeNull();
  });
});
