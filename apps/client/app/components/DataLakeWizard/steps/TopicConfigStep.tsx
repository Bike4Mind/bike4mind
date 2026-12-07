import { useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Option,
  Radio,
  RadioGroup,
  Select,
  Stack,
  Tooltip,
  Typography,
} from '@mui/joy';
import {
  isCadenceAllowedForSource,
  RESEARCH_PRESET_IDS,
  RESEARCH_SCHEDULE_CADENCES,
  submittedTagPrefix,
  tagPrefixIssue,
} from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useDuplicatePrefixLake } from '@client/app/hooks/data/dataLakes';
import { useWizardIdentityPreview } from '@client/app/hooks/data/useWizardIdentityPreview';
import { useWizardLakeSlug } from '@client/app/components/DataLakeWizard/useWizardLakeSlug';
import {
  SEARCH_CADENCE_FLOOR_NOTE,
  TOPIC_CADENCE_LABEL,
  TOPIC_DEPTH_LABEL,
  TOPIC_RESEARCH_SOURCE,
  getLakeTopicTemplate,
  topicSummaryLine,
} from '@client/app/components/datalake/lakeTopicTemplates';

export const DRAFT_SCHEDULE_NOTICE = 'Scheduled runs start when the lake goes live.';

interface TopicConfigStepProps {
  onRetry: () => void;
  onDone: () => void;
}

