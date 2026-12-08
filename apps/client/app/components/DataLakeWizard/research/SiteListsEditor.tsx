import React, { useState } from 'react';
import {
  Box,
  Button,
  Chip,
  FormControl,
  FormHelperText,
  Option,
  Select,
  Stack,
  Switch,
  Tooltip,
  Typography,
} from '@mui/joy';
import { normalizeDomainEntry, RESEARCH_DOMAIN_LIST_MAX } from '@bike4mind/common';
import type { ResearchUnlistedSources } from '@bike4mind/common';

import { ChipListInput } from '../../common/ChipListInput';
import { researchAssistErrorText, useSuggestResearchSites } from '@client/app/hooks/data/dataLakes';
import type { SuggestedSite } from '@client/app/hooks/data/dataLakes';
import { SITE_LIST_KEYS, SITE_LIST_LABELS } from './siteListLabels';
import type { SiteListKey } from './siteListLabels';

interface SiteListsEditorProps {
  lists: Record<SiteListKey, string[]>;
  onListChange: (key: SiteListKey, values: string[]) => void;
  unlistedSources: ResearchUnlistedSources;
  onUnlistedSourcesChange: (value: ResearchUnlistedSources) => void;
  unlistedError?: string;
  autoAdmitTrusted: boolean;
  onAutoAdmitTrustedChange: (value: boolean) => void;
  autoAdmitDetails?: React.ReactNode;
  readOnly?: boolean;
  /** Context for AI site suggestions. Leave out to hide Suggest sites (feed configs). */
  assist?: { lakeName: string; lakeDescription?: string; query: string };
}

const TRUSTED_HELP =
  'Subdomains included. List only sites whose content you control or vouch for, never hosts where anyone can publish.';

const LIST_HELP: Record<SiteListKey, string> = {
  trusted: TRUSTED_HELP,
  review: 'Subdomains included. Results from these sites wait for your decision.',
  blocked: 'Subdomains included. Wins over every other setting.',
};

const REJECTED_SITE_MESSAGE = 'Enter a site name like example.com.';

// Joy marks endDecorator aria-hidden, so the same text must also name the input.
const AUTO_ADMIT_LABEL = 'Add trusted results automatically';

const normalizeSite = (raw: string): string | null => normalizeDomainEntry(raw) || null;

/** Research filters on the host alone, so a pasted page or section URL silently widens to the whole site. */
export const sitePathNotice = (raw: string, entry: string): string | null => {
  const path = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/?#]*/, '');
  return /[^/]/.test(path) ? `Sites are matched by name only, so ${raw} was added as ${entry}.` : null;
};

