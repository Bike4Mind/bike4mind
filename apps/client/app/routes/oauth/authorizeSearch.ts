import { optionalStringSearchValue } from '@client/app/utils/optionalStringSearchValue';

export type OAuthAuthorizeSearch = {
  client_id?: string;
  redirect_uri?: string;
  response_type?: string;
  scope?: string;
  state?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  nonce?: string;
  /** RFC 8707 audience; an MCP connector's sign-in is refused without it. */
  resource?: string;
};

const KEYS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'nonce',
  'resource',
] as const satisfies readonly (keyof OAuthAuthorizeSearch)[];

/** Search validator for /oauth/authorize. A parameter missing here never reaches the page or POST /api/oauth/code. */
export function parseOAuthAuthorizeSearch(search: Record<string, unknown>): OAuthAuthorizeSearch {
  return Object.fromEntries(KEYS.map(key => [key, optionalStringSearchValue(search[key])]));
}
