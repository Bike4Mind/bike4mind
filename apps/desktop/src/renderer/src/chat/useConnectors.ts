import { useEffect, useState } from 'react';
import type { SlackConnectorState } from '@shared/connectors';

const CHECKING: SlackConnectorState = {
  status: 'checking',
  error: null,
  workspaceName: null,
  workspaceDomain: null,
  displayName: null,
  connectedAt: null,
  tools: [],
  linked: false,
};

/**
 * The managed connectors, kept live. Main owns the flow and pushes every change; what this adds is
 * asking the server again when the screen opens and each time the window gets focus.
 */
export function useConnectors(): { slack: SlackConnectorState } {
  const [slack, setSlack] = useState(CHECKING);

  useEffect(() => {
    const bridge = window.b4m.connectors.slack;
    const refresh = () => void bridge.refresh();
    const unsubscribe = bridge.onChanged(setSlack);
    void bridge.getState().then(setSlack);
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', refresh);
    };
  }, []);

  return { slack };
}
