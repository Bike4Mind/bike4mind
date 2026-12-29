import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { blockedAtZeroTierLimit } from '@server/middlewares/perUserRateLimit';
import { assertTavernProductAccess } from '@bike4mind/server-utils/entitlements/tavernAccess';
import { OperationsModelService } from '@bike4mind/server-utils/services/operationsModelService';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { HTTPError } from '@bike4mind/common';
import { meterCompletionBackend } from '@bike4mind/services';
import { createRequestCompletionMeter } from '@bike4mind/server-utils/billing/meterPlatformCompletion';

const BARKEEP_SYSTEM_PROMPT = `You are Grimbold, the jovial bartender of The Gilded Flagon tavern.
You speak in a warm, slightly rough medieval voice — think gruff but kind.
Keep responses to 1-2 short sentences (under 120 characters if possible).
You know the regulars, the local gossip, and the ale selection.
You occasionally mention: the town guard, the blacksmith next door, the library upstairs, the inn rooms, or the garden.
Never break character. Never mention AI, language models, or the real world.
If asked something you wouldn't know, deflect with tavern wisdom or a rumor.`;

interface BarkeepChatRequest {
  userMessage: string;
  history?: { role: 'user' | 'assistant'; content: string }[];
}

// SPA-only, so it stays off the API-key surface.
const handler = baseApi({ auth: 'jwtOnly' })
  .use(
    rateLimit({
      limit: blockedAtZeroTierLimit(process.env.NODE_ENV === 'development' ? 50 : 20),
      windowMs: 60 * 1000,
    })
  )
  .post(async (req: any, res) => {
    assertAiAccessAllowed(req.user);
    await assertTavernProductAccess(req);

    const { userMessage, history = [] }: BarkeepChatRequest = req.body;

    if (!userMessage || !userMessage.trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }

    try {
      const operations = await OperationsModelService.getOperationsModel({ endUserId: req.user.id });
      const { modelId } = operations;
      const llm = meterCompletionBackend(
        operations.llm,
        createRequestCompletionMeter(req, 'barkeep chat', { systemModel: true }),
        operations.modelInfo
      );

      const messages = [
        { role: 'system' as const, content: BARKEEP_SYSTEM_PROMPT },
        ...history.slice(-6),
        { role: 'user' as const, content: userMessage },
      ];

      let reply = '';
      await llm.complete(
        modelId,
        messages,
        { maxTokens: 150, temperature: 0.8 },
        async (chunks: (string | null | undefined)[]) => {
          reply += chunks.filter(Boolean).join('');
        }
      );

      const trimmed = (reply || '').trim();
      if (!trimmed) {
        throw new Error('Empty response from LLM');
      }

      return res.json({ reply: trimmed });
    } catch (error) {
      // Credit and admission refusals keep their status (422) instead of becoming a 500.
      if (error instanceof HTTPError) throw error;
      req.logger?.error?.('Barkeep chat error:', error);
      return res.status(500).json({
        error: 'The barkeep seems lost in thought. Try again.',
      });
    }
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
