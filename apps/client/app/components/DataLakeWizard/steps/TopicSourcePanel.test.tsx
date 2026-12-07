import type { ReactNode } from 'react';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { RESEARCH_CONFIG_QUERY_MAX_CHARS } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { LAKE_TOPIC_TEMPLATES } from '@client/app/components/datalake/lakeTopicTemplates';
import TopicSourcePanel from './TopicSourcePanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const renderPanel = () =>
  render(
    <TestWrapper>
      <TopicSourcePanel />
    </TestWrapper>
  );

const chipsOf = (key: string) => {
  const box = screen.queryByTestId(`research-sites-${key}-chips`);
  return box
    ? within(box)
        .queryAllByText(/\./)
        .map(el => el.textContent)
    : [];
};

describe('TopicSourcePanel', () => {
  beforeEach(() => {
    const store = useDataLakeWizardStore.getState();
    store.openWizard();
    store.setCreateSource('topic');
  });

  afterEach(() => {
    useDataLakeWizardStore.getState().resetWizard();
  });

  it('asks what the lake should keep up with and offers every template', () => {
    renderPanel();
    expect(screen.getByText('What should this lake keep up with?')).toBeInTheDocument();
    for (const t of LAKE_TOPIC_TEMPLATES) {
      expect(screen.getByTestId(`topic-template-card-${t.id}`)).toBeInTheDocument();
    }
  });

  it.each(LAKE_TOPIC_TEMPLATES.filter(t => t.research).map(t => [t.id, t] as const))(
    '%s fills the query and the three lists',
    (id, template) => {
      renderPanel();
      fireEvent.click(screen.getByTestId(`topic-template-card-${id}`));

      const research = template.research!;
      expect(screen.getByTestId('topic-query-input')).toHaveValue(research.query);
      expect(chipsOf('trusted')).toEqual(research.trustedDomains);
      expect(chipsOf('review')).toEqual(research.reviewDomains);
      expect(chipsOf('blocked')).toEqual(research.blockedDomains);

      const { topic, config } = useDataLakeWizardStore.getState();
      expect(topic).toMatchObject({
        templateId: id,
        query: research.query,
        trustedDomains: research.trustedDomains,
        reviewDomains: research.reviewDomains,
        blockedDomains: research.blockedDomains,
        unlistedSources: research.unlistedSources,
        cadence: research.cadence,
        presetId: research.presetId,
      });
      expect(config.name).toBe(template.title);
    }
  );

  it('Start empty shows no query or site lists', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-startEmpty'));
    expect(screen.getByTestId('topic-start-empty-note')).toBeInTheDocument();
    expect(screen.queryByTestId('topic-query-input')).toBeNull();
    expect(screen.queryByTestId('datalake-research-sites-group')).toBeNull();
  });

  it('keeps a name the user typed when a template is picked', () => {
    useDataLakeWizardStore.getState().setConfig({ name: 'My watch list' });
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    expect(useDataLakeWizardStore.getState().config.name).toBe('My watch list');
  });

  it('flags a query whose placeholder was not replaced', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-competitorNews'));
    expect(screen.getByTestId('topic-query-issue')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('topic-query-input'), { target: { value: 'Launches from Example Corp' } });
    expect(screen.queryByTestId('topic-query-issue')).toBeNull();
  });

  it('caps the query at the research limit and shows a counter', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    const query = useDataLakeWizardStore.getState().topic.query;
    expect(screen.getByTestId('topic-query-input')).toHaveAttribute(
      'maxlength',
      String(RESEARCH_CONFIG_QUERY_MAX_CHARS)
    );
    expect(screen.getByTestId('topic-query-counter').textContent).toBe(
      `${query.length}/${RESEARCH_CONFIG_QUERY_MAX_CHARS}`
    );
  });

  it('offers Search and Feed, and shows the feed address only for Feed', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    expect(screen.getByTestId('topic-source-type-select')).toBeInTheDocument();
    expect(screen.queryByTestId('topic-feed-url-input')).toBeNull();

    act(() => useDataLakeWizardStore.getState().setTopic({ source: 'feed' }));
    expect(screen.getByTestId('topic-feed-url-input')).toBeInTheDocument();
  });

  it('stores the feed address and flags one that is not http(s)', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('topic-template-card-aiLabReleases'));
    act(() => useDataLakeWizardStore.getState().setTopic({ source: 'feed' }));

    fireEvent.change(screen.getByTestId('topic-feed-url-input'), { target: { value: 'not a url' } });
    expect(useDataLakeWizardStore.getState().topic.feedUrl).toBe('not a url');
    expect(screen.getByTestId('topic-feed-url-help').textContent).toMatch(/http:\/\/ or https:\/\//);

    fireEvent.change(screen.getByTestId('topic-feed-url-input'), { target: { value: 'https://example.com/feed.xml' } });
    expect(screen.getByTestId('topic-feed-url-help').textContent).not.toMatch(/Enter a full address/);
  });

  it('starts a fresh session on Search with no feed address', () => {
    act(() => useDataLakeWizardStore.getState().setTopic({ source: 'feed', feedUrl: 'https://example.com/feed.xml' }));
    useDataLakeWizardStore.getState().resetWizard();
    expect(useDataLakeWizardStore.getState().topic).toMatchObject({ source: 'search', feedUrl: '' });
  });
});
