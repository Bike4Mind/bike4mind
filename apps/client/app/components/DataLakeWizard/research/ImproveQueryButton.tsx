import React, { useState } from 'react';
import { Box, Button, FormHelperText, Stack, Typography } from '@mui/joy';

import { researchAssistErrorText, useImproveResearchQuery } from '@client/app/hooks/data/dataLakes';
import type { ImproveQueryResult } from '@client/app/hooks/data/dataLakes';

interface ImproveQueryButtonProps {
  /** Test id stem: the button is `${testIdPrefix}-improve-btn`. */
  testIdPrefix: string;
  lakeName: string;
  lakeDescription?: string;
  query: string;
  onUse: (query: string) => void;
}

/** Asks the model for a better query and shows it beside the original. Nothing changes until Use. */
export const ImproveQueryButton: React.FC<ImproveQueryButtonProps> = ({
  testIdPrefix,
  lakeName,
  lakeDescription,
  query,
  onUse,
}) => {
  const improve = useImproveResearchQuery();
  const [result, setResult] = useState<ImproveQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);

  const run = () => {
    setResult(null);
    setError(null);
    setEmpty(false);
    improve.mutate(
      { name: lakeName, description: lakeDescription, query: query.trim() },
      {
        onSuccess: data => (data.query ? setResult(data) : setEmpty(true)),
        onError: err => setError(researchAssistErrorText(err)),
      }
    );
  };

  return (
    <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
      <Button
        size="sm"
        variant="plain"
        loading={improve.isPending}
        disabled={!query.trim() || improve.isPending}
        onClick={run}
        data-testid={`${testIdPrefix}-improve-btn`}
      >
        Improve
      </Button>
      {error && (
        <FormHelperText data-testid={`${testIdPrefix}-improve-error`} sx={{ color: 'danger.plainColor' }}>
          {error}
        </FormHelperText>
      )}
      {empty && (
        <FormHelperText data-testid={`${testIdPrefix}-improve-empty`}>No improvement to suggest.</FormHelperText>
      )}
      {result?.query && (
        <Box
          data-testid={`${testIdPrefix}-improve-result`}
          sx={{ width: '100%', p: 1.5, borderRadius: 'sm', border: '1px solid', borderColor: 'divider' }}
        >
          <Stack spacing={1}>
            <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
              Suggested
            </Typography>
            <Typography level="body-sm" data-testid={`${testIdPrefix}-improve-suggestion`}>
              {result.query}
            </Typography>
            {result.reason && (
              <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                {result.reason}
              </Typography>
            )}
            <Stack direction="row" spacing={1}>
              <Button
                size="sm"
                onClick={() => {
                  onUse(result.query as string);
                  setResult(null);
                }}
                data-testid={`${testIdPrefix}-improve-use-btn`}
              >
                Use
              </Button>
              <Button
                size="sm"
                variant="plain"
                color="neutral"
                onClick={() => setResult(null)}
                data-testid={`${testIdPrefix}-improve-dismiss-btn`}
              >
                Dismiss
              </Button>
            </Stack>
          </Stack>
        </Box>
      )}
    </Stack>
  );
};
