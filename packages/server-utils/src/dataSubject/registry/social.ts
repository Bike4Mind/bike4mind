import { expiresAfterTtl } from './retention';
import type { DataHolderRegistry } from '../types';

export const socialHolders = {
  // Admin-authored comparison prompts, not the voters.
  ArenaPair: {
    kind: 'holder',
    references: [{ path: 'createdBy', matchBy: 'userId', action: 'anonymize' }],
  },
  ArenaVote: {
    kind: 'holder',
    references: [{ path: 'userId', matchBy: 'userId', action: 'deleteDocument' }],
  },
  Connection: {
    kind: 'holder',
    references: [
      {
        path: 'userId',
        matchBy: 'userId',
        // Deleting the row would hide the socket from the sweep that closes it (realtimeConnectionRepository).
        action: 'retain',
        reason: 'Realtime connection row kept only until the connection sweep closes its socket and deletes it',
        retention: { expiresBy: 'condition', until: 'the connection sweep closes the ended socket' },
      },
    ],
    secretPaths: ['sid'],
  },
  Feedback: {
    kind: 'holder',
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      // Older rows may carry only the email.
      { path: 'userEmail', matchBy: 'email', action: 'deleteDocument' },
      // The admin who last changed the report's status; the report belongs to its reporter.
      { path: 'handledBy', matchBy: 'userId', action: 'anonymize' },
      // The staff owner routing picked; the report still belongs to its reporter.
      { path: 'assigneeId', matchBy: 'userId', action: 'anonymize' },
    ],
    // A display name on the person's own submission; erased with the document.
    unrelatedPaths: ['username'],
  },
  // Free text of a report; shares its _id with the owning Feedback and expires after 90 days.
  FeedbackText: { kind: 'viaParent', parent: 'Feedback', foreignKey: '_id' },
  FeedbackAi: { kind: 'viaParent', parent: 'Feedback', foreignKey: 'feedbackId', secretPaths: ['vector'] },
  FeedbackNote: {
    kind: 'holder',
    secretPaths: ['body'],
    references: [
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
      {
        path: 'author.id',
        matchBy: 'userId',
        action: 'retain',
        reason: 'Administrator attribution retained only while the private feedback note exists',
        retention: expiresAfterTtl('expiresAt', 0),
      },
    ],
  },
  // Staff on a routing team; erasure pulls only their member entry.
  FeedbackRoutingTeam: {
    kind: 'holder',
    references: [{ path: 'members.userId', matchBy: 'userId', action: 'pullFromArray' }],
    // The member's Slack id; pulled with their member entry.
    unrelatedPaths: ['members.slackMemberId'],
  },
  FeedbackRoutingRule: {
    kind: 'noUserData',
    note: 'Admin-defined match conditions that point at a routing team; no per-person data.',
  },
  Friendship: {
    kind: 'holder',
    references: [
      { path: 'requester', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'recipient', matchBy: 'userId', action: 'deleteDocument' },
    ],
  },
  Group: {
    kind: 'noUserData',
    note: 'An organization-owned group (name, type); membership lives elsewhere.',
  },
  // userId is the sender (may be 'SYSTEM'); receiverId is the person the message is for. A sent
  // message goes with its sender like an annotation: the inbox read (InboxModel.findByReceiverId)
  // hides any message whose sender has no user row, so an anonymized copy is never shown.
  Inbox: {
    kind: 'holder',
    references: [
      { path: 'receiverId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'userId', matchBy: 'userId', action: 'deleteDocument' },
    ],
  },
  Invite: {
    kind: 'holder',
    references: [
      { path: 'inviterId', matchBy: 'userId', action: 'deleteDocument' },
      { path: 'recipients.pending', matchBy: 'email', action: 'pullFromArray' },
      { path: 'recipients.accepted', matchBy: 'email', action: 'pullFromArray' },
      { path: 'recipients.refused', matchBy: 'email', action: 'pullFromArray' },
      { path: 'typedRecipients', matchBy: 'email', action: 'pullFromArray' },
    ],
    secretPaths: ['token'],
    // The inviter's display label; erased with the invite they sent.
    unrelatedPaths: ['username'],
  },
  Modal: {
    kind: 'noUserData',
    note: 'Platform announcement content and view/agree counters; no per-person data.',
  },
  OrgFeedbackSummaryAttempt: {
    kind: 'holder',
    beforeErasure: ['purgeOrgFeedbackSummaryAttempts'],
    references: [
      {
        path: 'requestedBy',
        matchBy: 'userId',
        action: 'anonymize',
        alsoRedact: ['organizationId', 'summaryJobId', 'requestId', 'outcome', 'dispatchToken'],
      },
    ],
    secretPaths: ['outcome', 'dispatchToken'],
  },
  OrgFeedbackSummaryResult: {
    kind: 'viaParent',
    parent: 'OrgFeedbackSummaryAttempt',
    foreignKey: '_id',
    deleteWhenParentAnonymized: true,
    secretPaths: ['outcome'],
  },
  OrgFeedbackSummarySubjectFence: {
    kind: 'pseudonymous',
    note: 'Irreversible hashed subject fence prevents recording recovery from restoring erased identities.',
  },
  OrgFeedbackSummaryJob: {
    kind: 'holder',
    references: [{ path: 'requestedBy', matchBy: 'userId', action: 'anonymize' }],
  },
  OverwatchAmplifyPost: {
    kind: 'noUserData',
    note: 'A public social post of an external product account, not a Bike4Mind user.',
  },
  // Holds encrypted OAuth tokens (accessToken, refreshToken) of the product account; never exported.
  OverwatchSocialConnection: {
    kind: 'noUserData',
    note: 'A connection of an external product to a social platform, not a Bike4Mind user.',
  },
  QuerySubscription: {
    kind: 'noUserData',
    note: 'Ephemeral realtime query subscriptions keyed by websocket connection id; no user identifier.',
  },
} satisfies DataHolderRegistry;
