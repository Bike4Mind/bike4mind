import {
  Box,
  Card,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Option,
  Select,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import { RESEARCH_CONFIG_QUERY_MAX_CHARS, RESEARCH_FEED_URL_MAX_CHARS } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import {
  LAKE_TOPIC_TEMPLATES,
  getLakeTopicTemplate,
  topicFeedUrlIssue,
  topicQueryIssue,
  topicUnlistedIssue,
} from '@client/app/components/datalake/lakeTopicTemplates';
import { ImproveQueryButton } from '../research/ImproveQueryButton';
import { SiteListsEditor } from '../research/SiteListsEditor';
import type { SiteListKey } from '../research/siteListLabels';

const LIST_FIELD: Record<SiteListKey, 'trustedDomains' | 'reviewDomains' | 'blockedDomains'> = {
  trusted: 'trustedDomains',
  review: 'reviewDomains',
  blocked: 'blockedDomains',
};

/** The topic source's half of the source step: pick a template, then edit its query and site lists. */
export default function TopicSourcePanel() {
  const topic = useDataLakeWizardStore(s => s.topic);
  const setTopic = useDataLakeWizardStore(s => s.setTopic);
  const applyTopicTemplate = useDataLakeWizardStore(s => s.applyTopicTemplate);
  const lakeName = useDataLakeWizardStore(s => s.config.name);
  const lakeDescription = useDataLakeWizardStore(s => s.config.description);
  const template = getLakeTopicTemplate(topic.templateId);
  const queryIssue = topicQueryIssue(topic.query);
  const isFeed = topic.source === 'feed';
  const feedUrlIssue = topicFeedUrlIssue(topic.feedUrl);

  return (
    <Stack gap={2} data-testid="topic-source-panel">
      <Box>
        <Typography level="title-md">What should this lake keep up with?</Typography>
        <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
          Start from a template. You can change everything before the lake is created.
        </Typography>
      </Box>

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', md: 'repeat(4, 1fr)' },
          gap: 1.5,
        }}
      >
        {LAKE_TOPIC_TEMPLATES.map(t => {
          const selected = t.id === topic.templateId;
          return (
            <Card
              key={t.id}
              component="button"
              type="button"
              variant={selected ? 'soft' : 'outlined'}
              color={selected ? 'primary' : 'neutral'}
              aria-pressed={selected}
              data-testid={`topic-template-card-${t.id}`}
              onClick={() => applyTopicTemplate(t.id)}
              sx={{ textAlign: 'left', alignItems: 'flex-start', gap: 0.5, cursor: 'pointer' }}
            >
              <Typography level="title-sm">{t.title}</Typography>
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                {t.description}
              </Typography>
            </Card>
          );
        })}
      </Box>

      {template && !template.research && (
        <Typography level="body-sm" data-testid="topic-start-empty-note">
          The lake is created with no files and no research. Add either one later from its settings.
        </Typography>
      )}

      {template?.research && (
        <>
          <FormControl>
            <FormLabel>Source</FormLabel>
            <Select
              value={topic.source}
              onChange={(_e, value) => value && setTopic({ source: value })}
              slotProps={{ button: { 'data-testid': 'topic-source-type-select' } }}
            >
              <Option value="search">Web search</Option>
              <Option value="feed">Feed</Option>
            </Select>
          </FormControl>

          {isFeed && (
            <FormControl required error={!!feedUrlIssue}>
              <FormLabel>Feed address</FormLabel>
              <Input
                value={topic.feedUrl}
                onChange={e => setTopic({ feedUrl: e.target.value })}
                placeholder="https://example.com/feed.xml"
                slotProps={{
                  input: { 'data-testid': 'topic-feed-url-input', maxLength: RESEARCH_FEED_URL_MAX_CHARS },
                }}
              />
              <FormHelperText data-testid="topic-feed-url-help">
                {feedUrlIssue ?? 'An RSS or Atom feed. Each run looks only at items it has not seen before.'}
              </FormHelperText>
            </FormControl>
          )}

          <FormControl required error={!!queryIssue}>
            <FormLabel>{isFeed ? 'Topic' : 'What to look for'}</FormLabel>
            <Textarea
              minRows={2}
              maxRows={4}
              value={topic.query}
              onChange={e => setTopic({ query: e.target.value })}
              slotProps={{
                textarea: { 'data-testid': 'topic-query-input', maxLength: RESEARCH_CONFIG_QUERY_MAX_CHARS },
              }}
            />
            {queryIssue && <FormHelperText data-testid="topic-query-issue">{queryIssue}</FormHelperText>}
            <FormHelperText data-testid="topic-query-counter">
              {`${topic.query.length}/${RESEARCH_CONFIG_QUERY_MAX_CHARS}`}
            </FormHelperText>
          </FormControl>
          {!isFeed && (
            <ImproveQueryButton
              testIdPrefix="topic-query"
              lakeName={lakeName}
              lakeDescription={lakeDescription}
              query={topic.query}
              onUse={value => setTopic({ query: value.slice(0, RESEARCH_CONFIG_QUERY_MAX_CHARS) })}
            />
          )}

          <SiteListsEditor
            assist={isFeed ? undefined : { lakeName, lakeDescription, query: topic.query }}
            lists={{ trusted: topic.trustedDomains, review: topic.reviewDomains, blocked: topic.blockedDomains }}
            onListChange={(key, values) => setTopic({ [LIST_FIELD[key]]: values })}
            unlistedSources={topic.unlistedSources}
            onUnlistedSourcesChange={value => setTopic({ unlistedSources: value })}
            unlistedError={topicUnlistedIssue(topic)}
            autoAdmitTrusted={topic.autoAdmitTrusted}
            onAutoAdmitTrustedChange={value => setTopic({ autoAdmitTrusted: value })}
          />
        </>
      )}
    </Stack>
  );
}
