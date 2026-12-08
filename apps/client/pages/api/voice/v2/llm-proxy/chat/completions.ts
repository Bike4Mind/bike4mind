// Voice v2 LLM proxy - OpenAI Chat Completions-compatible streaming endpoint.
//
// Path mirrors ElevenLabs Conversational AI's Custom LLM URL convention:
// the agent's "Server URL" is configured to <host>/api/voice/v2/llm-proxy,
// and ElevenLabs appends "/chat/completions" when making the actual request,
// so the file lives at that suffix. The turn itself is server/voice/llmProxyTurn.ts.
import { checkBlockedIP } from '@server/middlewares/checkBlockedIP';
import { baseApi } from '@server/middlewares/baseApi';
import { handleVoiceLlmProxyTurn, type VoiceTurnResponse } from '@server/voice/llmProxyTurn';

export const config = {
  api: {
    externalResolver: true,
    bodyParser: { sizeLimit: '256kb' },
  },
};

// Anonymous by design (the voice session token is the auth), so it opts into the network block itself.
const ipGatedApi = baseApi({ auth: false }).use(checkBlockedIP({ surface: 'app' }));

// Cloud stages route this path to the ChatCompletion service instead (infra/chatCompletion.ts);
// this route serves it where that service is not publicly routed (self-host, `sst dev`).
const handler = ipGatedApi.post((req, res) =>
  handleVoiceLlmProxyTurn({
    body: req.body,
    res: res as unknown as VoiceTurnResponse,
    logger: req.logger,
    requestId: req.requestId,
  })
);

export default handler;
