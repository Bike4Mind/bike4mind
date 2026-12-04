import { useMemo, useState } from 'react';
import {
  Box,
  Checkbox,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Option,
  Select,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import {
  STATUS_TEMPLATES,
  TEMPLATE_IDS,
  TEMPLATE_PLACEHOLDERS,
  renderTemplate,
  validatePublicText,
  type IncidentClassification,
  type IncidentKind,
  type PublicTextField,
  type TemplateId,
  type TemplatePlaceholder,
  type TextIssue,
} from '@bike4mind/common/status';
import { useClientConfig } from '@client/app/hooks/data/clientConfig';

const PLACEHOLDER_LABELS: Record<TemplatePlaceholder, string> = {
  component: 'Component',
  scope: 'Who is affected',
  workaround: 'Workaround',
  nextUpdate: 'Next update',
};

/** The link allowlist belongs to the deployment, so only the server can judge a link: it answers with that warning. */
const SERVER_ONLY_WARNING = 'link_plain_text';
// Stable identity, so the memoized check below is not rebuilt on every render.
const NO_ISSUES: readonly TextIssue[] = [];

export interface PublicTextCheck {
  errors: TextIssue[];
  warnings: TextIssue[];
  acknowledged: string[];
  setAcknowledged: (code: string, on: boolean) => void;
  /** Warnings the server raised that the local check cannot see. */
  addServerWarnings: (warnings: readonly TextIssue[]) => void;
  /** Why this text cannot be saved yet, or null. */
  blockedReason: string | null;
}

/** Runs the shared text policy as the author types: errors block, warnings need an acknowledgement. */
export function usePublicTextCheck(
  field: PublicTextField,
  value: string,
  classification: IncidentClassification,
  options: { optional?: boolean } = {}
): PublicTextCheck {
  const [ackedCodes, setAckedCodes] = useState<ReadonlySet<string>>(new Set());
  const [serverRaised, setServerRaised] = useState<{ at: string; list: readonly TextIssue[] }>({ at: '', list: [] });
  const supportEmail = useClientConfig().data?.server.support_email || null;
  // Server warnings describe the text as sent, so they lapse the moment it changes.
  const serverWarnings = serverRaised.at === value ? serverRaised.list : NO_ISSUES;

  return useMemo(() => {
    const skip = options.optional && value.trim() === '';
    const result = skip ? null : validatePublicText(field, value, { linkHosts: [], classification, supportEmail });
    const errors = result?.errors ?? [];
    const local = (result?.warnings ?? []).filter(warning => warning.code !== SERVER_ONLY_WARNING);
    const warnings = [...local, ...serverWarnings.filter(extra => !local.some(warning => warning.code === extra.code))];
    const acknowledged = warnings.filter(warning => ackedCodes.has(warning.code)).map(warning => warning.code);
    const unacknowledged = warnings.filter(warning => !ackedCodes.has(warning.code));
    const blockedReason =
      errors[0]?.message ?? (unacknowledged.length > 0 ? 'Acknowledge the text warnings to continue.' : null);
    return {
      errors,
      warnings,
      acknowledged,
      blockedReason,
      setAcknowledged: (code, on) =>
        setAckedCodes(previous => {
          const next = new Set(previous);
          if (on) next.add(code);
          else next.delete(code);
          return next;
        }),
      addServerWarnings: extra =>
        setServerRaised(previous => ({
          at: value,
          list: previous.at === value ? [...previous.list, ...extra] : extra,
        })),
    };
  }, [field, value, classification, options.optional, ackedCodes, serverWarnings, supportEmail]);
}

export function PublicTextEditor({
  label,
  value,
  onChange,
  check,
  multiline = false,
  kind,
  classification,
  templateStatuses,
  rows = 5,
  disabled,
  preview = false,
  'data-testid': testId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  check: PublicTextCheck;
  multiline?: boolean;
  /** With `classification`, offers the matching templates for an update body. */
  kind?: IncidentKind;
  classification?: IncidentClassification;
  /** Limits the templates to these update statuses; omitted offers every template of the kind. */
  templateStatuses?: readonly string[];
  rows?: number;
  disabled?: boolean;
  /** Shows the raw text as typed, with no markup or link rendering. */
  preview?: boolean;
  'data-testid': string;
}) {
  const [templateId, setTemplateId] = useState<TemplateId | null>(null);
  const [values, setValues] = useState<Partial<Record<TemplatePlaceholder, string>>>({});

  const templates = kind
    ? TEMPLATE_IDS.map(id => STATUS_TEMPLATES[id]).filter(
        template =>
          template.kind === kind &&
          template.classification === (classification ?? 'standard') &&
          (!templateStatuses || templateStatuses.includes(template.status))
      )
    : [];
  const placeholders = templateId
    ? TEMPLATE_PLACEHOLDERS.filter(name => STATUS_TEMPLATES[templateId].body.includes(`{${name}}`))
    : [];

  const applyTemplate = (id: TemplateId, nextValues: Partial<Record<TemplatePlaceholder, string>>) => {
    onChange(renderTemplate(id, nextValues).text);
  };

  return (
    <Stack gap={1}>
      {templates.length > 0 && (
        <FormControl>
          <FormLabel>Template</FormLabel>
          <Select
            size="sm"
            placeholder="Start from a template"
            value={templateId}
            disabled={disabled}
            onChange={(_, next) => {
              const id = next as TemplateId | null;
              setTemplateId(id);
              setValues({});
              if (id) applyTemplate(id, {});
            }}
            slotProps={{ button: { 'data-testid': `${testId}-template-select` } }}
          >
            {templates.map(template => (
              <Option key={template.id} value={template.id} data-testid={`${testId}-template-${template.id}`}>
                {template.label}
              </Option>
            ))}
          </Select>
        </FormControl>
      )}
      {templateId && placeholders.length > 0 && (
        <Stack direction="row" flexWrap="wrap" gap={1} data-testid={`${testId}-placeholders`}>
          {placeholders.map(name => (
            <FormControl key={name} size="sm" sx={{ flex: '1 1 160px' }}>
              <FormLabel>{PLACEHOLDER_LABELS[name]}</FormLabel>
              <Input
                value={values[name] ?? ''}
                disabled={disabled}
                slotProps={{ input: { 'data-testid': `${testId}-placeholder-${name}` } }}
                onChange={event => {
                  const next = { ...values, [name]: event.target.value };
                  setValues(next);
                  applyTemplate(templateId, next);
                }}
              />
            </FormControl>
          ))}
        </Stack>
      )}
      <FormControl error={check.errors.length > 0}>
        <FormLabel>{label}</FormLabel>
        {multiline ? (
          <Textarea
            minRows={rows}
            maxRows={14}
            value={value}
            disabled={disabled}
            slotProps={{ textarea: { 'data-testid': `${testId}-input` } }}
            onChange={event => {
              setTemplateId(null);
              onChange(event.target.value);
            }}
          />
        ) : (
          <Input
            value={value}
            disabled={disabled}
            slotProps={{ input: { 'data-testid': `${testId}-input` } }}
            onChange={event => onChange(event.target.value)}
          />
        )}
        {check.errors.map(issue => (
          <FormHelperText key={`${issue.code}-${issue.match ?? ''}`} data-testid={`${testId}-error-${issue.code}`}>
            {issue.message}
          </FormHelperText>
        ))}
      </FormControl>
      {preview && value.trim() !== '' && (
        <Box
          data-testid={`${testId}-preview`}
          sx={{ border: '1px dashed', borderColor: 'admin.border', borderRadius: 'sm', p: 1 }}
        >
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            Raw text
          </Typography>
          <Typography level="body-sm" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {value}
          </Typography>
        </Box>
      )}
      {check.warnings.map(warning => (
        <Checkbox
          key={warning.code}
          size="sm"
          checked={check.acknowledged.includes(warning.code)}
          disabled={disabled}
          onChange={event => check.setAcknowledged(warning.code, event.target.checked)}
          slotProps={{ input: { 'data-testid': `${testId}-warning-${warning.code}` } }}
          label={
            <Typography level="body-sm">
              {warning.message}
              {warning.match ? ` (${warning.match})` : ''}. Publish anyway.
            </Typography>
          }
        />
      ))}
    </Stack>
  );
}
