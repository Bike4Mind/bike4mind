import { baseApi } from '@server/middlewares/baseApi';
import { getRawBody, PayloadTooLargeError } from '@server/integrations/github/webhookUtils';
import { getComposioConfig } from '@bike4mind/server-utils/integrations/composio/composioConfig';
import {
  parseComposioEvent,
  verifyComposioWebhook,
} from '@bike4mind/server-utils/integrations/composio/composioWebhook';

export const config = {
  api: {
    bodyParser: false,
  },
};

const header = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/**
 * POST /api/integrations/composio/webhook
 *
 * Signature-verified receiver for Composio events. Connection state is read live from Composio
 * on every status, tool listing and tool call, so events are only logged.
 */
const handler = baseApi({ auth: false }).post(async (req, res) => {
  const composio = await getComposioConfig();
  if (!composio?.webhookSecret) return res.status(404).json({ error: 'Not found' });

  let rawBody: string;
  try {
    rawBody = (await getRawBody(req)).toString('utf8');
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return res.status(413).json({ error: 'Payload too large' });
    throw error;
  }

  const verified = verifyComposioWebhook({
    id: header(req.headers['webhook-id']),
    timestamp: header(req.headers['webhook-timestamp']),
    signature: header(req.headers['webhook-signature']),
    rawBody,
    secret: composio.webhookSecret,
  });
  if (!verified) {
    req.logger.warn('Composio webhook signature rejected');
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const event = parseComposioEvent(rawBody);
  if (!event) return res.status(400).json({ error: 'Invalid payload' });

  if (event.type === 'composio.connected_account.activated' || event.type === 'composio.connected_account.expired') {
    req.logger.info('Composio connected account event', {
      type: event.type,
      connectedAccountId: event.connectedAccountId,
      toolkit: event.toolkit,
      status: event.status,
    });
  }
  return res.status(200).json({ received: true });
});

export default handler;
