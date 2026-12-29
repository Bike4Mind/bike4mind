import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, DialogContent, FormControl, FormLabel, Input, Stack, Typography } from '@mui/joy';
import { AdminDialog, AdminDialogFooter } from './AdminDialog';
import {
  adminReasonHint,
  type AdminReasonDraft,
  EMPTY_ADMIN_REASON,
  composeAdminReason,
  isAdminReasonComplete,
} from './adminReason';
import { ReasonPicker } from './ReasonPicker';
import { Kbd } from './Kbd';

export type TypedConfirm = {
  /** The exact text the admin must type, e.g. the account email. */
  expected: string;
  /** What `expected` is, for the label: "Type the email address to confirm". */
  noun: string;
  /** The sentence before "Type ... to confirm."; defaults to "This cannot be undone." */
  lead?: string;
};

export type ActionDialogProps = {
  open: boolean;
  onClose: () => void;
  /** Verb phrase naming the command: "Adjust credits", "Delete user". */
  title: string;
  /** The consequence in one or two sentences. */
  description?: React.ReactNode;
  /** Before/after preview, a bulk dry-run summary, or extra inputs the command needs. */
  children?: React.ReactNode;
  reasonPresets: readonly string[];
  /** False while the endpoint has no reason field; see ReasonPicker's `audited`. */
  reasonAudited?: boolean;
  /** For an endpoint whose own note rule is looser than the shared admin reason; see isAdminReasonComplete. */
  reasonMinLength?: number;
  reasonRequired?: boolean;
  /** Replaces the reason field's default placeholder. */
  reasonPlaceholder?: string;
  /** Replaces the default text, under the field and beside the buttons, while the reason is incomplete. */
  reasonHint?: string;
  /** Opens with focus in the reason field instead of on the dialog. */
  reasonAutoFocus?: boolean;
  /** Repeats the consequence where it helps: "Set balance to 0". */
  confirmLabel: string;
  /**
   * Receives the composed audit reason. The caller closes the dialog once the write succeeds and
   * surfaces its own failures: a rejection is not caught here and leaves the dialog open.
   */
  onConfirm: (reason: string) => void | Promise<void>;
  /**
   * Solid danger is reserved for this final confirm of a destructive command. Also set as the confirm
   * button's `data-tone`, so a test reads the tone without matching Joy's color class.
   */
  tone?: 'neutral' | 'danger';
  /** Why the caller's own inputs block the commit, shown in place; `null` when they are ready. */
  blockedReason?: string | null;
  /** Irreversible commands: the admin types `expected` before the commit unlocks. */
  typedConfirm?: TypedConfirm;
  /** Opens with focus in the typed-confirm input, for a dialog with no reason or other field before it. */
  typedAutoFocus?: boolean;
  pending?: boolean;
  /**
   * A second commit beside the primary one, gated the same way, e.g. "Save and next" in a review queue.
   * Its button id is `<id>-secondary-btn`; the reason draft is kept for the caller's next item.
   */
  secondaryAction?: {
    label: string;
    onConfirm: (reason: string) => void | Promise<void>;
    /** For a commit that does not use the caller's inputs, so `blockedReason` must not disable it. */
    ignoreBlockedReason?: boolean;
    /** For a commit the typed confirmation does not cover, e.g. a smaller grant beside a large one. */
    skipTypedConfirm?: boolean;
  };
  /**
   * Keeps Cancel enabled while the write is in flight, for a caller whose `onConfirm` stops at
   * `onClose` (a run of writes that checks between them and leaves the rest unsent).
   */
  cancelStopsWrite?: boolean;
  /** Seeds the reason when the dialog opens, still editable: an accepted AI suggestion prefills one. */
  initialReason?: AdminReasonDraft;
  /** Changing it remounts the form, re-seeding `initialReason` and clearing typed input in an open dialog. */
  formKey?: string | number;
  /** Rows the reason note grows to before it scrolls (ReasonPicker default 4). */
  reasonMaxRows?: number;
  /** Derived ids: `<id>-reason-input`, `<id>-confirm-btn`, `<id>-cancel-btn`, `<id>-hint`, `<id>-typed-input`. */
  'data-testid': string;
  /** Overrides individual derived ids where an existing test or page object depends on them. */
  testIds?: Partial<Record<'reason' | 'confirm' | 'typed', string>>;
};

