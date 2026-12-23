import { useState, useEffect, type ReactNode, useId, useMemo, useRef } from 'react';
import isEqual from 'lodash/isEqual';
import {
  Box,
  Button,
  Typography,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Textarea,
  Select,
  Option,
  Stack,
  CircularProgress,
  Sheet,
  Chip,
  Skeleton,
  Alert,
  Radio,
  RadioGroup,
  Checkbox,
  LinearProgress,
  AccordionGroup,
  Divider,
  IconButton,
  Tooltip,
} from '@mui/joy';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import LinkIcon from '@mui/icons-material/Link';
import LockOutlinedIcon from '@mui/icons-material/LockOutlined';
import SaveIcon from '@mui/icons-material/Save';
import SendIcon from '@mui/icons-material/Send';
import ScheduleIcon from '@mui/icons-material/Schedule';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import PeopleIcon from '@mui/icons-material/People';
import PersonIcon from '@mui/icons-material/Person';
import GroupIcon from '@mui/icons-material/Group';
import AlternateEmailIcon from '@mui/icons-material/AlternateEmail';
import BadgeIcon from '@mui/icons-material/Badge';
import HowToRegIcon from '@mui/icons-material/HowToReg';
import RefreshIcon from '@mui/icons-material/Refresh';
import SearchIcon from '@mui/icons-material/Search';
import StopIcon from '@mui/icons-material/Stop';
import CancelIcon from '@mui/icons-material/Cancel';
import EmailJobVariablesEditor, {
  jobVariablesErrors,
  jobVariablesFromJob,
  jobVariablesToPayload,
  type JobVariablesValue,
} from './EmailJobVariablesEditor';
import EmailRecipientPreview, { type PreviewRecipientChoice } from './EmailRecipientPreview';
import { EmailComposeStep } from './EmailComposeSteps';
import { useUser } from '@client/app/contexts/UserContext';
import {
  useEmailJob,
  useEmailTemplate,
  useEmailTemplates,
  useUpdateEmailJob,
  useCreateEmailJob,
  useCancelEmailJob,
  useScheduleEmailJob,
  usePreviewRecipients,
  useSendEmailJob,
  useTestSendEmailJob,
  useCancelPendingEmails,
  useAudienceSegmentCount,
} from '@client/app/hooks/data/emailMarketing';
import {
  EmailJobStatus,
  EmailJobOverallStatus,
  type EmailRecipientFilter,
  IEmailTemplateDocument,
  browserTimeZone,
  formatLocalEquivalent,
  isoToZonedWallTime,
  randomUuid,
  TYPED_CONFIRM_RECIPIENT_THRESHOLD,
  zonedWallTimeToIso,
} from '@bike4mind/common';
import { getErrorMessage } from '@client/app/utils/error';
import { copyTextWithToast } from '@client/app/utils/copyToClipboard';
import { RewardSection, type RewardSectionHandle } from './reward/RewardSection';
import type { EmailCampaignSection } from './emailMarketingSearch';
import { buildEmailCampaignLink } from './emailCampaignLink';
import EmailStatusSummary from './EmailStatusSummary';
import EmailActivityHistory from './EmailActivityHistory';
import EmailPreviewModal from './EmailPreviewModal';
import EmailCampaignSenderSummary from './EmailCampaignSenderSummary';
import { parseTestEmailAddresses } from './parseTestEmailAddresses';
import { ActionDialog } from '../shared/ActionDialog';
import { AdminDialog } from '../shared/AdminDialog';
import { DataTable, type DataColumn } from '../shared/DataTable';
import { EmptyState } from '../shared/EmptyState';
import { adminFocus } from '../shared/adminStyles';

// Email attempt for Activity History
interface EmailAttempt {
  id: string;
  recipientEmail: string;
  recipientName?: string;
  status: string;
  sentAt?: Date;
  openedAt?: Date;
  clickedAt?: Date;
  errorMessage?: string;
  isTestSend?: boolean;
}

type RecipientType =
  'internal_staff' | 'logged_in_users' | 'all_users' | 'all_subscribers' | 'both' | 'specific_emails';

interface JobFormData {
  name: string;
  templateId: string;
  subject: string;
  /** Null until the admin picks one: no audience is preselected. */
  recipientType: RecipientType | null;
  specificEmails: string;
  isTestMode: boolean;
  testEmailAddresses: string;
  jobVariables: JobVariablesValue;
}

const initialFormData: JobFormData = {
  name: '',
  templateId: '',
  subject: '',
  recipientType: null,
  specificEmails: '',
  isTestMode: false,
  testEmailAddresses: '',
  jobVariables: { rows: [], offerEnds: null },
};

const RECIPIENT_TYPE_INFO: Record<RecipientType, { label: string; description: string; icon: ReactNode }> = {
  internal_staff: {
    label: 'Internal staff',
    description: 'Everyone with an email on a staff domain',
    icon: <BadgeIcon />,
  },
  logged_in_users: {
    label: 'Active users',
    description: 'People outside the team who got at least one chat answer, minus banned, test and partner accounts',
    icon: <HowToRegIcon />,
  },
  all_users: {
    label: 'All Users',
    description: 'All registered users with email addresses',
    icon: <PersonIcon />,
  },
  all_subscribers: {
    label: 'Waitlist',
    description: 'People on the waitlist (may not have accounts)',
    icon: <GroupIcon />,
  },
  both: {
    label: 'All users and waitlist',
    description: 'Both registered users and the waitlist (deduplicated)',
    icon: <PeopleIcon />,
  },
  specific_emails: {
    label: 'Specific Emails',
    description: 'Enter specific email addresses (one per line)',
    icon: <AlternateEmailIcon />,
  },
};

interface RecipientPreview {
  id: string;
  email: string;
  name?: string;
  type: 'user' | 'subscriber' | 'direct';
}

const recipientColumns: DataColumn<RecipientPreview>[] = [
  { id: 'email', label: 'Email', width: '60%', render: r => r.email },
  { id: 'name', label: 'Name', width: '40%', render: r => r.name || '-' },
];
const recipientsLabel = (count: number) => `${count} ${count === 1 ? 'recipient' : 'recipients'}`;

const audienceCountLabel = (count: number) =>
  `${count.toLocaleString('en-US')} ${count === 1 ? 'recipient' : 'recipients'}`;

const COUNT_UNAVAILABLE = 'Count unavailable';

const PREVIEW_STATUS_TEXT = {
  checked: 'The preview shows the saved campaign as your chosen recipient will get it.',
  unsaved: 'Save the campaign to preview it.',
  loading: 'Loading the preview of the saved campaign...',
};

// The page lays out by its own width in rem, so it follows the Text size setting as well as the window.
const PAGE_WIDE = '@container (min-width: 40rem)';
// The two columns also need a 900px window (56.25rem): the root is this named container only from there up.
const PAGE_SPLIT = '@container split (min-width: 40rem)';
const PAGE_NARROWEST = '@container (max-width: 16rem)';
const CARDS_NARROWEST = '@container (max-width: 15rem)';

/** Identifies the audience a recipient preview counted, so an outdated count can be told from a current one. */
const audienceKeyOf = (recipientFilter?: EmailRecipientFilter, category?: string) =>
  recipientFilter && category ? JSON.stringify({ recipientFilter, category }) : null;

const getRecipientId = (r: RecipientPreview) => r.email;

/** Maps a stored filter back to the picker; null when it holds no audience the picker offers. */
const recipientTypeOf = (filter: EmailRecipientFilter | undefined): RecipientType | null => {
  if (filter?.segment === 'internal_staff') return 'internal_staff';
  if (filter?.segment === 'logged_in_users') return 'logged_in_users';
  if (filter?.specificEmails?.length) return 'specific_emails';
  if (filter?.allUsers && filter?.allSubscribers) return 'both';
  if (filter?.allSubscribers || filter?.all) return 'all_subscribers';
  if (filter?.allUsers) return 'all_users';
  return null;
};

type CampaignAction = { kind: 'send' } | { kind: 'schedule'; scheduledAt: Date; timeZone: string };

type ConfirmAction = CampaignAction & {
  recipientCount: number;
  audience: 'test' | 'team' | 'external';
};

/** The confirm dialog's sentence: who a send or schedule reaches. */
const confirmDescription = (action: ConfirmAction) => {
  const { recipientCount, audience } = action;
  const verb = action.kind === 'schedule' ? 'schedules an email to' : 'emails';
  const timing =
    action.kind === 'schedule' ? ` Send time is ${formatLocalEquivalent(action.scheduledAt, action.timeZone)}.` : '';
  if (audience === 'test') {
    return `This ${verb} ${recipientCount} test ${recipientCount === 1 ? 'address' : 'addresses'}.${timing}`;
  }
  const reach = audience === 'team' ? 'all on the team' : 'including people outside the team';
  return `This ${verb} ${recipientsLabel(recipientCount)}, ${reach}.${timing}`;
};

