import { DetailedHTMLProps, HTMLAttributes, ReactNode } from 'react';
import {
  IChatHistoryItem,
  IChatHistoryItemDocument,
  GenerationJobRef,
  IFabFileDocument,
  PromptMeta,
  SnippetMeta,
} from '@bike4mind/common';
import { SendMessageOptions } from '@client/app/utils/llm';

export type UserPromptProps = {
  prompt: string;
  messageFiles: IFabFileDocument[];
  /** Attachments of this message that the viewer cannot open; only their number is known. */
  omittedFileCount?: number;
  onEdit?: (prompt: string) => void;
  onSendMessage: PromptReplyProps['onSendMessage'];
  messageId?: string;
};

export type MarkdownProps = {
  node: any;
  children: ReactNode;
  className?: string;
  inline?: boolean;
} & DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement>;

export type SnippetCardProps = {
  meta: SnippetMeta;
  content: string;
  expanded: boolean;
  isEditMode: boolean;
  onEdit?: (content: string) => void;
};

export interface PromptReplyProps {
  messageData: Omit<IChatHistoryItem, 'reply'> & {
    reply?: string | null;
    replies?: string[];
    images?: string[];
    videos?: string[];
    videoJobIds?: string[];
    generationJobs?: GenerationJobRef[];
    status?: string;
    promptMeta?: PromptMeta;
    deepResearchState?: IChatHistoryItem['deepResearchState'];
  };
  onSendMessage: (message: Partial<IChatHistoryItemDocument>, options: SendMessageOptions) => Promise<void>;
  showSyntaxHighlight?: boolean;
  isExpandable?: boolean;
  messageId?: string;
  onEdit?: (newReply: string) => void;
  /**
   * One answer among several in a Research Mode comparison, keyed by a synthetic id: folds its
   * thinking and leaves out the per-turn accessories and actions that would act on that id.
   */
  comparisonCard?: boolean;
  /** Prefixes footnote ids instead of the message id, for a second copy of a reply on the same page. */
  footnoteScope?: string;
}

export interface ReplyContainerProps {
  onSendMessage: PromptReplyProps['onSendMessage'];
  showSyntaxHighlight?: boolean;
  reply: string;
  thought?: string;
  images?: string[];
  /** Non-image files a tool generated this turn (e.g. .xlsx), rendered as download chips. */
  generatedFiles?: { name: string; url: string }[];
  videos?: string[];
  /** Generation jobs (video, music) started by the agent tool this turn, one live card each. */
  generationJobs?: GenerationJobRef[];
  /** Audio tracks a tool generated this turn (audio_generation, or a pre-job music turn), rendered as inline players. */
  audio?: string[];
  isExpandable?: boolean;
  completed?: boolean;
  /** True once the turn is finished, whether it completed or was stopped. */
  settled?: boolean;
  /**
   * Only a running quest streams. Distinct from `!completed`: a stopped, errored or status-less
   * row is not done but will never grow, so it renders through the single-parse path.
   */
  streaming?: boolean;
  /** The turn was stopped with nothing to show, so the reply says why it is blank. */
  stoppedBeforeReply?: boolean;
  /** Machine-readable classifier for an error quest, drives targeted error UI (e.g. the Add Credits CTA). */
  errorCode?: IChatHistoryItem['errorCode'];
  /** The message came from the retired in-chat QuestMaster plan feature; renders the legacy note. */
  legacyQuestMasterPlan?: boolean;
  promptMeta?: PromptMeta;
  messageId?: string;
  onEdit?: (newReply: string) => void;
  agentIds?: string[];
  deepResearchState?: IChatHistoryItem['deepResearchState'];
  originalPrompt?: string;
  enhancedPrompt?: string;
  promptWasEnhanced?: boolean;
  /** Resolver intent for image-gen prompts. Used to differentiate the prompt-banner copy. */
  promptIntent?: 'fresh' | 'continuation';
  /** Pending MCP action awaiting user confirmation (for button-based confirmation flow) */
  pendingAction?: IChatHistoryItem['pendingAction'];
  /** Callback when user confirms or cancels the pending action */
  onPendingActionResponse?: (confirmed: boolean) => Promise<void>;
  /** Attachment list for download buttons (from Jira/Confluence list attachments) */
  attachmentList?: IChatHistoryItem['attachmentList'];
  /** Navigation intents from navigate_view tool (inline action buttons) */
  navigationIntents?: IChatHistoryItem['navigationIntents'];
  suggestedChoices?: IChatHistoryItem['suggestedChoices'];
  /** Per-file warnings for attachments that did not arrive intact (also stated to the model) */
  attachmentNotices?: IChatHistoryItem['attachmentNotices'];
  /** Requested-vs-delivered counts for the same turn; heads the notices banner */
  attachmentDelivery?: IChatHistoryItem['attachmentDelivery'];
  turnTiming?: IChatHistoryItem['turnTiming'];
  /** Generalized UI side-effects from tool results */
  uiSideEffects?: IChatHistoryItem['uiSideEffects'];
  /** Session the reply belongs to; scopes its side-effect replay (see claimReplayDispatch) */
  replySessionId?: string;
  /** Jupyter notebook execution state and content */
  jupyterNotebook?: IChatHistoryItem['jupyterNotebook'];
  /** The notebook JSON content (from generate_jupyter_notebook tool) */
  notebookContent?: string;
  comparisonCard?: boolean;
  footnoteScope?: string;
}

export interface CopyCodeButtonProps {
  code: string;
  language?: string;
}
