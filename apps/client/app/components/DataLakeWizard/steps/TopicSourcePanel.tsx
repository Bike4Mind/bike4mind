import { Box, Card, FormControl, FormHelperText, FormLabel, Stack, Textarea, Typography } from '@mui/joy';
import { RESEARCH_CONFIG_QUERY_MAX_CHARS } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import {
  LAKE_TOPIC_TEMPLATES,
  getLakeTopicTemplate,
  topicQueryIssue,
  topicUnlistedIssue,
} from '@client/app/components/datalake/lakeTopicTemplates';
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
  const template = getLakeTopicTemplate(topic.templateId);
  const queryIssue = topicQueryIssue(topic.query);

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
          <FormControl required error={!!queryIssue}>
            <FormLabel>What to look for</FormLabel>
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

          <SiteListsEditor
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
