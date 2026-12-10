import type { ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioCompositionResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ data: undefined as unknown }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to: _to, ...rest }: { children: ReactNode; to: string }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock('@tanstack/react-query', () => ({ useIsMutating: () => 0 }));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: () => undefined }));
vi.mock('@client/app/hooks/data/studioCompositions', () => ({
  compositionErrorMessage: () => 'failed',
  studioCompositionKeys: { update: (id: string) => ['studioCompositions', 'update', id] },
  useStudioComposition: () => ({ isPending: false, isError: false, error: null, data: h.data }),
}));
vi.mock('../v2/StudioV2Frame', () => ({ default: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('./ProductionEditor', () => ({ default: () => <div data-testid="production-editor" /> }));
vi.mock('./ProductStoryView', () => ({ default: () => <div data-testid="product-story-view" /> }));
vi.mock('@client/app/hooks/data/sessions', () => ({ useGetSession: () => ({ data: undefined }) }));
vi.mock('./DirectChatPanel', () => ({ default: () => null }));
vi.mock('./ExportPanel', () => ({ ReadyToExportBanner: () => null }));
vi.mock('./useDirectedProductionRun', () => ({ useDirectedProductionRun: () => ({ isLocked: false }) }));
vi.mock('./useProductionActions', () => ({
  useProductionActions: () => ({ running: null, run: vi.fn(), creditsFor: () => null }),
}));
vi.mock('./useDirectRunProgress', () => ({
  useDirectRunProgress: () => ({
    executionId: null,
    isActive: false,
    progress: { steps: { assemble: { state: 'pending' } } },
  }),
}));

import ProductionEditorPage from './ProductionEditorPage';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const composition = (template: StudioCompositionResponse['template']) =>
  ({
    id: 'c'.repeat(24),
    title: 'Acme Notes launch',
    template,
    timeline: defaultStudioTimeline(template),
    shots: [],
    updatedAt: new Date(0).toISOString(),
  }) as unknown as StudioCompositionResponse;

describe('ProductionEditorPage', () => {
  it('opens a product_story read-only instead of the editor', () => {
    h.data = composition('product_story');
    render(<ProductionEditorPage compositionId={'c'.repeat(24)} />, { wrapper: TestWrapper });
    expect(screen.queryByTestId('production-editor')).toBeNull();
    expect(screen.getByTestId('product-story-view')).toBeInTheDocument();
  });

  it('opens any other template in the editor', () => {
    h.data = composition('ad_campaign');
    render(<ProductionEditorPage compositionId={'c'.repeat(24)} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('production-editor')).toBeInTheDocument();
  });
});