/** The topic source's Configure step: schedule, depth, live or draft, and the create's progress. */
export default function TopicConfigStep({ onRetry, onDone }: TopicConfigStepProps) {
  const config = useDataLakeWizardStore(s => s.config);
  const setTagPrefix = useDataLakeWizardStore(s => s.setTagPrefix);
  const adoptAutoTagPrefix = useDataLakeWizardStore(s => s.adoptAutoTagPrefix);
  const topic = useDataLakeWizardStore(s => s.topic);
  const setTopic = useDataLakeWizardStore(s => s.setTopic);
  const progress = useDataLakeWizardStore(s => s.topicProgress);
  const closeManager = useDataLakeWizardStore(s => s.closeManager);
  const navigate = useNavigate();
  const template = getLakeTopicTemplate(topic.templateId);
  const research = template?.research ?? null;
  const lakeExists = !!progress.lakeId;
  const slug = useWizardLakeSlug();
  // Once the lake exists it holds its own prefix, so the collision checks would only flag it against itself.
  const duplicatePrefixLake = useDuplicatePrefixLake(submittedTagPrefix(config.tagPrefix), lakeExists);
  const { isAutoPrefix, suggestedTagPrefix, heldTypedPrefix } = useWizardIdentityPreview(!lakeExists);
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    if (!lakeExists && isAutoPrefix && suggestedTagPrefix && suggestedTagPrefix !== config.tagPrefix) {
      adoptAutoTagPrefix(suggestedTagPrefix);
    }
  }, [lakeExists, isAutoPrefix, suggestedTagPrefix, config.tagPrefix, adoptAutoTagPrefix]);

  const prefixIssue =
    tagPrefixIssue(config.tagPrefix, duplicatePrefixLake) ??
    (heldTypedPrefix ? `This prefix is held by another lake. Try "${suggestedTagPrefix}".` : null);
  // A prefix problem must never hide behind a closed disclosure, or the create button is disabled for no visible reason.
  const showMore = moreOpen || !!prefixIssue;
  // A created lake opens on its page. The id is read before onDone resets the wizard and clears it.
  const handleDone = () => {
    const { lakeId } = progress;
    onDone();
    if (!lakeId) return;
    closeManager();
    navigate({ to: '/lakes/$lakeId', params: { lakeId }, search: { tab: 'new' } });
  };
  const busy = progress.status === 'running';
  const locked = busy || progress.status === 'complete';

  return (
    <Box data-testid="wizard-topic-config-step" sx={{ flex: 1, p: 3, overflow: 'auto' }}>
      <Stack gap={2.5}>
        <Box>
          <Typography level="title-md" data-testid="topic-config-name">
            {config.name.trim()}
          </Typography>
          <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
            Slug: <code>{slug || '...'}</code>
          </Typography>
        </Box>

        {research && (
          <Stack direction={{ xs: 'column', sm: 'row' }} gap={2}>
            <FormControl sx={{ minWidth: 200 }}>
              <FormLabel>Schedule</FormLabel>
              <Select
                value={topic.cadence}
                disabled={locked || !!progress.configId}
                onChange={(_e, value) => value && setTopic({ cadence: value })}
                slotProps={{ button: { 'data-testid': 'topic-cadence-select' } }}
              >
                {RESEARCH_SCHEDULE_CADENCES.map(cadence => {
                  const blocked = !isCadenceAllowedForSource(TOPIC_RESEARCH_SOURCE, cadence);
                  return (
                    <Option
                      key={cadence}
                      value={cadence}
                      disabled={blocked}
                      data-testid={`topic-cadence-option-${cadence}`}
                    >
                      {blocked ? (
                        <Tooltip title={SEARCH_CADENCE_FLOOR_NOTE} placement="right">
                          <Box component="span" sx={{ display: 'block', width: '100%', pointerEvents: 'auto' }}>
                            {TOPIC_CADENCE_LABEL[cadence]}
                          </Box>
                        </Tooltip>
                      ) : (
                        TOPIC_CADENCE_LABEL[cadence]
                      )}
                    </Option>
                  );
                })}
              </Select>
            </FormControl>
            <FormControl sx={{ minWidth: 200 }}>
              <FormLabel>Depth</FormLabel>
              <Select
                value={topic.presetId}
                disabled={locked || !!progress.configId}
                onChange={(_e, value) => value && setTopic({ presetId: value })}
                slotProps={{ button: { 'data-testid': 'topic-depth-select' } }}
              >
                {RESEARCH_PRESET_IDS.map(id => (
                  <Option key={id} value={id}>
                    {TOPIC_DEPTH_LABEL[id]}
                  </Option>
                ))}
              </Select>
            </FormControl>
          </Stack>
        )}

        <FormControl>
          <FormLabel>When it is created</FormLabel>
          <RadioGroup
            value={topic.goLive ? 'live' : 'draft'}
            onChange={e => setTopic({ goLive: e.target.value === 'live' })}
          >
            <Radio
              value="live"
              label="Create live lake"
              disabled={locked || lakeExists}
              slotProps={{ input: { 'data-testid': 'topic-golive-live-radio' } }}
            />
            <Radio
              value="draft"
              label="Create as draft (it grounds nothing until you take it live)"
              disabled={locked || lakeExists}
              slotProps={{ input: { 'data-testid': 'topic-golive-draft-radio' } }}
            />
          </RadioGroup>
        </FormControl>

        <Box data-testid="topic-create-summary">
          {research ? (
            <Typography level="body-sm" data-testid="topic-create-summary-line">
              {topicSummaryLine(topic)}
            </Typography>
          ) : (
            <Typography level="body-sm">An empty lake with no research.</Typography>
          )}
          {research &&
            !(progress.lakeStatus ? progress.lakeStatus === 'active' : topic.goLive) &&
            topic.cadence !== 'off' && (
              <Typography level="body-sm" color="warning" data-testid="topic-draft-schedule-notice">
                {DRAFT_SCHEDULE_NOTICE}
              </Typography>
            )}
        </Box>

        <Box>
          <Button
            variant="plain"
            color="neutral"
            size="sm"
            data-testid="topic-more-options-btn"
            aria-expanded={showMore}
            onClick={() => setMoreOpen(open => !open)}
            sx={{ px: 0 }}
          >
            More options
          </Button>
          {showMore && (
            <FormControl required error={!!prefixIssue} sx={{ mt: 1 }}>
              <FormLabel>Tag Prefix</FormLabel>
              <Input
                data-testid="config-tag-prefix-input"
                value={config.tagPrefix}
                disabled={lakeExists || locked}
                onChange={e => setTagPrefix(e.target.value)}
                onBlur={e => {
                  const v = e.target.value.trim();
                  if (v && !v.endsWith(':')) setTagPrefix(v + ':');
                }}
                sx={{ fontFamily: 'monospace' }}
              />
              <FormHelperText data-testid="datalake-config-tagprefix-help">
                {prefixIssue ?? 'Generated from the name. Tags on this lake start with it.'}
              </FormHelperText>
            </FormControl>
          )}
        </Box>

        {progress.status === 'error' && progress.errorMessage && (
          <Alert
            color="danger"
            variant="soft"
            data-testid="topic-create-error"
            endDecorator={
              <Button size="sm" color="danger" variant="solid" onClick={onRetry} data-testid="topic-create-retry-btn">
                Retry
              </Button>
            }
          >
            {progress.errorMessage}
          </Alert>
        )}

        {progress.status === 'complete' && (
          <Alert
            color="success"
            variant="soft"
            data-testid="topic-create-complete"
            endDecorator={
              <Button
                size="sm"
                color="success"
                variant="solid"
                onClick={handleDone}
                data-testid="topic-create-done-btn"
              >
                Done
              </Button>
            }
          >
            {research
              ? 'Lake created and the first research run has started. Results land in its review queue.'
              : 'Lake created.'}
          </Alert>
        )}
      </Stack>
    </Box>
  );
}