type TypedConfirmFieldProps = {
  typedConfirm: TypedConfirm;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  autoFocus?: boolean;
  expectedTestId: string;
  requiredTestId: string;
  'data-testid': string;
};

function TypedConfirmField({
  typedConfirm,
  value,
  onChange,
  disabled,
  autoFocus,
  expectedTestId,
  requiredTestId,
  'data-testid': testId,
}: TypedConfirmFieldProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  // An effect and not the native autoFocus, for the reason given in ReasonPicker.
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);
  return (
    <FormControl required>
      {/* One inline span: FormLabel is a flex row, which drops bare space text nodes around the code and
        wraps its own required star onto a line of its own after a long name. Typography renders as a
        block, so the code is forced inline, and the star is drawn here on a non-breaking space. */}
      <FormLabel htmlFor={inputId} slotProps={{ asterisk: { sx: { display: 'none' } } }}>
        <span>
          {typedConfirm.lead ?? 'This cannot be undone.'} Type{' '}
          <Typography component="code" fontFamily="code" sx={{ display: 'inline' }} data-testid={expectedTestId}>
            {collapseWhitespace(typedConfirm.expected)}
          </Typography>{' '}
          to confirm.
          <Typography
            component="span"
            aria-hidden="true"
            sx={{ display: 'inline', color: 'var(--FormLabel-asteriskColor)' }}
            data-testid={requiredTestId}
          >
            {'\u00a0*'}
          </Typography>
        </span>
      </FormLabel>
      <Input
        disabled={disabled}
        value={value}
        onChange={event => onChange(event.target.value)}
        autoComplete="off"
        slotProps={{ input: { ref: inputRef, id: inputId, 'data-testid': testId } }}
      />
    </FormControl>
  );
}

/**
 * The one dialog for audited admin writes (DESIGN_GUIDE.md section 4), built on the AdminDialog
 * shell, which supplies the focus trap, Esc to close and focus return to the opener.
 */
// The expected value renders as inline code, which collapses whitespace runs, so match what the admin sees.
const collapseWhitespace = (value: string) => value.replace(/\s+/g, ' ').trim();

export const ActionDialog: React.FC<ActionDialogProps> = props =>
  props.open ? <ActionDialogForm key={props.formKey} {...props} /> : null;