const SCHEDULE_IN_FUTURE = 'Choose a future send time.';

interface EmailJobDetailProps {
  jobId?: string; // undefined for create mode
  onBack: () => void;
  /** Opens the page scrolled to this section, for a link from elsewhere in the console. */
  focusSection?: EmailCampaignSection;
}

export default function EmailJobDetail({ jobId, onBack, focusSection }: EmailJobDetailProps) {
  const isEditing = !!jobId;
  const { data: job, isLoading: isLoadingJob } = useEmailJob(jobId || '');
  const { data: templates, isLoading: isLoadingTemplates } = useEmailTemplates({ limit: 100 });

  const createMutation = useCreateEmailJob();
  const updateMutation = useUpdateEmailJob();
  const sendMutation = useSendEmailJob();
  const testSendMutation = useTestSendEmailJob();
  const cancelMutation = useCancelEmailJob();
  const cancelPendingMutation = useCancelPendingEmails();
  const scheduleMutation = useScheduleEmailJob();
  const previewRecipientsMutation = usePreviewRecipients();

  const [formData, setFormData] = useState<JobFormData>(initialFormData);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [openedJobId, setOpenedJobId] = useState<string | null>(null);
  // The Reward section keeps its own forms; the page's Save commits them after the campaign.
  const rewardRef = useRef<RewardSectionHandle>(null);
  const [rewardDirty, setRewardDirty] = useState(false);
  const [raisedMaxSpend, setRaisedMaxSpend] = useState<number | null>(null);
  const [savingReward, setSavingReward] = useState(false);
  const [schedule, setSchedule] = useState<{ wallTime: string; timeZone: string } | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testSentTo, setTestSentTo] = useState<string[] | null>(null);
  const [recipientPreviewData, setRecipientPreviewData] = useState<{
    totalCount: number;
    eligibleCount: number;
    excludedCount: number;
    recipients: RecipientPreview[];
    hasMore: boolean;
    internalOnly: boolean;
  } | null>(null);
  const [previewRecipient, setPreviewRecipient] = useState<PreviewRecipientChoice | null>(null);
  const { currentUser } = useUser();
  const [previewReady, setPreviewReady] = useState(false);
  const [unresolvedBonusTokens, setUnresolvedBonusTokens] = useState<string[]>([]);
  const [recipientPreviewError, setRecipientPreviewError] = useState<string | null>(null);
  // The audience the preview data or error above belongs to.
  const [previewedAudience, setPreviewedAudience] = useState<string | null>(null);
  // Only the latest preview request may write its result; bumping this drops the ones in flight.
  const previewRequestRef = useRef(0);
  const audienceDescriptionId = useId();
  const audienceLockHintId = useId();
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  // One key per unsaved form: the server returns the job an earlier create with it made, never a second one.
  const [draftKey] = useState(() => randomUuid());
  // The job this unsaved form created, so a later Save or Save & Send updates it instead of creating another.
  const createdJobIdRef = useRef<string | null>(null);
  // Set once a create has been sent, so a retry after a lost response knows its replayed job may be stale.
  const createAttemptedRef = useRef(false);
  // Set synchronously on click, before any mutation is pending, so a double click cannot start two sends.
  const sendInFlightRef = useRef(false);
  // Send saves the form first, so its confirmation shows the form's template sender.
  const { data: selectedTemplateData, isLoading: isTemplateLoading } = useEmailTemplate(formData.templateId);
  // Schedule sends the saved job, so its confirmation shows the saved template's sender.
  const { data: savedTemplateData, isLoading: isSavedTemplateLoading } = useEmailTemplate(job?.templateId ?? '');

  // Recipients list state
  const [viewUsersSearch, setViewUsersSearch] = useState('');
  const [viewUsersModalOpen, setViewUsersModalOpen] = useState(false);

  // Email Preview Modal state
  const [emailPreviewModalOpen, setEmailPreviewModalOpen] = useState(false);
  const [selectedAttempt, setSelectedAttempt] = useState<EmailAttempt | null>(null);

  // Full screen preview modal state
  const [fullscreenPreviewOpen, setFullscreenPreviewOpen] = useState(false);

  // Debounced specific emails for API calls (prevents excessive requests while typing)
  const [debouncedSpecificEmails, setDebouncedSpecificEmails] = useState(formData.specificEmails);
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      setDebouncedSpecificEmails(formData.specificEmails);
    }, 500);

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, [formData.specificEmails]);

  // Load job data when editing
  useEffect(() => {
    if (job) {
      const recipientType = recipientTypeOf(job.recipientFilter);
      const specificEmails = job.recipientFilter?.specificEmails?.join('\n') ?? '';

      setFormData({
        name: job.name,
        templateId: job.templateId,
        subject: job.subject || '',
        recipientType,
        specificEmails,
        isTestMode: job.isTestMode || false,
        testEmailAddresses: job.testEmailAddresses?.join('\n') || '',
        jobVariables: jobVariablesFromJob(job),
      });
      // Reset unsaved state when loading from server (this IS the saved state)
      setHasUnsavedChanges(false);
    }
  }, [job]);

  // The sender lines sit above the audience cards and their height depends on the sender, so a saved campaign
  // opens only once either template query has it, or both have settled.
  const savedSender =
    savedTemplateData?.resolvedSender ?? templates?.data?.find(t => t.id === job?.templateId)?.resolvedSender;
  const isSavedSenderPending = !savedSender && (isLoadingTemplates || isSavedTemplateLoading);

  // Runs with the fill above, so the form first shows already filled. It never closes again: a later template
  // refetch would unmount the Reward section and lose its unsaved edits.
  useEffect(() => {
    if (job && !isSavedSenderPending) setOpenedJobId(job.id);
  }, [job, isSavedSenderPending]);

  // Auto-fetch recipients when template and recipient type are set
  useEffect(() => {
    // No audience yet: nothing to preview, and the picker offers no way back to "none" once one is picked.
    if (!formData.templateId || !formData.recipientType) return;

    if (formData.recipientType === 'specific_emails') {
      // For specific_emails, use debounced value to prevent excessive API calls
      const validEmails = debouncedSpecificEmails.split(/[\n,]+/).filter(e => e.trim() && e.includes('@'));
      if (validEmails.length > 0) {
        // eslint-disable-next-line react-hooks/immutability -- handlePreviewRecipients is an async data-fetch handler called conditionally from an effect; React Compiler incorrectly flags this pattern
        handlePreviewRecipients();
      } else {
        // Clear preview when no valid emails
        previewRequestRef.current += 1;
        setRecipientPreviewData(null);
        setRecipientPreviewError(null);
        setPreviewedAudience(null);
        setPreviewRecipient(null);
      }
    } else {
      // For other recipient types, fetch immediately
      handlePreviewRecipients();
    }
    // templates: the preview needs the template's category, which arrives once the list has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.templateId, formData.recipientType, debouncedSpecificEmails, templates?.data]);

  const selectedTemplate = templates?.data?.find((t: IEmailTemplateDocument) => t.id === formData.templateId);
  const selectedSender = selectedTemplateData?.resolvedSender ?? selectedTemplate?.resolvedSender;

  // Parse emails from text - supports both commas and newlines as separators
  const parseEmailList = (text: string): string[] => {
    return text
      .split(/[\n,]+/)
      .map(e => e.trim())
      .filter(e => e.length > 0 && e.includes('@'));
  };

  const buildRecipientFilter = (): EmailRecipientFilter | undefined => {
    switch (formData.recipientType) {
      case 'internal_staff':
        return { segment: 'internal_staff' };
      case 'logged_in_users':
        return { segment: 'logged_in_users' };
      case 'all_users':
        return { allUsers: true };
      case 'all_subscribers':
        return { allSubscribers: true };
      case 'both':
        return { allUsers: true, allSubscribers: true };
      case 'specific_emails':
        return { specificEmails: parseEmailList(formData.specificEmails) };
      default:
        return undefined;
    }
  };

  // Null until both an audience and a listed template are picked.
  const audienceKey = audienceKeyOf(buildRecipientFilter(), selectedTemplate?.category);
  const isPreviewOfAudience = audienceKey !== null && previewedAudience === audienceKey;
  // recipientPreviewData can still hold the previous audience while a new one loads, which keeps the recipients
  // table in place; the selected card, Send and Schedule read these instead.
  const currentPreview = isPreviewOfAudience ? recipientPreviewData : null;
  const currentPreviewError = isPreviewOfAudience ? recipientPreviewError : null;
  const hasNoSpecificEmails =
    formData.recipientType === 'specific_emails' && parseEmailList(formData.specificEmails).length === 0;

  const parseTestEmails = () => parseTestEmailAddresses(formData.testEmailAddresses);

  const addMyTestAddress = () => {
    const email = currentUser?.email;
    if (!email || parseTestEmails().includes(email)) return;
    const current = formData.testEmailAddresses.trim();
    setFormData({ ...formData, testEmailAddresses: current ? `${current}\n${email}` : email });
    setHasUnsavedChanges(true);
  };

  const handleSave = async () => {
    setActionError(null);
    const recipientFilter = buildRecipientFilter();
    const testEmailAddresses = parseTestEmails();

    try {
      if (isEditing && jobId) {
        // A sending campaign takes no edits, but its bonuses still can (extend Ends, pause).
        if (canEdit)
          await updateMutation.mutateAsync({
            id: jobId,
            name: formData.name,
            templateId: formData.templateId,
            ...(contentLocked ? {} : { subject: formData.subject, ...jobVariablesToPayload(formData.jobVariables) }),
            recipientFilter: audienceLocked ? undefined : recipientFilter,
            isTestMode: audienceLocked ? undefined : formData.isTestMode,
            testEmailAddresses: !audienceLocked && formData.isTestMode ? testEmailAddresses : undefined,
          });
      } else {
        await saveUnsavedDraft();
        onBack();
      }
      setHasUnsavedChanges(false);
      if (rewardRef.current) {
        setSavingReward(true);
        const rewardSaved = await rewardRef.current.save().finally(() => setSavingReward(false));
        if (!rewardSaved) setActionError('Some bonus changes were not saved. See the Reward section.');
      }
    } catch (error) {
      console.error('Failed to save campaign:', error);
      setActionError(getErrorMessage(error));
    }
  };

  const handlePreviewRecipients = async () => {
    const recipientFilter = buildRecipientFilter();
    const category = selectedTemplate?.category;
    if (!recipientFilter || !category) return;

    const requestedAudience = audienceKeyOf(recipientFilter, category);
    previewRequestRef.current += 1;
    const requestId = previewRequestRef.current;
    setRecipientPreviewError(null);
    try {
      const result = await previewRecipientsMutation.mutateAsync({ recipientFilter, category });
      if (requestId !== previewRequestRef.current) return;
      setRecipientPreviewData(result);
      setPreviewedAudience(requestedAudience);
    } catch (error) {
      if (requestId !== previewRequestRef.current) return;
      // Drop the last audience's numbers so Send never offers a count this audience did not produce.
      setRecipientPreviewData(null);
      setRecipientPreviewError(getErrorMessage(error));
      setPreviewedAudience(requestedAudience);
      console.error('Failed to preview recipients:', error);
    }
  };

  const clearActionErrors = () => {
    setActionError(null);
    setScheduleError(null);
  };

  // Create mode: saves this form as a draft and returns its id. The first save creates the job and later ones
  // update it. A create replayed on the same draftKey returns the stored job unchanged, so a retry after a
  // create whose response was lost then updates that job with this form's fields.
  const saveUnsavedDraft = async (): Promise<string> => {
    const testEmailAddresses = parseTestEmails();
    const fields = {
      name: formData.name,
      templateId: formData.templateId,
      subject: formData.subject || undefined,
      ...jobVariablesToPayload(formData.jobVariables),
      recipientFilter: buildRecipientFilter(),
      isTestMode: formData.isTestMode,
      testEmailAddresses: formData.isTestMode ? testEmailAddresses : undefined,
    };
    const createdJobId = createdJobIdRef.current;
    if (createdJobId) {
      await updateMutation.mutateAsync({ id: createdJobId, ...fields });
      return createdJobId;
    }
    const isRetry = createAttemptedRef.current;
    createAttemptedRef.current = true;
    const newJob = await createMutation.mutateAsync({ ...fields, draftKey });
    createdJobIdRef.current = newJob.id;
    if (isRetry) await updateMutation.mutateAsync({ id: newJob.id, ...fields });
    return newJob.id;
  };

  // Auto-saves the form (create new or update existing) and returns the job id to send, or null on error.
  const saveForSend = async (): Promise<string | null> => {
    const testEmailAddresses = parseTestEmails();
    const recipientFilter = buildRecipientFilter();
    try {
      let targetJobId: string;
      if (jobId) {
        await updateMutation.mutateAsync({
          id: jobId,
          name: formData.name,
          templateId: formData.templateId,
          ...(contentLocked ? {} : { subject: formData.subject, ...jobVariablesToPayload(formData.jobVariables) }),
          recipientFilter: audienceLocked ? undefined : recipientFilter,
          isTestMode: audienceLocked ? undefined : formData.isTestMode,
          testEmailAddresses: !audienceLocked && formData.isTestMode ? testEmailAddresses : undefined,
        });
        targetJobId = jobId;
      } else {
        targetJobId = await saveUnsavedDraft();
      }
      setHasUnsavedChanges(false);
      return targetJobId;
    } catch (error) {
      setActionError(getErrorMessage(error));
      return null;
    }
  };

  const handleSendMeTest = async () => {
    clearActionErrors();
    setTestSentTo(null);
    const targetJobId = await saveForSend();
    if (!targetJobId) return;
    try {
      const result = await testSendMutation.mutateAsync({ id: targetJobId });
      setTestSentTo(result.testRecipients);
    } catch (error) {
      setActionError(getErrorMessage(error));
    }
  };

  /** Runs one send or schedule at a time; a click while one is in flight is dropped. */
  const runExclusive = async (run: () => Promise<void>) => {
    if (sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    try {
      await run();
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const handleSend = async (confirmRecipientCount?: number) => {
    clearActionErrors();
    const testEmailAddresses = parseTestEmails();
    const recipientFilter = buildRecipientFilter();
    const targetJobId = await saveForSend();
    if (!targetJobId) return;

    try {
      await sendMutation.mutateAsync({
        id: targetJobId,
        testMode: formData.isTestMode,
        testRecipients: formData.isTestMode ? testEmailAddresses : undefined,
        testSubjectIndicator: formData.isTestMode, // Only add [TEST] prefix when in test mode
        recipientFilter,
        confirmRecipientCount,
      });
      // A campaign this Save & Send created has no page of its own yet; the list shows it sending.
      if (!isEditing && !formData.isTestMode) onBack();
    } catch (error) {
      setActionError(getErrorMessage(error));
    }
  };

  const handleCancelPending = async () => {
    if (!jobId) return;
    clearActionErrors();
    try {
      await cancelPendingMutation.mutateAsync({ jobId });
    } catch (error) {
      setActionError(getErrorMessage(error));
    }
  };

  const handleCancel = async () => {
    if (!jobId) return;
    clearActionErrors();
    try {
      await cancelMutation.mutateAsync(jobId);
    } catch (error) {
      setActionError(getErrorMessage(error));
    }
  };

  // Filter recipients for View Users modal
  const filteredViewUsersRecipients = useMemo(() => {
    const recipients = recipientPreviewData?.recipients || [];
    if (!viewUsersSearch) return recipients;
    const term = viewUsersSearch.toLowerCase();
    return recipients.filter(r => r.email.toLowerCase().includes(term) || r.name?.toLowerCase().includes(term));
  }, [recipientPreviewData?.recipients, viewUsersSearch]);

  const handleSchedule = async (scheduledAt: Date, confirmRecipientCount?: number) => {
    if (!jobId) return;
    clearActionErrors();
    if (scheduledAt.getTime() <= Date.now()) {
      setScheduleError(SCHEDULE_IN_FUTURE);
      return;
    }
    try {
      await scheduleMutation.mutateAsync({
        id: jobId,
        scheduledAt,
        confirmRecipientCount,
      });
      setSchedule(null);
    } catch (error) {
      setScheduleError(getErrorMessage(error));
    }
  };

  const getProgress = () => {
    if (!job || job.recipientCount === 0) return 0;
    return ((job.sentCount + job.failedCount) / job.recipientCount) * 100;
  };

  const isSending = job?.overallStatus === EmailJobOverallStatus.SENDING;
  // overallStatus stays non-draft once a send went out, so gate on status: the schedule route accepts only drafts.
  const canSchedule = isEditing && job?.status === EmailJobStatus.DRAFT;
  // Reusable campaigns can be edited anytime except when actively sending
  const canEdit = !job || !isSending;
  // The server refuses template, audience and test-mode edits from schedule until the orchestrator reads the
  // job (jobs/[id]/index.ts).
  const audienceLocked =
    job?.status === EmailJobStatus.SCHEDULED ||
    job?.status === EmailJobStatus.QUEUED ||
    job?.status === EmailJobStatus.PROCESSING;
  const canEditAudience = canEdit && !audienceLocked;
  // Matches the server's subject/variables lock: the worker re-reads them per batch once a run is queued.
  const contentLocked = job?.status === EmailJobStatus.QUEUED || job?.status === EmailJobStatus.PROCESSING;
  const canEditContent = canEdit && !contentLocked;
  const isSaving = createMutation.isPending || updateMutation.isPending || savingReward;
  // Save & Send, Schedule and the confirm's button all wait while any save or send is in flight.
  const isSendBusy = isSaving || sendMutation.isPending || scheduleMutation.isPending || testSendMutation.isPending;
  const canSaveJobVariables =
    !jobVariablesErrors(formData.jobVariables).any || (job && isEqual(formData.jobVariables, jobVariablesFromJob(job)));
  const canSave =
    formData.name &&
    formData.templateId &&
    (formData.recipientType !== 'specific_emails' || parseEmailList(formData.specificEmails).length > 0) &&
    (!formData.isTestMode || parseTestEmails().length > 0) &&
    canSaveJobVariables;

  // A saved campaign sends only after a preview of it; a new one is saved as part of Save & Send.
  const previewCurrent = Boolean(!isEditing || (!hasUnsavedChanges && previewReady));
  // What the Preview step shows; a new campaign passes the send gate above without having been previewed.
  const previewChecked = Boolean(isEditing && !hasUnsavedChanges && previewReady);
  const previewStatus: keyof typeof PREVIEW_STATUS_TEXT = previewChecked
    ? 'checked'
    : !isEditing || hasUnsavedChanges
      ? 'unsaved'
      : 'loading';
  const canSend = Boolean(
    canSave &&
    formData.recipientType &&
    currentPreview?.eligibleCount &&
    previewCurrent &&
    unresolvedBonusTokens.length === 0
  );
  // Must name a reason for every way canSend can be false, or Send sits disabled with no explanation.
  // The audience-free test needs only a name and a template.
  const canSendMeTest = Boolean(formData.name && formData.templateId);
  const missingTemplateHint = !templates
    ? 'Could not load the templates. Reload the page to send.'
    : canEditAudience
      ? 'Pick a template from the list to send.'
      : "This campaign's template is not in the list, so its audience cannot be counted.";
  const sendBlockedHint = !formData.recipientType
    ? 'Pick an audience to send.'
    : !selectedTemplate && !isLoadingTemplates
      ? missingTemplateHint
      : !currentPreview && !hasNoSpecificEmails
        ? currentPreviewError
          ? `Could not count this audience: ${currentPreviewError}`
          : 'Counting the audience.'
        : !currentPreview?.eligibleCount
          ? 'This audience has no eligible recipients.'
          : !canSave
            ? 'Fill in the required campaign fields to send.'
            : isEditing && hasUnsavedChanges
              ? 'Save the campaign, then check its preview to send.'
              : !previewReady
                ? 'Waiting for the preview of the saved campaign.'
                : unresolvedBonusTokens.length > 0
                  ? `Add a bonus for ${unresolvedBonusTokens.join(', ')} in Reward, or remove the token, to send.`
                  : null;

  const now = new Date();
  const scheduleIso = schedule && zonedWallTimeToIso(schedule.wallTime, schedule.timeZone);
  const scheduledAt =
    schedule && scheduleIso && isoToZonedWallTime(scheduleIso, schedule.timeZone) === schedule.wallTime
      ? new Date(scheduleIso)
      : null;
  const scheduleDateError = schedule?.wallTime
    ? !scheduledAt
      ? 'This time does not exist in your time zone. Choose another time.'
      : scheduledAt <= now
        ? SCHEDULE_IN_FUTURE
        : null
    : null;
  const localNow = schedule ? isoToZonedWallTime(now, schedule.timeZone) : undefined;
  const localNowIso = schedule && localNow && zonedWallTimeToIso(localNow, schedule.timeZone);
  // During the first occurrence of a repeated hour, an earlier wall time can still occur in the future.
  const minimumScheduleDate = localNowIso && new Date(localNowIso) <= now ? localNow : undefined;

  const openSchedule = () => {
    const defaultDate = new Date();
    defaultDate.setHours(defaultDate.getHours() + 1, 0, 0, 0);
    // A partial-hour spring-forward gap can land on the half hour. Use the next full hour.
    if (defaultDate.getMinutes() !== 0) defaultDate.setHours(defaultDate.getHours() + 1, 0, 0, 0);
    const timeZone = browserTimeZone();
    setSchedule({ wallTime: isoToZonedWallTime(defaultDate, timeZone), timeZone });
    setScheduleError(null);
  };

  // Every send and schedule, saved or not, is confirmed in a dialog. A send outside the staff domains also
  // carries the confirmed count, typed from TYPED_CONFIRM_RECIPIENT_THRESHOLD recipients up; the server
  // enforces that rule (campaignSendSafeguards). Test sends go only to the test addresses.
  const requestConfirmed = (action: CampaignAction) => {
    // Both buttons wait for the preview, so the count to type is always the resolved one.
    if (!currentPreview || isSendBusy || sendInFlightRef.current) return;
    // Schedule sends the saved job, so its test mode is the stored one; Send saves the form first.
    const testMode = action.kind === 'schedule' ? Boolean(job?.isTestMode) : formData.isTestMode;
    if (testMode) {
      const testCount = action.kind === 'schedule' ? (job?.testEmailAddresses?.length ?? 0) : parseTestEmails().length;
      setConfirmAction({ ...action, recipientCount: testCount, audience: 'test' });
      return;
    }
    setConfirmAction({
      ...action,
      recipientCount: currentPreview.eligibleCount,
      audience: currentPreview.internalOnly ? 'team' : 'external',
    });
  };

  const segmentCounts = {
    internal_staff: useAudienceSegmentCount('internal_staff', selectedTemplate?.category),
    logged_in_users: useAudienceSegmentCount('logged_in_users', selectedTemplate?.category),
  };
  const selectedAudienceCount = hasNoSpecificEmails ? 0 : (currentPreview?.eligibleCount ?? null);
  /** A card's count as text; null while it loads and for a card that has none. */
  const audienceCountText = (value: RecipientType) => {
    if (value === formData.recipientType) {
      if (selectedAudienceCount !== null) return audienceCountLabel(selectedAudienceCount);
      return currentPreviewError ? COUNT_UNAVAILABLE : null;
    }
    if (value !== 'internal_staff' && value !== 'logged_in_users') return null;
    const count = segmentCounts[value];
    if (count.isError) return COUNT_UNAVAILABLE;
    return count.data ? audienceCountLabel(count.data.eligibleCount) : null;
  };

  const renderAudienceCount = (value: RecipientType) => {
    const isSelected = value === formData.recipientType;
    const text = audienceCountText(value);
    if (text !== null) {
      const isUnavailable = text === COUNT_UNAVAILABLE;
      return (
        <>
          <Typography
            level={isUnavailable ? 'body-xs' : 'body-sm'}
            {...(isUnavailable ? { color: 'danger' } : { textColor: 'text.primary' })}
            sx={{ lineHeight: '1.25rem' }}
          >
            {text}
          </Typography>
          {isSelected && isUnavailable && (
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              onClick={handlePreviewRecipients}
              title="Refresh recipients"
              data-testid="email-job-audience-count-retry-btn"
              // Sits above the radio's overlay, which covers the whole card.
              sx={{ '--IconButton-size': '1.25rem', '--Icon-fontSize': '1rem', position: 'relative', zIndex: 2 }}
            >
              <RefreshIcon />
            </IconButton>
          )}
        </>
      );
    }
    if (!isSelected || (!selectedTemplate && !(formData.templateId && isLoadingTemplates))) return null;
    return (
      <Skeleton
        variant="rectangular"
        width="3rem"
        height="0.875rem"
        sx={{ borderRadius: 'xs' }}
        data-testid="email-job-audience-count-skeleton"
      />
    );
  };

  if (isEditing && (isLoadingJob || (job && openedJobId !== job.id))) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', p: 4 }}>
        <CircularProgress />
      </Box>
    );
  }

  const renderRecipientsEmpty = (testId: string) =>
    viewUsersSearch ? (
      <EmptyState
        title="No recipients match your search"
        action={
          <Button variant="outlined" onClick={() => setViewUsersSearch('')} data-testid={`${testId}-clear-search-btn`}>
            Clear search
          </Button>
        }
      />
    ) : (
      <EmptyState
        title="No recipients found"
        action={
          <Button
            variant="outlined"
            onClick={handlePreviewRecipients}
            loading={previewRecipientsMutation.isPending}
            data-testid={`${testId}-refresh-btn`}
          >
            Refresh recipients
          </Button>
        }
      />
    );

  // Scrolling layout - no nested scroll areas
  return (
    <Box
      data-testid="email-job-detail"
      sx={{ pb: 4, containerType: 'inline-size', '@media (min-width: 56.25rem)': { containerName: 'split' } }}
    >
      {/* Header */}
      <Box
        data-testid="email-job-detail-header"
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 1,
          p: 2,
          borderBottom: '1px solid',
          borderColor: 'divider',
          bgcolor: 'background.surface',
        }}
      >
        <Button variant="plain" color="neutral" startDecorator={<ArrowBackIcon />} onClick={onBack}>
          Back to Campaigns
        </Button>

        {/* The chips and the Save label change after the form shows, and a taller header would move the audience
            cards. So the title shares its row with neither, and both rows have a fixed height. */}
        <Stack
          data-testid="email-job-detail-title"
          sx={{ gap: 0.5, minWidth: 0, flexBasis: '100%', [PAGE_WIDE]: { order: 1 } }}
        >
          <Typography level="h4" sx={{ overflowWrap: 'anywhere' }}>
            {isEditing ? formData.name.trim() || 'Edit Campaign' : 'Create Campaign'}
          </Typography>
          <Stack
            direction="row"
            sx={{ gap: 0.5, flexWrap: 'wrap', height: '1.5rem', [PAGE_NARROWEST]: { height: '3rem' } }}
          >
            {job?.overallStatus && job.overallStatus !== EmailJobOverallStatus.DRAFT && (
              <Chip
                size="sm"
                variant="soft"
                color={
                  job.overallStatus === EmailJobOverallStatus.SENDING
                    ? 'warning'
                    : job.overallStatus === EmailJobOverallStatus.COMPLETE
                      ? 'success'
                      : job.overallStatus === EmailJobOverallStatus.PARTIAL
                        ? 'primary'
                        : 'danger'
                }
              >
                {job.overallStatus}
              </Chip>
            )}
            {job?.isTestMode && (
              <Chip size="sm" variant="soft" color="warning">
                TEST
              </Chip>
            )}
            {(hasUnsavedChanges || rewardDirty) && (
              <Chip size="sm" color="warning" data-testid="email-job-unsaved-chip">
                Unsaved
              </Chip>
            )}
          </Stack>
        </Stack>

        <Stack
          data-testid="email-job-detail-actions"
          direction="row"
          useFlexGap
          spacing={1}
          sx={{
            flexBasis: '100%',
            // Room for the long Save label on two lines, or on three under the copy button.
            minHeight: '3rem',
            alignItems: 'center',
            justifyContent: 'flex-end',
            [PAGE_NARROWEST]: {
              flexDirection: 'column',
              alignItems: 'flex-end',
              justifyContent: 'flex-start',
              minHeight: '6.75rem',
            },
            [PAGE_WIDE]: { flexBasis: 'auto', minHeight: 0, ml: 'auto' },
          }}
        >
          {isEditing && jobId && (
            <Tooltip title="Copy a link to this campaign (admins only)">
              <Button
                data-testid="email-job-detail-copy-link-btn"
                aria-label="Copy campaign link"
                variant="outlined"
                color="neutral"
                startDecorator={<LinkIcon sx={{ color: 'admin.inkMuted' }} />}
                onClick={() =>
                  copyTextWithToast(
                    buildEmailCampaignLink(window.location.origin, jobId),
                    'Campaign link copied',
                    'Could not copy the link'
                  )
                }
                // The gap is the icon's right margin, which would push it off-center once the label is hidden.
                sx={{ '&&&': { '--Button-gap': '0rem', [PAGE_WIDE]: { '--Button-gap': '0.375rem' } } }}
              >
                <Box
                  component="span"
                  data-testid="email-job-detail-copy-link-label"
                  sx={{ display: 'none', [PAGE_WIDE]: { display: 'inline' } }}
                >
                  Copy link
                </Box>
              </Button>
            </Tooltip>
          )}
          {(canEdit || rewardDirty) && (
            <Button
              data-testid="email-job-detail-save-btn"
              variant="solid"
              color="primary"
              startDecorator={<SaveIcon />}
              onClick={handleSave}
              loading={isSaving}
              disabled={!canSave}
              sx={{ lineHeight: 1.25, [PAGE_NARROWEST]: { '& .MuiButton-startDecorator': { display: 'none' } } }}
            >
              {raisedMaxSpend === null ? 'Save' : `Save (max spend ${raisedMaxSpend.toLocaleString('en-US')} credits)`}
            </Button>
          )}
        </Stack>
      </Box>

      {/* Main Content - two columns when split, stacked below that so the editor never scrolls sideways */}
      <Box
        data-testid="email-job-detail-columns"
        sx={{
          display: 'flex',
          flexDirection: 'column',
          [PAGE_SPLIT]: { flexDirection: 'row' },
          alignItems: 'stretch',
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        {/* Left Column - Form */}
        <Box
          data-testid="email-job-detail-form-column"
          sx={{
            width: '100%',
            minWidth: 0,
            p: 2,
            borderBottom: '1px solid',
            [PAGE_SPLIT]: {
              width: '50%',
              p: 3,
              borderBottom: 'none',
              borderRight: '1px solid',
              borderColor: 'divider',
            },
            borderColor: 'divider',
          }}
        >
          <AccordionGroup>
            <EmailComposeStep id="template">
              <Stack spacing={3} sx={{ pt: 1 }}>
                <FormControl>
                  <FormLabel>Campaign Name *</FormLabel>
                  <Input
                    value={formData.name}
                    onChange={e => {
                      setFormData({ ...formData, name: e.target.value });
                      setHasUnsavedChanges(true);
                    }}
                    placeholder="Weekly Newsletter - Dec 2024"
                    disabled={!canEdit}
                  />
                </FormControl>

                <FormControl>
                  <FormLabel>Template *</FormLabel>
                  <Select
                    value={formData.templateId}
                    onChange={(_, value) => {
                      setFormData({ ...formData, templateId: value as string });
                      setHasUnsavedChanges(true);
                    }}
                    placeholder="Select a template..."
                    disabled={!canEditAudience}
                    slotProps={{ button: { 'data-testid': 'email-job-template-select' } }}
                    renderValue={option => {
                      if (!option) return null;
                      const tmpl = templates?.data?.find((t: IEmailTemplateDocument) => t.id === option.value);
                      return tmpl?.name || option.label;
                    }}
                  >
                    {templates?.data
                      ?.filter((t: IEmailTemplateDocument) => t.isActive)
                      .map((template: IEmailTemplateDocument) => (
                        <Option key={template.id} value={template.id}>
                          <Stack direction="row" spacing={1} alignItems="center">
                            <span>{template.name}</span>
                            <Chip size="sm" variant="soft">
                              {template.category}
                            </Chip>
                          </Stack>
                        </Option>
                      ))}
                  </Select>
                </FormControl>

                {/* The list already carries the sender, so the lines appear with the pick instead of after the fetch. */}
                <EmailCampaignSenderSummary
                  resolvedSender={selectedSender}
                  loading={Boolean(formData.templateId) && isTemplateLoading}
                />
              </Stack>
            </EmailComposeStep>

            <EmailComposeStep id="content">
              <Stack spacing={3} sx={{ pt: 1 }}>
                <FormControl>
                  <FormLabel>Subject Override (Optional)</FormLabel>
                  <Input
                    value={formData.subject}
                    onChange={e => {
                      setFormData({ ...formData, subject: e.target.value });
                      setHasUnsavedChanges(true);
                    }}
                    placeholder="Leave blank to use template subject"
                    disabled={!canEditContent}
                    slotProps={{ input: { 'data-testid': 'email-job-subject-input' } }}
                  />
                </FormControl>

                <EmailJobVariablesEditor
                  value={formData.jobVariables}
                  onChange={jobVariables => {
                    setFormData({ ...formData, jobVariables });
                    setHasUnsavedChanges(true);
                  }}
                  disabled={!canEditContent}
                />
              </Stack>
            </EmailComposeStep>

            <EmailComposeStep
              id="preview"
              badge={
                previewChecked ? (
                  <Chip size="sm" color="success" variant="soft">
                    Checked
                  </Chip>
                ) : null
              }
            >
              <Stack spacing={1.5} sx={{ pt: 1 }}>
                {/* Every status shares one grid cell, so the tallest sets the height and a change moves nothing below. */}
                <Box sx={{ display: 'grid' }} data-testid="email-compose-preview-status">
                  {Object.entries(PREVIEW_STATUS_TEXT).map(([status, text]) => (
                    <Typography
                      key={status}
                      level="body-sm"
                      data-testid={`email-compose-preview-status-${status}`}
                      sx={{ gridArea: '1 / 1', visibility: status === previewStatus ? 'visible' : 'hidden' }}
                    >
                      {text}
                    </Typography>
                  ))}
                </Box>
                <Button
                  size="sm"
                  variant="outlined"
                  color="neutral"
                  startDecorator={<FullscreenIcon />}
                  onClick={() => setFullscreenPreviewOpen(true)}
                  disabled={!previewChecked}
                  sx={{ alignSelf: 'flex-start' }}
                  data-testid="email-compose-open-preview-btn"
                >
                  Open full preview
                </Button>
              </Stack>
            </EmailComposeStep>

            <EmailComposeStep id="audience">
              <Stack spacing={3} sx={{ pt: 1 }}>
                {/* Always shown and only recolored by the lock, which comes and goes, so the cards below stay put. */}
                <Alert
                  id={audienceLockHintId}
                  role="note"
                  size="sm"
                  variant={canEditAudience ? 'plain' : 'soft'}
                  color={canEditAudience ? 'neutral' : 'warning'}
                  startDecorator={<LockOutlinedIcon />}
                  data-testid="email-job-audience-lock-hint"
                >
                  The template, recipients and test mode are locked while the campaign is scheduled, queued or sending.
                  To change them once it is scheduled, cancel the schedule.
                </Alert>
                <RadioGroup
                  aria-describedby={canEditAudience ? undefined : audienceLockHintId}
                  value={formData.recipientType ?? ''}
                  data-testid="email-job-audience-picker"
                  // The cards lay out by the picker's width: the form is only half of a wide page.
                  sx={{ containerType: 'inline-size' }}
                  onChange={e => {
                    if (!canEditAudience) return;
                    setFormData({ ...formData, recipientType: e.target.value as RecipientType });
                    setHasUnsavedChanges(true);
                  }}
                >
                  {Object.entries(RECIPIENT_TYPE_INFO).map(([value, { label, description, icon }]) => {
                    const isSelected = formData.recipientType === value;
                    const countText = audienceCountText(value as RecipientType);
                    const descriptionId = `${audienceDescriptionId}-${value}`;
                    return (
                      <Sheet
                        key={value}
                        data-testid={`email-job-audience-${value}`}
                        variant={isSelected ? 'soft' : 'outlined'}
                        sx={{
                          p: 2,
                          borderRadius: 'md',
                          mb: 1,
                          // The soft variant has no border; without one the card shrinks when picked.
                          ...(isSelected && { border: '1px solid transparent' }),
                          opacity: canEditAudience ? 1 : 0.7,
                          '&:hover': canEditAudience ? { bgcolor: 'background.level1' } : {},
                        }}
                      >
                        <Stack
                          direction="row"
                          useFlexGap
                          spacing={2}
                          alignItems="flex-start"
                          sx={{ [CARDS_NARROWEST]: { flexDirection: 'column', alignItems: 'stretch', gap: 0.5 } }}
                        >
                          {/* overlay stretches the input over the whole card, so a click anywhere on it selects. */}
                          <Radio
                            overlay
                            value={value}
                            disabled={!canEditAudience}
                            slotProps={{
                              // globals.css hides Joy's radio focus ring app-wide.
                              action: { sx: adminFocus },
                              input: {
                                'aria-label': countText ? `${label}, ${countText}` : label,
                                'aria-describedby': descriptionId,
                                // globals.css rounds every radio input, which would leave the card's corners dead.
                                sx: {
                                  '&&': {
                                    borderRadius: '0 !important',
                                    cursor: `${canEditAudience ? 'pointer' : 'default'} !important`,
                                  },
                                },
                              },
                            }}
                          />
                          <Box sx={{ color: 'primary.500', [CARDS_NARROWEST]: { display: 'none' } }}>{icon}</Box>
                          <Box
                            sx={{
                              flex: 1,
                              minWidth: 0,
                              display: 'grid',
                              gridTemplateColumns: 'minmax(0, 1fr)',
                              gridTemplateAreas: '"title" "description" "count"',
                              '@container (min-width: 30rem)': {
                                gridTemplateColumns: 'minmax(0, 1fr) 8.5rem',
                                gridTemplateAreas: '"title count" "description description"',
                              },
                            }}
                          >
                            <Typography level="title-sm" sx={{ gridArea: 'title' }}>
                              {label}
                            </Typography>
                            <Typography
                              id={descriptionId}
                              level="body-xs"
                              sx={{ gridArea: 'description', color: 'neutral.500' }}
                            >
                              {description}
                            </Typography>
                            {/* Every card keeps this fixed-height slot, so a count can load or fail without resizing it. */}
                            <Box
                              data-testid={`email-job-audience-${value}-count`}
                              sx={{
                                gridArea: 'count',
                                height: '1.25rem',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 0.5,
                                whiteSpace: 'nowrap',
                                '@container (min-width: 30rem)': { justifyContent: 'flex-end' },
                                [CARDS_NARROWEST]: {
                                  height: '3.75rem',
                                  flexWrap: 'wrap',
                                  alignContent: 'flex-start',
                                  whiteSpace: 'normal',
                                },
                              }}
                            >
                              {renderAudienceCount(value as RecipientType)}
                            </Box>
                          </Box>
                        </Stack>
                      </Sheet>
                    );
                  })}
                </RadioGroup>

                {formData.recipientType === 'specific_emails' && (
                  <FormControl>
                    <FormLabel>Email Addresses (one per line)</FormLabel>
                    <Textarea
                      value={formData.specificEmails}
                      onChange={e => {
                        setFormData({ ...formData, specificEmails: e.target.value });
                        setHasUnsavedChanges(true);
                      }}
                      placeholder="john@example.com&#10;jane@example.com&#10;..."
                      minRows={4}
                      maxRows={8}
                      disabled={!canEditAudience}
                    />
                    <Typography level="body-xs" sx={{ color: 'neutral.500', mt: 0.5 }}>
                      {parseEmailList(formData.specificEmails).length} valid email(s) - separate with commas or newlines
                    </Typography>
                  </FormControl>
                )}

                {previewRecipientsMutation.isPending && !recipientPreviewData && (
                  <Stack direction="row" spacing={1} alignItems="center">
                    <CircularProgress size="sm" />
                    <Typography level="body-sm">Loading recipients...</Typography>
                  </Stack>
                )}

                {recipientPreviewData && (
                  <Sheet variant="outlined" sx={{ borderRadius: 'md', overflow: 'hidden' }}>
                    {/* Summary Header */}
                    <Box sx={{ p: 2, bgcolor: 'background.level1', borderBottom: '1px solid', borderColor: 'divider' }}>
                      <Stack direction="row" spacing={3} alignItems="center">
                        <Box sx={{ textAlign: 'center' }}>
                          <Typography level="title-lg">{recipientPreviewData.totalCount}</Typography>
                          <Typography level="body-xs">Total</Typography>
                        </Box>
                        <Box sx={{ textAlign: 'center' }}>
                          <Typography level="title-lg" color="success">
                            {recipientPreviewData.eligibleCount}
                          </Typography>
                          <Typography level="body-xs">Eligible</Typography>
                        </Box>
                        <Box sx={{ textAlign: 'center' }}>
                          <Typography level="title-lg" color="warning">
                            {recipientPreviewData.excludedCount}
                          </Typography>
                          <Typography level="body-xs">Excluded</Typography>
                        </Box>
                        <Box sx={{ flex: 1 }} />
                        <IconButton
                          size="sm"
                          variant="plain"
                          color="neutral"
                          onClick={handlePreviewRecipients}
                          loading={previewRecipientsMutation.isPending}
                          title="Refresh recipients"
                        >
                          <RefreshIcon />
                        </IconButton>
                      </Stack>
                    </Box>

                    {/* Search */}
                    <Box sx={{ p: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
                      <Input
                        size="sm"
                        placeholder="Search recipients..."
                        value={viewUsersSearch}
                        onChange={e => setViewUsersSearch(e.target.value)}
                        startDecorator={<SearchIcon />}
                      />
                    </Box>

                    {/* Recipients List - Compact inline preview */}
                    <DataTable
                      label="Recipients preview"
                      testId="email-job-recipients-inline-table"
                      rows={filteredViewUsersRecipients.slice(0, 5)}
                      columns={recipientColumns}
                      getRowId={getRecipientId}
                      pagination={false}
                      framed={false}
                      // At most five rows, so the table never needs its own scroll box.
                      maxHeight="none"
                      // The form column is a fixed half of the page, so the table squeezes to fit it.
                      minWidth="0"
                      onRetry={handlePreviewRecipients}
                      empty={renderRecipientsEmpty('email-job-recipients-inline-table')}
                    />

                    {/* View All Button */}
                    {filteredViewUsersRecipients.length > 5 && (
                      <Box sx={{ p: 1.5, textAlign: 'center', borderTop: '1px solid', borderColor: 'divider' }}>
                        <Button
                          size="sm"
                          variant="soft"
                          color="primary"
                          startDecorator={<PeopleIcon />}
                          onClick={() => setViewUsersModalOpen(true)}
                        >
                          View All {filteredViewUsersRecipients.length}{' '}
                          {filteredViewUsersRecipients.length === 1 ? 'Recipient' : 'Recipients'}
                        </Button>
                      </Box>
                    )}
                  </Sheet>
                )}
              </Stack>
            </EmailComposeStep>

            <RewardSection
              ref={rewardRef}
              campaignId={jobId}
              campaignName={formData.name || job?.name || ''}
              recipientEstimate={currentPreview?.eligibleCount}
              onDirtyChange={setRewardDirty}
              onRaisedMaxSpendChange={setRaisedMaxSpend}
              scrollIntoView={focusSection === 'reward'}
            />

            <EmailComposeStep
              id="send"
              badge={
                isSending ? (
                  <Chip size="sm" color="warning" variant="soft">
                    Sending...
                  </Chip>
                ) : formData.isTestMode ? (
                  <Chip size="sm" color="warning">
                    Test mode
                  </Chip>
                ) : null
              }
            >
              <Stack spacing={2} sx={{ pt: 1 }}>
                <Typography level="title-md">Test Mode</Typography>
                <Checkbox
                  label="Enable Test Mode"
                  checked={formData.isTestMode}
                  onChange={e => {
                    setFormData({ ...formData, isTestMode: e.target.checked });
                    setHasUnsavedChanges(true);
                  }}
                  disabled={!canEditAudience}
                />
                <Typography level="body-sm" sx={{ color: 'neutral.600' }}>
                  When enabled, emails are composed for the actual recipients (to preview personalization) but delivered
                  to the test address below instead. Subject will be prefixed with [TEST].
                </Typography>

                {formData.isTestMode && (
                  <>
                    <FormControl>
                      <FormLabel>Test Email Addresses (one per line)</FormLabel>
                      <Textarea
                        value={formData.testEmailAddresses}
                        onChange={e => {
                          setFormData({ ...formData, testEmailAddresses: e.target.value });
                          setHasUnsavedChanges(true);
                        }}
                        placeholder="test@example.com&#10;qa@example.com&#10;..."
                        minRows={3}
                        maxRows={6}
                        disabled={!canEditAudience}
                      />
                      <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 0.5 }}>
                        <Typography level="body-xs" sx={{ color: 'neutral.500' }}>
                          {parseTestEmails().length} valid test email(s)
                        </Typography>
                        <Button
                          size="sm"
                          variant="plain"
                          onClick={addMyTestAddress}
                          disabled={!canEditAudience || !currentUser?.email}
                          data-testid="email-job-use-my-address-btn"
                        >
                          Use my address
                        </Button>
                      </Stack>
                    </FormControl>

                    <Alert color="warning" variant="soft">
                      Test Mode is enabled. {Math.min(currentPreview?.eligibleCount || 0, parseTestEmails().length)}{' '}
                      test email(s) will be sent (one per test address below), composed using real recipient data for a
                      personalization preview.
                    </Alert>
                  </>
                )}
              </Stack>
              <Divider />

              <Stack spacing={3}>
                <Typography level="title-md">Send Campaign</Typography>
                {/* Sending Alert - Lock message */}
                {isSending && (
                  <Alert color="warning" variant="soft">
                    Campaign is actively sending. Editing is disabled. You can cancel pending emails if needed.
                  </Alert>
                )}

                {/* Current Status - Only show if job exists */}
                {isEditing && job && (
                  <Sheet variant="soft" sx={{ p: 2, borderRadius: 'md' }}>
                    <Stack spacing={2}>
                      <Stack direction="row" justifyContent="space-between" alignItems="center">
                        <Typography level="title-sm">Campaign Status</Typography>
                        {job.overallStatus && job.overallStatus !== EmailJobOverallStatus.DRAFT && (
                          <Chip
                            size="sm"
                            variant="soft"
                            color={
                              job.overallStatus === EmailJobOverallStatus.SENDING
                                ? 'warning'
                                : job.overallStatus === EmailJobOverallStatus.COMPLETE
                                  ? 'success'
                                  : job.overallStatus === EmailJobOverallStatus.PARTIAL
                                    ? 'primary'
                                    : 'danger'
                            }
                          >
                            {job.overallStatus}
                          </Chip>
                        )}
                      </Stack>

                      {job.lastSentAt && (
                        <Typography level="body-sm">Last sent: {new Date(job.lastSentAt).toLocaleString()}</Typography>
                      )}

                      {job.recipientCount > 0 && job.status !== EmailJobStatus.DRAFT && (
                        <>
                          <LinearProgress determinate value={getProgress()} />
                          <Typography level="body-sm">
                            {job.sentCount + job.failedCount} / {job.recipientCount} processed
                            {job.failedCount > 0 && (
                              <Typography component="span" color="danger">
                                {' '}
                                ({job.failedCount} failed)
                              </Typography>
                            )}
                          </Typography>
                        </>
                      )}
                    </Stack>
                  </Sheet>
                )}

                {/* Send Buttons */}
                <Stack direction="row" spacing={2} flexWrap="wrap">
                  {/* Send Campaign - Auto-saves if needed */}
                  {!isSending && (
                    <Button
                      variant="solid"
                      color="success"
                      startDecorator={<SendIcon />}
                      onClick={() => requestConfirmed({ kind: 'send' })}
                      loading={sendMutation.isPending || createMutation.isPending || updateMutation.isPending}
                      disabled={!canSend || previewRecipientsMutation.isPending || isSendBusy}
                      data-testid="email-job-send-btn"
                    >
                      {formData.isTestMode ? 'Send Test' : 'Send Campaign'}
                      {!isEditing && ' (Save & Send)'}
                    </Button>
                  )}

                  {!isSending && (
                    <Button
                      variant="outlined"
                      color="neutral"
                      startDecorator={<SendIcon />}
                      onClick={handleSendMeTest}
                      loading={testSendMutation.isPending}
                      disabled={!canSendMeTest || isSaving || sendMutation.isPending}
                      data-testid="email-job-send-me-test-btn"
                    >
                      Send me a test
                    </Button>
                  )}

                  {canSchedule && !isSending && (
                    <Button
                      variant="soft"
                      color="primary"
                      startDecorator={<ScheduleIcon />}
                      onClick={openSchedule}
                      disabled={!canSend}
                      data-testid="email-job-schedule-btn"
                    >
                      Schedule
                    </Button>
                  )}

                  {/* Cancel - When actively sending */}
                  {isEditing && job && isSending && (
                    <Button
                      variant="solid"
                      color="danger"
                      startDecorator={<CancelIcon />}
                      onClick={handleCancelPending}
                      loading={cancelPendingMutation.isPending}
                    >
                      Cancel All Pending
                    </Button>
                  )}

                  {isEditing && job && job.status === EmailJobStatus.SCHEDULED && (
                    <Button
                      variant="soft"
                      color="danger"
                      startDecorator={<StopIcon />}
                      onClick={handleCancel}
                      loading={cancelMutation.isPending}
                    >
                      Cancel Schedule
                    </Button>
                  )}
                </Stack>

                {!isSending && sendBlockedHint && (
                  <Typography level="body-xs" sx={{ color: 'neutral.500' }} data-testid="email-job-send-hint">
                    {sendBlockedHint}
                  </Typography>
                )}

                {testSentTo && !actionError && (
                  <Alert color="success" variant="soft" data-testid="email-job-test-sent-notice">
                    Test sent to {testSentTo.join(', ')}. It arrives with [TEST] in the subject.
                  </Alert>
                )}

                {actionError && (
                  <Alert color="danger" variant="soft" data-testid="email-job-action-error">
                    {actionError}
                  </Alert>
                )}

                {/* A rejected schedule refetches the job; if it is no longer a draft the form below is gone. */}
                {!canSchedule && scheduleError && (
                  <Alert color="danger" variant="soft" data-testid="email-job-schedule-error">
                    {scheduleError}
                  </Alert>
                )}

                {/* Recipient count reminder */}
                {currentPreview && (
                  <Alert color="primary" variant="soft">
                    {formData.isTestMode
                      ? `Will send ${Math.min(currentPreview.eligibleCount, parseTestEmails().length)} test email(s) (one per test address)`
                      : `Will send to ${recipientsLabel(currentPreview.eligibleCount)}`}
                  </Alert>
                )}

                {canSchedule && schedule && (
                  <Sheet variant="outlined" sx={{ p: 2, borderRadius: 'md' }}>
                    <Stack spacing={2}>
                      <FormControl error={Boolean(scheduleDateError)}>
                        <FormLabel>Send At</FormLabel>
                        <Input
                          type="datetime-local"
                          value={schedule.wallTime}
                          onChange={e => {
                            setSchedule({ ...schedule, wallTime: e.target.value });
                            setScheduleError(null);
                          }}
                          slotProps={{
                            input: {
                              min: minimumScheduleDate,
                            },
                          }}
                        />
                        {scheduleDateError && <FormHelperText>{scheduleDateError}</FormHelperText>}
                      </FormControl>
                      {scheduleError && !scheduleDateError && (
                        <Alert color="danger" variant="soft" data-testid="email-job-schedule-error">
                          {scheduleError}
                        </Alert>
                      )}
                      <Stack direction="row" spacing={1}>
                        <Button
                          variant="solid"
                          color="primary"
                          startDecorator={<ScheduleIcon />}
                          onClick={() => {
                            if (!scheduledAt) return;
                            if (scheduledAt.getTime() <= Date.now()) {
                              setScheduleError(SCHEDULE_IN_FUTURE);
                              return;
                            }
                            requestConfirmed({ kind: 'schedule', scheduledAt, timeZone: schedule.timeZone });
                          }}
                          loading={scheduleMutation.isPending}
                          disabled={
                            isSendBusy ||
                            !canSend ||
                            !scheduledAt ||
                            Boolean(scheduleDateError) ||
                            !currentPreview ||
                            previewRecipientsMutation.isPending
                          }
                        >
                          Schedule
                        </Button>
                        <Button
                          variant="plain"
                          color="neutral"
                          onClick={() => {
                            setSchedule(null);
                            setScheduleError(null);
                          }}
                        >
                          Cancel
                        </Button>
                      </Stack>
                    </Stack>
                  </Sheet>
                )}
              </Stack>
            </EmailComposeStep>
          </AccordionGroup>
        </Box>

        {/* Right Column - Preview */}
        <Box
          data-testid="email-job-detail-preview-column"
          sx={{
            width: '100%',
            [PAGE_SPLIT]: { width: '50%' },
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            bgcolor: 'background.level1',
          }}
        >
          <EmailRecipientPreview
            jobId={jobId}
            isDirty={hasUnsavedChanges}
            isTestMode={formData.isTestMode}
            currentUserId={currentUser?.id}
            sampleRecipients={recipientPreviewData?.recipients}
            selection={previewRecipient}
            onSelectionChange={setPreviewRecipient}
            onOpenFullscreen={() => setFullscreenPreviewOpen(true)}
            onReadyChange={setPreviewReady}
            onUnresolvedTokensChange={setUnresolvedBonusTokens}
            title={
              <Typography level="title-md" sx={{ flexShrink: 0, mr: 'auto' }}>
                Email Preview
              </Typography>
            }
          />
        </Box>
      </Box>

      {/* Bottom Section - Summary and Activity History (only when editing) */}
      {isEditing && jobId && (
        <>
          {/* Summary Row */}
          <Box sx={{ p: 2, bgcolor: 'background.surface', borderBottom: '1px solid', borderColor: 'divider' }}>
            <EmailStatusSummary jobId={jobId} />
          </Box>

          {/* Activity History */}
          <Box sx={{ p: 2 }}>
            <EmailActivityHistory
              jobId={jobId}
              onViewAttempt={attemptId => {
                setSelectedAttempt({ id: attemptId } as EmailAttempt);
                setEmailPreviewModalOpen(true);
              }}
            />
          </Box>
        </>
      )}

      <ActionDialog
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        title={confirmAction?.kind === 'schedule' ? 'Schedule campaign' : 'Send campaign'}
        description={confirmAction && confirmDescription(confirmAction)}
        reasonPresets={[]}
        reasonRequired={false}
        confirmLabel={
          confirmAction?.kind === 'schedule'
            ? `Schedule for ${recipientsLabel(confirmAction.recipientCount)}`
            : `Send to ${recipientsLabel(confirmAction?.recipientCount ?? 0)}`
        }
        tone="danger"
        typedConfirm={
          confirmAction?.audience === 'external' && confirmAction.recipientCount >= TYPED_CONFIRM_RECIPIENT_THRESHOLD
            ? {
                expected: String(confirmAction.recipientCount),
                noun: 'recipient count',
                lead: 'Sent email cannot be recalled.',
              }
            : undefined
        }
        pending={isSendBusy}
        onConfirm={async () => {
          if (!confirmAction) return;
          const { recipientCount, audience } = confirmAction;
          // Only a send outside the staff domains carries the confirmed count (campaignSendSafeguards).
          const confirmed = audience === 'external' ? recipientCount : undefined;
          // Both handlers report their own failures in place, so the dialog closes either way.
          await runExclusive(() =>
            confirmAction.kind === 'schedule'
              ? handleSchedule(confirmAction.scheduledAt, confirmed)
              : handleSend(confirmed)
          );
          setConfirmAction(null);
        }}
        data-testid="email-job-send-confirm-dialog"
      >
        <EmailCampaignSenderSummary
          resolvedSender={confirmAction?.kind === 'schedule' ? savedSender : selectedSender}
          testIdPrefix="email-job-confirm-sender"
        />
      </ActionDialog>

      {/* Email Preview Modal */}
      <EmailPreviewModal
        open={emailPreviewModalOpen}
        onClose={() => {
          setEmailPreviewModalOpen(false);
          setSelectedAttempt(null);
        }}
        attemptId={selectedAttempt?.id || null}
      />

      <AdminDialog
        open={viewUsersModalOpen}
        onClose={() => setViewUsersModalOpen(false)}
        title={`Recipients (${recipientPreviewData?.eligibleCount ?? 0} total)`}
        width={600}
        data-testid="email-job-recipients-dialog"
      >
        <Stack gap={2}>
          {recipientPreviewData?.hasMore && (
            <Alert color="neutral" variant="soft">
              Showing first {recipientPreviewData.recipients.length} of{' '}
              {recipientsLabel(recipientPreviewData.eligibleCount)}
              for preview.
            </Alert>
          )}
          <Input
            size="sm"
            placeholder="Search by email or name..."
            value={viewUsersSearch}
            onChange={e => setViewUsersSearch(e.target.value)}
            startDecorator={<SearchIcon />}
          />
          <DataTable
            label="Recipients"
            testId="email-job-recipients-table"
            rows={filteredViewUsersRecipients}
            columns={recipientColumns}
            getRowId={getRecipientId}
            pageResetKey={viewUsersSearch}
            maxHeight="55vh"
            minWidth="16rem"
            onRetry={handlePreviewRecipients}
            empty={renderRecipientsEmpty('email-job-recipients-table')}
          />
        </Stack>
      </AdminDialog>

      <AdminDialog
        open={fullscreenPreviewOpen}
        onClose={() => setFullscreenPreviewOpen(false)}
        title="Email preview"
        width={1200}
        data-testid="email-job-fullscreen-preview-dialog"
      >
        <Box sx={{ height: 'calc(100vh - 200px)', minHeight: 420, display: 'flex', flexDirection: 'column' }}>
          <EmailRecipientPreview
            jobId={jobId}
            isDirty={hasUnsavedChanges}
            isTestMode={formData.isTestMode}
            currentUserId={currentUser?.id}
            sampleRecipients={recipientPreviewData?.recipients}
            selection={previewRecipient}
            onSelectionChange={setPreviewRecipient}
            frameTitle="Email Preview Fullscreen"
            testIdPrefix="email-job-fullscreen-preview"
          />
        </Box>
      </AdminDialog>
    </Box>
  );
}
