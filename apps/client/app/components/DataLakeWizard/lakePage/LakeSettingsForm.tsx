import {
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Modal,
  ModalDialog,
  Option,
  Radio,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Textarea,
  Typography,
} from '@mui/joy';
import type { LakeVisibilityChoice } from '@client/app/hooks/data/dataLakes';
import {
  DATA_LAKE_GROUNDING_MODES,
  DATA_LAKE_ORIGINS,
  DEFAULT_DATA_LAKE_GROUNDING_MODE,
  DEFAULT_DATA_LAKE_ORIGIN,
  DEFAULT_PASSAGE_TOKEN_TARGET,
  MIN_PASSAGE_TOKEN_TARGET,
  OVERSIZED_PASSAGE_TOKEN_THRESHOLD,
} from '@bike4mind/common';
import type { DataLakeGroundingMode, DataLakeOrigin } from '@bike4mind/common';
import { TestLakeScopeDialog } from '../TestLakeScopeDialog';
import type { LakeSettingsFormState } from './useLakeSettingsForm';

/** Human-facing labels + helper copy for the grounding-mode picker, keyed by the shared enum. */
const GROUNDING_MODE_LABELS: Record<DataLakeGroundingMode, string> = {
  retrieve: 'Retrieve (recommended)',
  inline: 'Inline into the prompt',
  'auto-by-size': 'Auto (decide by size)',
};

/** Human-facing labels for the origin picker, keyed by the shared enum. */
const ORIGIN_LABELS: Record<DataLakeOrigin, string> = {
  curated: 'Curated',
  'connector-fed': 'Connector-fed',
};

const ownerOnlyMsg = "Only the lake's owner can change who it is shared with.";

/**
 * Joy's Select portals its listbox but keeps it in the dialog's React tree, so the Escape that closes an
 * open listbox bubbles on to the Modal or Drawer as well. Focus stays on the Select button while it is
 * open, and its aria-expanded has not re-rendered yet when the dialog sees the key.
 */
export const isEscapeFromOpenListbox = (event: unknown): boolean => {
  const target = (event as { target?: unknown } | null)?.target;
  return target instanceof Element && !!target.closest('[aria-expanded="true"], [role="listbox"]');
};

