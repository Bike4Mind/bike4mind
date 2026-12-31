import { api } from '@client/app/contexts/ApiContext';

let lastSave: Promise<void> = Promise.resolve();
let latestChoice = 0;

/**
 * Saves the picked account as the user's payer for requests that name no account (Slack, file indexing,
 * API). Never rejects: the selection already applies in the app, and the next pick saves again. Saves run
 * one at a time and skip a superseded pick, so quick switches always end on the last one.
 */
export function savePayerChoice(userId: string, organizationId: string | null): Promise<void> {
  const choice = ++latestChoice;
  lastSave = lastSave.then(async () => {
    if (choice !== latestChoice) return;
    try {
      await api.put(`/api/users/${userId}/organization`, { organizationId });
    } catch (error) {
      console.warn('Could not save the selected account:', error);
    }
  });
  return lastSave;
}
