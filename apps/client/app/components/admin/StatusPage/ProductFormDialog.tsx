import { useState } from 'react';
import {
  Button,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  Option,
  Select,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import {
  PRODUCT_HOSTING,
  PRODUCT_MONITORING,
  PUBLIC_SLUG_PATTERN,
  type ProductHosting,
  type ProductMonitoring,
} from '@bike4mind/common/status';
import {
  useCreateProduct,
  useEditProduct,
  type ProductFields,
  type ProductSiteInput,
  type StatusProduct,
  type TextWarning,
} from '@client/app/hooks/data/statusPage';
import { ADMIN_REASON_PRESETS, ActionDialog } from '../shared';
import { PRODUCT_HOSTING_LABELS, PRODUCT_MONITORING_LABELS, lacksDependency, needsEgress } from './statusPageLabels';
import { TextWarningsAlert, WriteErrorAlert, classifyWriteFailure } from './statusWriteErrors';

type SiteDraft = { key: string; publicSlug: string; name: string; url: string; probeKeys: string[]; existing: boolean };

type Draft = {
  key: string;
  publicSlug: string;
  name: string;
  description: string;
  homepageUrl: string;
  hosting: ProductHosting;
  monitoring: ProductMonitoring;
  dependsOn: string;
  statusDomains: string;
  linkedClientId: string;
  contactEmail: string;
  internalNotes: string;
  sites: SiteDraft[];
};

const HOST_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const splitList = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map(item => item.trim())
    .filter(Boolean);

function draftOf(product: StatusProduct | undefined, dependsOnSlugs: readonly string[]): Draft {
  return {
    key: product?.key ?? '',
    publicSlug: product?.publicSlug ?? '',
    name: product?.name ?? '',
    description: product?.description ?? '',
    homepageUrl: product?.homepageUrl ?? '',
    hosting: product?.hosting ?? 'external',
    monitoring: product?.monitoring ?? 'manual',
    dependsOn: dependsOnSlugs.join(', '),
    statusDomains: (product?.statusDomains ?? [])
      .filter(domain => !domain.removedAt)
      .map(domain => domain.host)
      .join(', '),
    linkedClientId: product?.linkedClientId ?? '',
    contactEmail: product?.contactEmail ?? '',
    internalNotes: product?.internalNotes ?? '',
    sites: (product?.sites ?? [])
      .filter(site => !site.retiredAt)
      .map(site => ({ ...site, probeKeys: site.probeKeys ?? [], existing: true })),
  };
}

/** Existing sites left out of the form are retired, not dropped, so their keys stay reserved. */
function sitesInput(draft: Draft, product: StatusProduct | undefined): ProductSiteInput[] {
  const kept = draft.sites.map((site, order) => ({
    key: site.key,
    publicSlug: site.publicSlug,
    name: site.name.trim(),
    url: site.url.trim(),
    order,
    probeKeys: site.probeKeys,
  }));
  const keptKeys = new Set(kept.map(site => site.key));
  const retired = (product?.sites ?? [])
    .filter(site => !keptKeys.has(site.key))
    .map(site => ({
      key: site.key,
      publicSlug: site.publicSlug,
      name: site.name,
      url: site.url,
      order: site.order,
      probeKeys: site.probeKeys ?? [],
      retired: true,
    }));
  return [...kept, ...retired];
}

function problemOf(draft: Draft, creating: boolean): string | null {
  if (creating && !PUBLIC_SLUG_PATTERN.test(draft.key)) return 'The key is 3-41 lowercase letters, digits or dashes.';
  if (!PUBLIC_SLUG_PATTERN.test(draft.publicSlug))
    return 'The public slug is 3-41 lowercase letters, digits or dashes.';
  if (!draft.name.trim()) return 'Enter a name.';
  if (draft.homepageUrl.trim() && !/^https:\/\//.test(draft.homepageUrl.trim())) return 'The homepage must be https.';
  for (const site of draft.sites) {
    if (!PUBLIC_SLUG_PATTERN.test(site.publicSlug)) return 'Each site needs a valid slug.';
    if (!site.name.trim()) return 'Each site needs a name.';
    if (!/^https:\/\/\S+$/.test(site.url.trim())) return 'Each site needs an https address.';
  }
  const slugs = draft.sites.map(site => site.publicSlug);
  if (new Set(slugs).size !== slugs.length) return 'Each site needs its own slug.';
  const hosts = splitList(draft.statusDomains);
  if (hosts.some(host => !HOST_NAME_PATTERN.test(host))) return 'Each status domain is a lowercase host name.';
  if (new Set(hosts).size !== hosts.length) return 'List each status domain once.';
  return null;
}

type Props = {
  /** Absent when onboarding a new product. */
  product?: StatusProduct;
  dependsOnSlugs?: readonly string[];
  onClose: () => void;
  onDone: (product: StatusProduct, message: string) => void;
};

/**
 * Onboards or edits a product. Egress is not here: only a full admin sets it, from the row menu.
 * Mount it only while open: its form state resets with each mount.
 */
export function ProductFormDialog({ product, dependsOnSlugs = [], onClose, onDone }: Props) {
  const creating = !product;
  const create = useCreateProduct();
  const edit = useEditProduct();
  const [initial] = useState(() => draftOf(product, dependsOnSlugs));
  const [draft, setDraft] = useState(initial);
  const [warnings, setWarnings] = useState<TextWarning[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const testId = creating ? 'status-product-create-dialog' : 'status-product-edit-dialog';

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) => {
    setDraft(current => ({ ...current, [field]: value }));
    setWarnings(null);
    setAcknowledged(false);
  };
  const setSite = (index: number, patch: Partial<SiteDraft>) =>
    set(
      'sites',
      draft.sites.map((site, i) =>
        i === index ? { ...site, ...patch, ...(site.existing ? {} : keyFrom(patch)) } : site
      )
    );
  const keyFrom = (patch: Partial<SiteDraft>) => (patch.publicSlug !== undefined ? { key: patch.publicSlug } : {});

  const fields = (): ProductFields => ({
    publicSlug: draft.publicSlug,
    name: draft.name.trim(),
    description: draft.description.trim(),
    homepageUrl: draft.homepageUrl.trim(),
    hosting: draft.hosting,
    monitoring: draft.monitoring,
    dependsOn: splitList(draft.dependsOn),
    sites: sitesInput(draft, product),
    statusDomains: splitList(draft.statusDomains),
    linkedClientId: draft.linkedClientId.trim(),
    contactEmail: draft.contactEmail.trim(),
    internalNotes: draft.internalNotes.trim(),
  });

  /** On edit only the fields that changed, since the API audits each one. */
  const changedFields = (): Partial<ProductFields> => {
    const next = fields();
    const before = draftOf(product, dependsOnSlugs);
    const changed: Partial<ProductFields> = {};
    const simple = [
      'publicSlug',
      'name',
      'description',
      'homepageUrl',
      'hosting',
      'monitoring',
      'linkedClientId',
      'contactEmail',
      'internalNotes',
    ] as const;
    for (const field of simple) {
      if (String(next[field] ?? '') !== String(before[field] ?? '').trim()) {
        (changed as Record<string, unknown>)[field] = next[field];
      }
    }
    if (next.dependsOn?.join(',') !== splitList(before.dependsOn).join(',')) changed.dependsOn = next.dependsOn;
    if (JSON.stringify(next.sites) !== JSON.stringify(sitesInput(before, product))) changed.sites = next.sites;
    if (next.statusDomains?.join(',') !== splitList(before.statusDomains).join(',')) {
      changed.statusDomains = next.statusDomains;
    }
    return changed;
  };

  const optional = (input: ProductFields): ProductFields => {
    const copy: Record<string, unknown> = { ...input };
    for (const field of ['description', 'homepageUrl', 'linkedClientId', 'contactEmail', 'internalNotes']) {
      if (copy[field] === '') delete copy[field];
    }
    if (input.statusDomains?.length === 0) delete copy.statusDomains;
    return copy as ProductFields;
  };

  const submit = async (reason: string) => {
    setError(null);
    const acknowledgedWarnings = acknowledged && warnings ? warnings.map(w => w.code) : undefined;
    try {
      if (creating) {
        const result = await create.mutateAsync({
          key: draft.key,
          ...optional(fields()),
          ...(acknowledgedWarnings ? { acknowledgedWarnings } : {}),
        });
        onDone(
          result.product,
          needsEgress(result.product)
            ? 'Product saved as pending. A full administrator sets its egress before it can be published.'
            : 'Product saved as pending. Publish it when it is ready.'
        );
        return;
      }
      const result = await edit.mutateAsync({
        key: product.key,
        version: product.version,
        reason,
        fields: { ...changedFields(), ...(acknowledgedWarnings ? { acknowledgedWarnings } : {}) },
      });
      onDone(result.product, 'Product saved.');
    } catch (failure) {
      const kind = classifyWriteFailure(failure);
      if (kind && 'warnings' in kind) setWarnings(kind.warnings);
      else if (kind) setError(kind.error);
      throw failure;
    }
  };

  const blocked =
    problemOf(draft, creating) ??
    (!creating && Object.keys(changedFields()).length === 0 ? 'Change a field to save.' : null) ??
    (warnings && !acknowledged ? 'Check the text warnings to continue.' : null);

  const input = (field: keyof Draft, label: string, help?: string, required = false, disabled = false) => (
    <FormControl required={required} disabled={disabled}>
      <FormLabel>{label}</FormLabel>
      <Input
        value={draft[field] as string}
        onChange={event => set(field, event.target.value as never)}
        slotProps={{ input: { 'data-testid': `${testId}-${field}` } }}
      />
      {help && <FormHelperText>{help}</FormHelperText>}
    </FormControl>
  );

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={creating ? 'Onboard product' : 'Edit product'}
      description={
        creating
          ? 'The product starts pending and reaches no public page until it is published.'
          : product.lifecycle === 'published'
            ? 'Changes reach the public page on the next publish.'
            : undefined
      }
      reasonPresets={ADMIN_REASON_PRESETS.statusProductEdit}
      reasonRequired={!creating}
      confirmLabel={creating ? 'Save product' : 'Save changes'}
      blockedReason={blocked}
      pending={create.isPending || edit.isPending}
      onConfirm={submit}
      data-testid={testId}
    >
      <Stack gap={2}>
        {creating && input('key', 'Key', 'Internal and permanent.', true)}
        {input('publicSlug', 'Public slug', 'Shown in public addresses.', true)}
        {input('name', 'Name', undefined, true)}
        <FormControl>
          <FormLabel>Description</FormLabel>
          <Textarea
            minRows={2}
            value={draft.description}
            onChange={event => set('description', event.target.value)}
            slotProps={{ textarea: { 'data-testid': `${testId}-description` } }}
          />
        </FormControl>
        {input('homepageUrl', 'Homepage', 'An https address.')}
        <Stack direction={{ xs: 'column', sm: 'row' }} gap={2}>
          <FormControl sx={{ flex: 1 }}>
            <FormLabel>Hosting</FormLabel>
            <Select
              value={draft.hosting}
              onChange={(_, value) => value && set('hosting', value)}
              data-testid={`${testId}-hosting`}
            >
              {PRODUCT_HOSTING.map(value => (
                <Option key={value} value={value}>
                  {PRODUCT_HOSTING_LABELS[value]}
                </Option>
              ))}
            </Select>
          </FormControl>
          <FormControl sx={{ flex: 1 }}>
            <FormLabel>Monitoring</FormLabel>
            <Select
              value={draft.monitoring}
              onChange={(_, value) => value && set('monitoring', value)}
              data-testid={`${testId}-monitoring`}
            >
              {PRODUCT_MONITORING.map(value => (
                <Option key={value} value={value}>
                  {PRODUCT_MONITORING_LABELS[value]}
                </Option>
              ))}
            </Select>
          </FormControl>
        </Stack>
        {needsEgress({ hosting: draft.hosting, monitoring: draft.monitoring, egress: product?.egress }) && (
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-egress-note`}>
            This monitoring calls the product, so a full administrator must set its egress before it is published.
          </Typography>
        )}
        {input('dependsOn', 'Runs on components', 'Component slugs, comma separated.')}
        {lacksDependency({
          hosting: draft.hosting,
          monitoring: draft.monitoring,
          dependsOn: splitList(draft.dependsOn),
        }) && (
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-dependency-note`}>
            A derived product takes its state from these components, so it needs at least one.
          </Typography>
        )}
        <Stack gap={1}>
          <FormLabel>Sites</FormLabel>
          {draft.sites.map((site, index) => (
            <Stack
              key={site.existing ? site.key : `new-${index}`}
              direction={{ xs: 'column', sm: 'row' }}
              gap={1}
              alignItems={{ sm: 'center' }}
              data-testid={`${testId}-site-${index}`}
            >
              <Input
                placeholder="slug"
                value={site.publicSlug}
                onChange={event => setSite(index, { publicSlug: event.target.value })}
                slotProps={{ input: { 'aria-label': 'Site slug', 'data-testid': `${testId}-site-${index}-slug` } }}
                sx={{ flex: 1 }}
              />
              <Input
                placeholder="Name"
                value={site.name}
                onChange={event => setSite(index, { name: event.target.value })}
                slotProps={{ input: { 'aria-label': 'Site name', 'data-testid': `${testId}-site-${index}-name` } }}
                sx={{ flex: 1 }}
              />
              <Input
                placeholder="https://"
                value={site.url}
                onChange={event => setSite(index, { url: event.target.value })}
                slotProps={{ input: { 'aria-label': 'Site address', 'data-testid': `${testId}-site-${index}-url` } }}
                sx={{ flex: 2 }}
              />
              <IconButton
                size="sm"
                variant="plain"
                aria-label={`Remove site ${site.name || index + 1}`}
                onClick={() =>
                  set(
                    'sites',
                    draft.sites.filter((_, i) => i !== index)
                  )
                }
                data-testid={`${testId}-site-${index}-remove`}
              >
                <DeleteOutlineIcon />
              </IconButton>
            </Stack>
          ))}
          <Button
            variant="outlined"
            color="neutral"
            size="sm"
            sx={{ alignSelf: 'flex-start' }}
            onClick={() =>
              set('sites', [
                ...draft.sites,
                { key: '', publicSlug: '', name: '', url: '', probeKeys: [], existing: false },
              ])
            }
            data-testid={`${testId}-add-site`}
          >
            Add site
          </Button>
        </Stack>
        {input(
          'statusDomains',
          'Status domains',
          'Hosts that redirect to this product on the status page, comma separated. A removed host is still checked until it stops redirecting.'
        )}
        {input(
          'linkedClientId',
          'Connected app',
          'Client id of the app it signs in through; its health alerts show here.'
        )}
        {input('contactEmail', 'Contact email')}
        <FormControl>
          <FormLabel>Internal notes</FormLabel>
          <Textarea
            minRows={2}
            value={draft.internalNotes}
            onChange={event => set('internalNotes', event.target.value)}
            slotProps={{ textarea: { 'data-testid': `${testId}-internalNotes` } }}
          />
        </FormControl>
        {warnings && (
          <TextWarningsAlert
            warnings={warnings}
            acknowledged={acknowledged}
            onAcknowledge={setAcknowledged}
            testId={`${testId}-warnings`}
          />
        )}
        <WriteErrorAlert error={error} testId={`${testId}-error`} />
      </Stack>
    </ActionDialog>
  );
}