/** The lake settings fields, driven by `useLakeSettingsForm`. */
export function LakeSettingsForm({ form }: { form: LakeSettingsFormState }) {
  const { lake, fields, visibility, hasGate, draftHasGate, canShareToOrg } = form;
  const {
    name,
    description,
    requiredUserTag,
    requiredEntitlement,
    systemPrompt,
    injectPromptForReaders,
    preferredSystemPromptId,
    groundingMode,
    origin,
    lakeMemoryEnabled,
    requiredPassageTokenTarget,
    draftVisibility,
  } = fields;
  const activatable = form.activatablePrompts;
  // The bound prompt's <Option> may be absent: the allowlist loads async (not there on first open),
  // or an admin delisted a prompt this lake was bound to. A controlled Joy Select whose value has
  // no matching <Option> resolves the value to '' and fires onChange - which would silently clear
  // the binding on the next save. Track whether the current value is represented so we can always
  // render an Option for it (see the fallback Option below).
  const boundPromptListed = activatable.some(prompt => prompt.promptId === preferredSystemPromptId);

  return (
    <Stack gap={2} sx={{ mt: 1 }}>
      <FormControl required>
        <FormLabel>Name</FormLabel>
        <Input value={name} onChange={e => fields.setName(e.target.value)} data-testid="datalake-settings-name" />
      </FormControl>
      <FormControl>
        <FormLabel>Description</FormLabel>
        <Textarea
          minRows={2}
          maxRows={5}
          value={description}
          onChange={e => fields.setDescription(e.target.value)}
          data-testid="datalake-settings-description"
        />
      </FormControl>
      <FormControl>
        <FormLabel>Visibility</FormLabel>
        <RadioGroup
          orientation="horizontal"
          value={draftVisibility}
          onChange={e => fields.setDraftVisibility(e.target.value as LakeVisibilityChoice)}
          data-testid="datalake-settings-visibility"
        >
          {/* Non-owner rules must stay in sync with setLakeVisibility's owner-only checks (b4m-core/services). */}
          <Radio
            value="private"
            label="Private"
            disabled={
              form.visibilityPending || (!lake?.isOwn && visibility !== 'private' && !!lake?.organizationId && hasGate)
            }
          />
          <Radio
            value="organization"
            label="Organization"
            disabled={
              form.visibilityPending ||
              (!canShareToOrg && visibility !== 'organization') ||
              (!lake?.isOwn && visibility !== 'organization')
            }
            data-testid="datalake-settings-visibility-org"
          />
          <Radio
            value="public"
            label="Public"
            disabled={
              form.visibilityPending ||
              ((hasGate || draftHasGate) && visibility !== 'public') ||
              (!lake?.isOwn && visibility !== 'public')
            }
            data-testid="datalake-settings-visibility-public"
          />
        </RadioGroup>
        <FormHelperText>
          {draftVisibility === 'public'
            ? 'Public \u2014 readable by everyone across the app. Only you can manage or add files.'
            : hasGate || draftHasGate
              ? "This lake has an access gate, so it can't be made public. Clear the gate below and save, then reopen settings to make it public."
              : draftVisibility === 'organization'
                ? `Shared with everyone in ${form.lakeOrgName ?? 'your organization'}.`
                : canShareToOrg
                  ? `Private. \u201COrganization\u201D scopes it to \u201C${form.activeOrgName}\u201D; \u201CPublic\u201D exposes it to everyone.`
                  : form.belongsToOrg
                    ? 'Private. Switch to your team account (the profile card at the bottom left) to share with your organization, or make it public.'
                    : 'Private. Make it public to share with everyone, or join an organization to share with a team.'}
        </FormHelperText>
        {form.visibilityError && (
          <FormHelperText data-testid="datalake-settings-visibility-error" sx={{ color: 'danger.plainColor' }}>
            {form.visibilityError}
          </FormHelperText>
        )}
        {lake && !lake.isOwn && (
          <FormHelperText data-testid="datalake-settings-visibility-owner-only">{ownerOnlyMsg}</FormHelperText>
        )}
      </FormControl>
      {/* Editor-only: the wording steers every answer drawn from this lake, but a user
          who can merely read the lake must never see it - so this renders off the
          server-computed manage flag, and the server withholds the text from everyone
          else regardless of what the client does with it. */}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>System prompt</FormLabel>
          <Textarea
            minRows={3}
            maxRows={10}
            value={systemPrompt}
            onChange={e => fields.setSystemPrompt(e.target.value)}
            placeholder="e.g. Answer only from this lake's documents, and always cite the source file."
            data-testid="datalake-systemprompt-input"
          />
          <FormHelperText data-testid="datalake-systemprompt-help">
            {`Extra instructions added to answers on turns that pull content from this lake, and never on turns that don't use it. They reach you, anyone holding an owner or curator grant on this lake, members of its organization, and a manager testing it in a scoped session. Users given read-only access by tag or entitlement don't get them unless you turn on "Apply to readers". Users with only a reader grant never get them. Your organization's prompt stays authoritative on conflict. Only people who can manage this lake can read this text.${
              // Count what SAVE will persist (trimmed), not the raw field contents.
              systemPrompt.trim() ? ` (${systemPrompt.trim().length} characters)` : ''
            }`}
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <Box>
            <FormLabel>Apply to readers</FormLabel>
            <FormHelperText data-testid="datalake-reader-prompt-toggle-help" sx={{ mt: 0 }}>
              {requiredUserTag.trim() || requiredEntitlement.trim()
                ? 'Also apply the system prompt for users who reach this lake by its access tag or entitlement, ' +
                  "but only in chats they've scoped to this lake. They can't read the text."
                : 'Has no effect until this lake has an access tag or required entitlement.'}
            </FormHelperText>
          </Box>
          <Switch
            checked={injectPromptForReaders}
            onChange={e => fields.setInjectPromptForReaders(e.target.checked)}
            slotProps={{ input: { 'data-testid': 'datalake-reader-prompt-toggle' } }}
          />
        </FormControl>
      )}
      {/* Per-lake config, editor-only (canManage). This section is the home for lake-scoped
          session defaults - the preferred prompt and the grounding mode - so new fields
          join here rather than spawning a second config surface. */}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Preferred prompt</FormLabel>
          <Select
            value={preferredSystemPromptId}
            onChange={(_e, value) => fields.setPreferredSystemPromptId(value ?? '')}
            data-testid="datalake-preferred-prompt-select"
            slotProps={{ button: { 'data-testid': 'datalake-preferred-prompt-button' } }}
          >
            <Option value="" data-testid="datalake-preferred-prompt-none">
              None
            </Option>
            {activatable.map(prompt => (
              <Option
                key={prompt.promptId}
                value={prompt.promptId}
                data-testid={`datalake-preferred-prompt-${prompt.promptId}`}
              >
                {prompt.name}
              </Option>
            ))}
            {/* Keep an Option for the currently-bound value so the controlled Select can
                always hold it - otherwise a first-open (list still loading) or a delisted
                prompt collapses the value to '' and a save clears the binding. While the
                list loads we don't have the display name yet, so show a neutral label; a
                genuinely delisted id is shown verbatim so the editor can see it. */}
            {preferredSystemPromptId && !boundPromptListed && (
              <Option value={preferredSystemPromptId} data-testid="datalake-preferred-prompt-bound-fallback">
                {form.promptsLoading ? 'Loading...' : preferredSystemPromptId}
              </Option>
            )}
          </Select>
          <FormHelperText data-testid="datalake-preferred-prompt-help">
            {form.promptsFailed
              ? "Couldn't load the available prompts. Any existing binding is unchanged; reopen settings to try again."
              : 'Applied when someone starts a chat with this lake, unless they picked their own prompt. Leave as None for the default behavior.'}
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Grounding mode</FormLabel>
          <Select
            value={groundingMode}
            onChange={(_e, value) => fields.setGroundingMode(value ?? DEFAULT_DATA_LAKE_GROUNDING_MODE)}
            data-testid="datalake-grounding-mode-select"
            slotProps={{ button: { 'data-testid': 'datalake-grounding-mode-button' } }}
          >
            {DATA_LAKE_GROUNDING_MODES.map(mode => (
              <Option key={mode} value={mode} data-testid={`datalake-grounding-mode-${mode}`}>
                {GROUNDING_MODE_LABELS[mode]}
              </Option>
            ))}
          </Select>
          <FormHelperText data-testid="datalake-grounding-mode-help">
            How a chat started with this lake uses its documents. Retrieve searches the lake on demand (same for owners
            and readers); Inline pastes the documents into the prompt; Auto decides by corpus size.
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Origin</FormLabel>
          <Select
            value={origin}
            onChange={(_e, value) => fields.setOrigin(value ?? DEFAULT_DATA_LAKE_ORIGIN)}
            data-testid="datalake-settings-origin-select"
            slotProps={{ button: { 'data-testid': 'datalake-settings-origin-button' } }}
          >
            {DATA_LAKE_ORIGINS.map(value => (
              <Option key={value} value={value} data-testid={`datalake-settings-origin-${value}`}>
                {ORIGIN_LABELS[value]}
              </Option>
            ))}
          </Select>
          <FormHelperText data-testid="datalake-settings-origin-help">
            Connector-fed lakes accept content a connected source (a Drive folder or GitHub repository) adds on its own;
            curated lakes accept only files someone adds by hand. Either way, a connected source can still remove files
            it previously added.
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <Box>
            <FormLabel>Lake memory</FormLabel>
            <FormHelperText data-testid="datalake-memory-toggle-help" sx={{ mt: 0 }}>
              {form.lakeMemoryPlatformEnabled
                ? "Extract a reusable fact profile from this lake's documents, so chats grounded " +
                  'in it can draw on more than the passages retrieved for a single question.'
                : 'Lake memory is currently disabled platform-wide. Your choice is saved but stays ' +
                  'inert until it is turned back on.'}
            </FormHelperText>
          </Box>
          <Switch
            checked={lakeMemoryEnabled}
            onChange={e => fields.setLakeMemoryEnabled(e.target.checked)}
            slotProps={{ input: { 'data-testid': 'datalake-memory-toggle' } }}
          />
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl error={form.targetInvalid}>
          <FormLabel>Required passage size</FormLabel>
          <Input
            type="number"
            value={requiredPassageTokenTarget}
            onChange={e => fields.setRequiredPassageTokenTarget(e.target.value)}
            placeholder={`Inherit the default (${DEFAULT_PASSAGE_TOKEN_TARGET})`}
            slotProps={{
              input: {
                min: MIN_PASSAGE_TOKEN_TARGET,
                max: OVERSIZED_PASSAGE_TOKEN_THRESHOLD,
                step: 1,
                'data-testid': 'datalake-passage-target-input',
              },
            }}
          />
          <FormHelperText data-testid="datalake-passage-target-help">
            {form.targetInvalid
              ? `Enter a whole number between ${MIN_PASSAGE_TOKEN_TARGET} and ${OVERSIZED_PASSAGE_TOKEN_THRESHOLD}, or leave blank to inherit the default.`
              : 'How large this lake needs its documents chunked, in tokens. Leave blank to inherit the platform ' +
                'default - a lake that inherits is measured by health but never repaired, so setting a value here is ' +
                'what enables "Converge to policy". Changing it does not re-chunk anything on its own.'}
          </FormHelperText>
        </FormControl>
      )}
      <FormControl>
        <FormLabel>Access tag</FormLabel>
        <Input
          value={requiredUserTag}
          onChange={e => fields.setRequiredUserTag(e.target.value)}
          placeholder="e.g. LegalTeam"
          data-testid="datalake-settings-usertag"
        />
        <FormHelperText data-testid="datalake-settings-usertag-help">
          {form.clearingUserTag
            ? `Saving removes the \u201C${lake?.requiredUserTag}\u201D gate. Access then follows Visibility above.`
            : 'Users must hold this tag to access the lake. Leave blank for no tag gate.'}
        </FormHelperText>
      </FormControl>
      <FormControl>
        <FormLabel>Required entitlement</FormLabel>
        <Input
          value={requiredEntitlement}
          onChange={e => fields.setRequiredEntitlement(e.target.value)}
          placeholder="e.g. product:pro"
          data-testid="datalake-settings-entitlement"
        />
        <FormHelperText data-testid="datalake-settings-entitlement-help">
          {form.clearingEntitlement
            ? `Saving removes the \u201C${lake?.requiredEntitlement}\u201D gate. Access then follows Visibility above.`
            : 'Namespaced key (e.g. \u201Cproduct:pro\u201D). Leave blank for no entitlement gate.'}
        </FormHelperText>
      </FormControl>
      {form.widensAsNonOwner && (
        <FormHelperText sx={{ color: 'danger.plainColor' }} data-testid="datalake-settings-gate-owner-only">
          {ownerOnlyMsg}
        </FormHelperText>
      )}
    </Stack>
  );
}

