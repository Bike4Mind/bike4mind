import { useCallback } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  DEFAULT_STATUS_VIEW,
  STATUS_COMPONENT_PARAM,
  STATUS_INCIDENT_PARAM,
  STATUS_PAGE_SEARCH_PARSERS,
  STATUS_VIEW_PARAM,
  type StatusPageSearch,
  type StatusView,
} from './statusPageSearch';

type SearchRecord = Record<string, unknown>;

/** The view, the open incident and the open component, owned by the URL. Defaults are written as undefined. */
export function useStatusPageUrlState() {
  const search = useSearch({ strict: false }) as SearchRecord;
  const navigate = useNavigate();
  const view = STATUS_PAGE_SEARCH_PARSERS[STATUS_VIEW_PARAM](search[STATUS_VIEW_PARAM]) ?? DEFAULT_STATUS_VIEW;
  const incidentId = STATUS_PAGE_SEARCH_PARSERS[STATUS_INCIDENT_PARAM](search[STATUS_INCIDENT_PARAM]);
  const componentSlug = STATUS_PAGE_SEARCH_PARSERS[STATUS_COMPONENT_PARAM](search[STATUS_COMPONENT_PARAM]);

  const write = useCallback(
    (patch: StatusPageSearch) => {
      void navigate({
        to: '/admin',
        search: (previous: SearchRecord) => ({ ...previous, ...patch }),
        replace: true,
      });
    },
    [navigate]
  );

  const setView = useCallback(
    (next: StatusView) =>
      write({
        [STATUS_VIEW_PARAM]: next === DEFAULT_STATUS_VIEW ? undefined : next,
        [STATUS_INCIDENT_PARAM]: undefined,
        [STATUS_COMPONENT_PARAM]: undefined,
      }),
    [write]
  );
  const openIncident = useCallback(
    (id: string | undefined) =>
      write(
        id ? { [STATUS_VIEW_PARAM]: 'incidents', [STATUS_INCIDENT_PARAM]: id } : { [STATUS_INCIDENT_PARAM]: undefined }
      ),
    [write]
  );
  const openComponent = useCallback((slug: string | undefined) => write({ [STATUS_COMPONENT_PARAM]: slug }), [write]);

  return { view, incidentId, componentSlug, setView, openIncident, openComponent };
}
