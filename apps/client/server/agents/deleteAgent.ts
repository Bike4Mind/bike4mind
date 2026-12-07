import {
  agentRepository,
  User,
  userRepository,
  creditTransactionRepository,
  withTransaction,
} from '@bike4mind/database';
import { CreditHolderType } from '@bike4mind/common';
import { creditService } from '@bike4mind/services';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'deleteAgent' } });

/**
 * Deletes an agent the caller has already been verified to own: returns its credits to `userId`,
 * deletes it, then best-effort clears it as anyone's custom Slack agent. Shared by
 * DELETE /api/agents/[id] and DELETE /api/v1/agents/[id].
 */
export async function deleteAgent(agent: { id: string }, userId: string): Promise<void> {
  // Keep the agent balance visible to concurrent capped grants until its return and deletion commit.
  // A failed return or deletion rolls back the claim and both ledger entries together.
  await withTransaction(
    async () => {
      // Concurrent DELETEs cannot return the same credits twice.
      const creditsToReclaim = await agentRepository.claimCredits(agent.id);
      if (creditsToReclaim > 0) {
        await creditService.addCredits(
          {
            ownerId: userId,
            ownerType: CreditHolderType.User,
            credits: creditsToReclaim,
            type: 'received_credit',
            senderId: agent.id,
            senderType: CreditHolderType.Agent,
            description: 'Credits returned from deleted agent',
          },
          // Returning the owner's own credits does not increase their combined balance.
          {
            db: { creditTransactions: creditTransactionRepository },
            creditHolderMethods: userRepository,
            balanceCap: 'exempt',
          }
        );
        await creditService.subtractCredits(
          {
            type: 'transfer_credit',
            ownerId: agent.id,
            ownerType: CreditHolderType.Agent,
            credits: creditsToReclaim,
            description: 'Agent credit reclaim on deletion',
            recipientId: userId,
            recipientType: CreditHolderType.User,
          },
          { db: { creditTransactions: creditTransactionRepository }, creditHolderMethods: agentRepository }
        );
      }
      await agentRepository.delete(agent.id);
    },
    { logger }
  );

  // Clean up any users who had this agent selected as their custom Slack agent
  try {
    await User.updateMany(
      { 'slackSettings.customAgentId': agent.id },
      { $unset: { 'slackSettings.customAgentId': '' } }
    );
  } catch (error) {
    logger.error('Failed to clean up agent references', { error });
    // Don't fail the request - agent is already deleted
  }
}