export const SiteListsEditor: React.FC<SiteListsEditorProps> = ({
  lists,
  onListChange,
  unlistedSources,
  onUnlistedSourcesChange,
  unlistedError,
  autoAdmitTrusted,
  onAutoAdmitTrustedChange,
  autoAdmitDetails,
  readOnly = false,
  assist,
}) => {
  const hasTrusted = lists.trusted.length > 0;
  const suggest = useSuggestResearchSites();
  const [suggestions, setSuggestions] = useState<SuggestedSite[]>([]);
  const [suggestError, setSuggestError] = useState<string | null>(null);
  const [suggestedEmpty, setSuggestedEmpty] = useState(false);

  const runSuggest = () => {
    if (!assist) return;
    setSuggestError(null);
    setSuggestedEmpty(false);
    suggest.mutate(
      { name: assist.lakeName, description: assist.lakeDescription, query: assist.query.trim(), lists },
      {
        onSuccess: sites => {
          setSuggestions(sites);
          setSuggestedEmpty(sites.length === 0);
        },
        onError: err => setSuggestError(researchAssistErrorText(err)),
      }
    );
  };

  const addSuggestion = (host: string) => {
    onListChange('review', [...lists.review, host]);
    setSuggestions(prev => prev.filter(site => site.host !== host));
  };

  const listed = new Set([...lists.trusted, ...lists.review, ...lists.blocked]);
  const visibleSuggestions = suggestions.filter(site => !listed.has(site.host));
  const reviewFull = lists.review.length >= RESEARCH_DOMAIN_LIST_MAX;

  return (
    <Stack spacing={1.5} data-testid="datalake-research-sites-group">
      <Typography level="title-sm">Which sites to use</Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(3, 1fr)' }, gap: 2 }}>
        {SITE_LIST_KEYS.map(key => {
          const { title, color, Icon } = SITE_LIST_LABELS[key];
          return (
            <Stack key={key} spacing={1} sx={{ minWidth: 0 }} data-testid={`research-sites-${key}-column`}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Icon fontSize="small" sx={{ color: `${color}.plainColor` }} />
                <Typography level="title-sm">{title}</Typography>
              </Stack>
              <ChipListInput
                testId={`research-sites-${key}`}
                placeholder="example.com"
                values={lists[key]}
                onChange={values => onListChange(key, values)}
                normalize={normalizeSite}
                rejectedMessage={REJECTED_SITE_MESSAGE}
                adjustedMessage={sitePathNotice}
                color={color}
                readOnly={readOnly}
                helper={LIST_HELP[key]}
                ariaLabel={title}
              />
            </Stack>
          );
        })}
      </Box>
      {assist && !readOnly && (
        <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
          <Button
            size="sm"
            variant="soft"
            loading={suggest.isPending}
            disabled={suggest.isPending || !assist.query.trim()}
            onClick={runSuggest}
            data-testid="research-sites-suggest-btn"
          >
            Suggest sites
          </Button>
          {suggestError && (
            <FormHelperText data-testid="research-sites-suggest-error" sx={{ color: 'danger.plainColor' }}>
              {suggestError}
            </FormHelperText>
          )}
          {suggestedEmpty && (
            <FormHelperText data-testid="research-sites-suggest-empty">No new sites to suggest.</FormHelperText>
          )}
          {visibleSuggestions.length > 0 && reviewFull && (
            <FormHelperText data-testid="research-sites-suggest-full">
              Ask me first is full. Remove a site to add more.
            </FormHelperText>
          )}
          {visibleSuggestions.length > 0 && !reviewFull && (
            <Stack spacing={0.5}>
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                Click a site to add it to Ask me first.
              </Typography>
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                {visibleSuggestions.map(site => (
                  <Tooltip key={site.host} title={site.reason || site.host}>
                    <Chip
                      variant="outlined"
                      color="neutral"
                      onClick={() => addSuggestion(site.host)}
                      slotProps={{
                        action: {
                          'aria-label': `Add ${site.host} to Ask me first`,
                          'data-testid': `research-sites-suggestion-${site.host}`,
                        },
                      }}
                    >
                      {`+ ${site.host}`}
                    </Chip>
                  </Tooltip>
                ))}
              </Box>
            </Stack>
          )}
        </Stack>
      )}
      <FormControl size="sm" data-testid="datalake-research-auto-admit-group">
        <Switch
          checked={autoAdmitTrusted && hasTrusted}
          disabled={readOnly || !hasTrusted}
          onChange={e => onAutoAdmitTrustedChange(e.target.checked)}
          endDecorator={AUTO_ADMIT_LABEL}
          slotProps={{
            input: { 'aria-label': AUTO_ADMIT_LABEL, 'data-testid': 'datalake-research-auto-admit-toggle' },
          }}
        />
        {!hasTrusted && (
          <FormHelperText data-testid="datalake-research-auto-admit-disabled-reason">
            Add a site to Always use to turn this on.
          </FormHelperText>
        )}
        {autoAdmitDetails}
      </FormControl>
      <FormControl size="sm" error={!!unlistedError}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}>
          <Typography level="body-sm">Sites not on any list:</Typography>
          <Select
            size="sm"
            value={unlistedSources}
            disabled={readOnly}
            onChange={(_e, value) => onUnlistedSourcesChange(value ?? 'review')}
            slotProps={{
              button: { 'aria-label': 'Sites not on any list', 'data-testid': 'research-sites-unlisted-select' },
            }}
          >
            <Option value="review">Ask me first</Option>
            <Option value="drop">Skip</Option>
          </Select>
        </Stack>
        {unlistedError && (
          <FormHelperText data-testid="datalake-research-unlisted-error">{unlistedError}</FormHelperText>
        )}
      </FormControl>
    </Stack>
  );
};