// Mount a fresh form for each open so drafts and request ownership reset together.
const ActionDialogForm: React.FC<ActionDialogProps> = ({
  title,
  onClose,
  description,
  children,
  reasonPresets,
  reasonAudited = true,
  reasonMinLength,
  reasonRequired = true,
  reasonPlaceholder,
  reasonHint: customReasonHint,
  reasonAutoFocus,
  confirmLabel,
  onConfirm,
  tone = 'neutral',
  blockedReason = null,
  typedConfirm,
  typedAutoFocus,
  pending = false,
  secondaryAction,
  cancelStopsWrite = false,
  initialReason = EMPTY_ADMIN_REASON,
  reasonMaxRows,
  'data-testid': testId,
  testIds = {},
}) => {
  const hintId = useId();
  const [reason, setReason] = useState<AdminReasonDraft>(initialReason);
  const [typedValue, setTypedValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const typedMatches = !typedConfirm || collapseWhitespace(typedValue) === collapseWhitespace(typedConfirm.expected);
  const reasonHint =
    reasonRequired && !isAdminReasonComplete(reason, reasonMinLength)
      ? (customReasonHint ?? adminReasonHint(reasonMinLength))
      : null;
  const baseHint =
    reasonHint ?? (!typedMatches && typedConfirm ? `Type the ${typedConfirm.noun} exactly to confirm.` : null);
  const hint = blockedReason ?? baseHint;
  const secondaryBase = secondaryAction?.skipTypedConfirm ? reasonHint : baseHint;
  const secondaryHint = secondaryAction?.ignoreBlockedReason ? secondaryBase : (blockedReason ?? secondaryBase);
  const busy = pending || submitting;

  const handleConfirm = async (
    confirm: (reason: string) => void | Promise<void> = onConfirm,
    blocked: string | null = hint
  ) => {
    if (blocked || busy || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await confirm(composeAdminReason(reason));
    } catch {
      // The caller reports its own failure (toast); a rejection only means the dialog stays open.
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    // Portaled child dialogs must not also submit an enclosing admin command.
    event.stopPropagation();
    void handleConfirm();
  };

  const close = () => {
    if ((pending || submittingRef.current) && !cancelStopsWrite) return;
    onClose();
  };
  const blockPendingEdit = (event: React.SyntheticEvent) => {
    if (pending || submittingRef.current) event.stopPropagation();
  };

  return (
    <AdminDialog
      open
      onClose={close}
      closeDisabled={busy && !cancelStopsWrite}
      title={title}
      width={560}
      data-testid={testId}
    >
      <Stack component="form" noValidate onSubmit={handleSubmit} gap={1}>
        <DialogContent sx={{ gap: 2 }}>
          {description && (
            <Typography level="body-sm" component="div">
              {description}
            </Typography>
          )}
          <fieldset
            disabled={busy}
            aria-busy={busy}
            onChangeCapture={blockPendingEdit}
            onClickCapture={blockPendingEdit}
            onKeyDownCapture={blockPendingEdit}
            style={{ display: 'contents' }}
          >
            {children}
          </fieldset>
          {reasonRequired && (
            <ReasonPicker
              presets={reasonPresets}
              value={reason}
              onChange={setReason}
              disabled={busy}
              audited={reasonAudited}
              minLength={reasonMinLength}
              maxRows={reasonMaxRows}
              placeholder={reasonPlaceholder}
              incompleteHint={customReasonHint}
              autoFocus={reasonAutoFocus}
              data-testid={testIds.reason ?? `${testId}-reason-input`}
            />
          )}
          {typedConfirm && (
            <TypedConfirmField
              typedConfirm={typedConfirm}
              value={typedValue}
              onChange={setTypedValue}
              disabled={busy}
              autoFocus={typedAutoFocus}
              expectedTestId={`${testId}-typed-expected`}
              requiredTestId={`${testId}-typed-required`}
              data-testid={testIds.typed ?? `${testId}-typed-input`}
            />
          )}
        </DialogContent>
        <AdminDialogFooter>
          {hint ? (
            <Typography id={hintId} level="body-sm" data-testid={`${testId}-hint`} sx={{ mr: 'auto' }}>
              {hint}
            </Typography>
          ) : (
            <Typography level="body-xs" sx={{ mr: 'auto', fontWeight: 400 }}>
              <Kbd>Enter</Kbd> to apply
            </Typography>
          )}
          {/* Held while the write is in flight (closing would not cancel it) unless the caller stops at close. */}
          <Button
            variant="plain"
            color="neutral"
            onClick={close}
            disabled={busy && !cancelStopsWrite}
            data-testid={`${testId}-cancel-btn`}
          >
            Cancel
          </Button>
          {secondaryAction && (
            <Button
              variant="outlined"
              color="neutral"
              disabled={!!secondaryHint || busy}
              aria-describedby={secondaryHint ? hintId : undefined}
              onClick={() => void handleConfirm(secondaryAction.onConfirm, secondaryHint)}
              data-testid={`${testId}-secondary-btn`}
            >
              {secondaryAction.label}
            </Button>
          )}
          <Button
            variant="solid"
            color={tone === 'danger' ? 'danger' : 'primary'}
            disabled={!!hint}
            loading={busy}
            aria-describedby={hint ? hintId : undefined}
            type="submit"
            data-tone={tone}
            data-testid={testIds.confirm ?? `${testId}-confirm-btn`}
          >
            {confirmLabel}
          </Button>
        </AdminDialogFooter>
      </Stack>
    </AdminDialog>
  );
};
