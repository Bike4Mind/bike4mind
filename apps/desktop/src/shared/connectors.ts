/**
 * Managed connectors in Customize: services the account is linked to on the server. Main runs the
 * whole flow and pushes derived state; no token, code or authorization URL crosses the bridge.
 */

export type SlackConnectorStatus =
  | 'signed-out'
  | 'checking'
  | 'not-connected'
  | 'waiting'
  | 'connected'
  | 'needs-reconnect'
  /** Bike4Mind is not added to the Slack workspace the user picked, or no longer is. */
  | 'workspace-not-installed'
  /** This Bike4Mind server has no Slack app. */
  | 'not-set-up'
  /** The server is older than this flow. */
  | 'server-outdated';

export type SlackConnectorError =
  | 'cancelled'
  | 'timed-out'
  | 'already-linked'
  | 'workspace-not-installed'
  | 'failed'
  | 'check-failed'
  | 'disconnect-failed'
  /** Slack did not confirm ending the access, so the link was kept. */
  | 'disconnect-unconfirmed'
  /** The link was removed here although Slack did not confirm. */
  | 'removed-unconfirmed'
  | 'server-outdated'
  | 'too-many-tries';

export interface SlackConnectorState {
  status: SlackConnectorStatus;
  /** Why the last thing asked for did not happen; cleared by the next Connect. */
  error: SlackConnectorError | null;
  workspaceName: string | null;
  /** The `acme` of `acme.slack.com`. */
  workspaceDomain: string | null;
  displayName: string | null;
  /** ISO time the link was made. */
  connectedAt: string | null;
  tools: string[];
  /** The server holds a link, whether or not it works now, so there is one to disconnect. */
  linked: boolean;
}

export interface SlackConnectorApi {
  getState(): Promise<SlackConnectorState>;
  /** Asks the server again; the answer arrives through `onChanged`. */
  refresh(): Promise<void>;
  /** Opens Slack's approval page in the user's browser and waits for its answer. */
  connect(): Promise<void>;
  /** Opens the page of the connect in progress again. */
  reopen(): Promise<void>;
  /** Stops waiting. A link the server makes after this is taken back. */
  cancel(): Promise<void>;
  /** Resolves true once Slack ended the access and the link is gone. */
  disconnect(): Promise<boolean>;
  /** Removes the link even if Slack does not confirm ending the access. True once it is gone. */
  removeLink(): Promise<boolean>;
  onChanged(listener: (state: SlackConnectorState) => void): () => void;
}

export interface ConnectorsApi {
  slack: SlackConnectorApi;
}
