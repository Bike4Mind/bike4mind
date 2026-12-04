import { PUBLIC_INCIDENT_ID_PATTERN, PUBLIC_SLUG_PATTERN } from '@bike4mind/common/status';
import { oneOf } from '../adminSearchValues';

/** The Status page tab's `/admin` search params; pure and React-free so the router can import it eagerly. */

export const STATUS_VIEW_PARAM = 'statusView';
export const STATUS_INCIDENT_PARAM = 'statusIncident';
export const STATUS_COMPONENT_PARAM = 'statusComponent';

export const STATUS_PAGE_TAB_PARAMS = [STATUS_VIEW_PARAM, STATUS_INCIDENT_PARAM, STATUS_COMPONENT_PARAM] as const;

export const STATUS_VIEWS = ['components', 'incidents', 'preview', 'log'] as const;
export type StatusView = (typeof STATUS_VIEWS)[number];
export const DEFAULT_STATUS_VIEW: StatusView = 'components';

export type StatusPageSearch = {
  [STATUS_VIEW_PARAM]?: StatusView;
  [STATUS_INCIDENT_PARAM]?: string;
  [STATUS_COMPONENT_PARAM]?: string;
};

const matching = (pattern: RegExp) => (value: unknown) =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;

/** Per-key coercion for the route's `validateSearch`; anything invalid becomes undefined. */
export const STATUS_PAGE_SEARCH_PARSERS: {
  readonly [K in keyof StatusPageSearch]-?: (value: unknown) => StatusPageSearch[K];
} = {
  [STATUS_VIEW_PARAM]: oneOf(STATUS_VIEWS),
  [STATUS_INCIDENT_PARAM]: matching(PUBLIC_INCIDENT_ID_PATTERN),
  [STATUS_COMPONENT_PARAM]: matching(PUBLIC_SLUG_PATTERN),
};