/** Save, Cancel and "Test this lake": they apply to the settings form only, never to a read-only tab. */
export function LakeSettingsFormActions({ form }: { form: LakeSettingsFormState }) {
  const { lake } = form;
  return (
    <DialogActions>
      <Button
        variant="solid"
        color="primary"
        loading={form.savePending}
        disabled={form.saveDisabled}
        onClick={form.handleSave}
        data-testid="datalake-settings-save-btn"
      >
        Save
      </Button>
      <Button variant="plain" color="neutral" onClick={form.cancel}>
        Cancel
      </Button>
      {lake?.canManage && (
        <Button
          variant="outlined"
          color="neutral"
          onClick={form.openTestScope}
          data-testid={`datalake-settings-test-btn-${lake.id}`}
          sx={{ mr: 'auto' }}
        >
          Test this lake
        </Button>
      )}
    </DialogActions>
  );
}

/** The form's own dialogs: the test-scope picker, the discard confirm and the publish confirm. */
export function LakeSettingsFormDialogs({ form }: { form: LakeSettingsFormState }) {
  const { lake } = form;
  return (
    <>
      {form.testScopeOpen && lake && (
        <TestLakeScopeDialog
          anchorLakeId={lake.id}
          onClose={form.closeTestScope}
          onConfirm={form.handleConfirmTestScope}
          confirming={form.startingTestChat}
        />
      )}
      <Modal open={form.confirmDiscardOpen} onClose={form.keepEditing}>
        <ModalDialog role="alertdialog" data-testid="datalake-discard-confirm" sx={{ maxWidth: '28rem' }}>
          <DialogTitle>Discard unsaved changes?</DialogTitle>
          <DialogContent>Your edits to this data lake have not been saved.</DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="danger"
              onClick={form.discardAndClose}
              data-testid="datalake-discard-confirm-btn"
            >
              Discard
            </Button>
            <Button variant="plain" color="neutral" onClick={form.keepEditing} data-testid="datalake-discard-keep-btn">
              Keep editing
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
      <Modal open={form.confirmPublicOpen} onClose={form.cancelPublic}>
        <ModalDialog role="alertdialog" data-testid="datalake-publish-confirm" sx={{ maxWidth: '28rem' }}>
          <DialogTitle>Make this data lake public?</DialogTitle>
          <DialogContent>
            Every file in <b>{lake?.name}</b> becomes readable by all users across the app, in every organization. You
            stay the only person who can manage or add files, and you can switch it back to private at any time.
            {form.lakeFollowEnabled && (
              <Typography level="body-sm" sx={{ mt: 1 }} data-testid="datalake-publish-confirm-discover-note">
                People can find it in Discover and follow it. Its Discover card also shows up to three of its trusted
                research sites.
              </Typography>
            )}
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="danger"
              loading={form.visibilityPending}
              data-testid="datalake-publish-confirm-btn"
              onClick={form.confirmPublic}
            >
              Make public
            </Button>
            <Button variant="plain" color="neutral" onClick={form.cancelPublic}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
    </>
  );
}
