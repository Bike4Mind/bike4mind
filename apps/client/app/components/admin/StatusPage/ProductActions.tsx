import { useState } from 'react';
import { FormControl, FormHelperText, FormLabel, Input, ListDivider, MenuItem, Stack, Typography } from '@mui/joy';
import { isFullAdmin } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import {
  isEgressRequired,
  useClearProductEgress,
  usePublishProduct,
  useRetireProduct,
  useSetProductEgress,
  type StatusProduct,
} from '@client/app/hooks/data/statusPage';
import {
  ADMIN_REASON_PRESETS,
  ActionDialog,
  RowActionsMenu,
  useFullAdminOnlyReason,
  useMissingAdminPermission,
} from '../shared';
import { lacksDependency, needsEgress } from './statusPageLabels';
import { WriteErrorAlert } from './statusWriteErrors';

export type ProductDialogMode = 'edit' | 'publish' | 'egress' | 'clearEgress' | 'retire';

const EGRESS_FIRST = 'A full administrator must set egress before this product can be published.';
const DEPENDENCY_FIRST = 'Add at least one component this product runs on before publishing it.';

const splitList = (value: string): string[] =>
  value
    .split(/[\s,]+/)
    .map(item => item.trim())
    .filter(Boolean);

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

/** The one row menu for a product, shared by the table and the drawer. Egress items are for full admins. */
export function ProductActionsMenu({
  product,
  testPrefix,
  onAction,
}: {
  product: StatusProduct;
  testPrefix: string;
  onAction: (mode: ProductDialogMode) => void;
}) {
  const { currentUser } = useUser();
  const fullAdmin = isFullAdmin(currentUser);
  const manageMissing = useMissingAdminPermission('status:manage');
  if (product.retiredAt) return null;
  const fullOnly = fullAdmin ? '' : ' (full admins only)';
  return (
    <RowActionsMenu
      testId={`${testPrefix}-${product.key}`}
      ariaLabel={`Actions for ${product.name}`}
      disabled={!!manageMissing}
      stopRowClick
    >
      <MenuItem onClick={() => onAction('edit')} data-testid={`status-product-edit-${product.key}`}>
        Edit product
      </MenuItem>
      {product.lifecycle === 'pending' && (
        <MenuItem onClick={() => onAction('publish')} data-testid={`status-product-publish-${product.key}`}>
          Publish product
        </MenuItem>
      )}
      <MenuItem
        disabled={!fullAdmin}
        onClick={() => onAction('egress')}
        data-testid={`status-product-egress-${product.key}`}
      >
        {product.egress ? 'Change egress' : 'Set egress'}
        {fullOnly}
      </MenuItem>
      {product.egress && (
        <MenuItem
          disabled={!fullAdmin}
          onClick={() => onAction('clearEgress')}
          data-testid={`status-product-clear-egress-${product.key}`}
        >
          Clear egress{fullOnly}
        </MenuItem>
      )}
      <ListDivider />
      <MenuItem onClick={() => onAction('retire')} data-testid={`status-product-retire-${product.key}`}>
        Retire product
      </MenuItem>
    </RowActionsMenu>
  );
}

type ActionProps = {
  product: StatusProduct;
  mode: Exclude<ProductDialogMode, 'edit'>;
  onClose: () => void;
  onDone: (product: StatusProduct, message: string) => void;
};

/** Publish, egress and retirement. Mount it only while open: its form state resets with each mount. */
export function ProductActionDialog({ product, mode, onClose, onDone }: ActionProps) {
  const publish = usePublishProduct();
  const setEgress = useSetProductEgress();
  const clearEgress = useClearProductEgress();
  const retire = useRetireProduct();
  const fullAdminReason = useFullAdminOnlyReason();
  const [checkUrl, setCheckUrl] = useState(product.egress?.checkUrl ?? '');
  const [hosts, setHosts] = useState(product.egress?.allowedHosts.join(', ') ?? '');
  const [credentialRef, setCredentialRef] = useState(product.egress?.credentialRef ?? '');
  const [error, setError] = useState<unknown>(null);
  const testId = `status-product-${mode === 'clearEgress' ? 'clear-egress' : mode}-dialog`;
  const { key, version } = product;

  const allowedHosts = (() => {
    const listed = splitList(hosts);
    const host = hostOf(checkUrl.trim());
    return listed.length > 0 ? listed : host ? [host] : [];
  })();

  const egressProblem = !/^https:\/\/\S+$/.test(checkUrl.trim())
    ? 'Enter an https check address.'
    : !allowedHosts.includes(hostOf(checkUrl.trim()) ?? '')
      ? 'The allowed hosts must include the check address host.'
      : null;

  const run = async (reason: string) => {
    setError(null);
    try {
      if (mode === 'publish') {
        onDone((await publish.mutateAsync({ key, version })).product, 'Product published.');
      } else if (mode === 'egress') {
        const egress = {
          checkUrl: checkUrl.trim(),
          allowedHosts,
          ...(credentialRef.trim() ? { credentialRef: credentialRef.trim() } : {}),
        };
        onDone((await setEgress.mutateAsync({ key, version, reason, egress })).product, 'Egress saved.');
      } else if (mode === 'clearEgress') {
        onDone((await clearEgress.mutateAsync({ key, version, reason })).product, 'Egress cleared.');
      } else {
        onDone((await retire.mutateAsync({ key, version, reason })).product, 'Product retired.');
      }
    } catch (failure) {
      setError(failure);
      throw failure;
    }
  };

  const copy = {
    publish: {
      title: 'Publish product',
      description: 'The product joins the ecosystem section of the public status page on the next publish.',
      confirm: 'Publish product',
      presets: [] as readonly string[],
      blocked: lacksDependency(product) ? DEPENDENCY_FIRST : needsEgress(product) ? EGRESS_FIRST : null,
    },
    egress: {
      title: product.egress ? 'Change egress' : 'Set egress',
      description: 'Probe traffic for this product may only go to these hosts.',
      confirm: 'Save egress',
      presets: ADMIN_REASON_PRESETS.statusProductEgress,
      blocked: fullAdminReason ?? egressProblem,
    },
    clearEgress: {
      title: 'Clear egress',
      description: 'Probes that call this product stop until egress is set again.',
      confirm: 'Clear egress',
      presets: ADMIN_REASON_PRESETS.statusProductEgressClear,
      blocked: fullAdminReason,
    },
    retire: {
      title: 'Retire product',
      description: 'The product leaves the public page. Its key and public slug stay taken.',
      confirm: 'Retire product',
      presets: ADMIN_REASON_PRESETS.statusProductRetire,
      blocked: null,
    },
  }[mode];

  return (
    <ActionDialog
      open
      onClose={onClose}
      title={copy.title}
      description={copy.description}
      reasonPresets={copy.presets}
      reasonRequired={mode !== 'publish'}
      confirmLabel={copy.confirm}
      tone={mode === 'retire' ? 'danger' : 'neutral'}
      typedConfirm={mode === 'retire' ? { expected: product.key, noun: 'product key' } : undefined}
      blockedReason={copy.blocked}
      pending={publish.isPending || setEgress.isPending || clearEgress.isPending || retire.isPending}
      onConfirm={run}
      data-testid={testId}
    >
      <Stack gap={2}>
        <Typography level="body-sm" sx={{ color: 'admin.ink' }}>
          {product.name}
        </Typography>
        {mode === 'egress' && (
          <>
            <FormControl required>
              <FormLabel>Check address</FormLabel>
              <Input
                value={checkUrl}
                onChange={event => setCheckUrl(event.target.value)}
                placeholder="https://example.com/api/status"
                slotProps={{ input: { 'data-testid': `${testId}-check-url` } }}
              />
            </FormControl>
            <FormControl>
              <FormLabel>Allowed hosts</FormLabel>
              <Input
                value={hosts}
                onChange={event => setHosts(event.target.value)}
                placeholder={hostOf(checkUrl.trim()) ?? 'example.com'}
                slotProps={{ input: { 'data-testid': `${testId}-hosts` } }}
              />
              <FormHelperText>Comma separated. Leave empty to allow only the check address host.</FormHelperText>
            </FormControl>
            <FormControl>
              <FormLabel>Credential name</FormLabel>
              <Input
                value={credentialRef}
                onChange={event => setCredentialRef(event.target.value)}
                slotProps={{ input: { 'data-testid': `${testId}-credential` } }}
              />
              <FormHelperText>The name of a stored secret, never the secret itself.</FormHelperText>
            </FormControl>
          </>
        )}
        {isEgressRequired(error) ? (
          <WriteErrorAlert error={new Error(EGRESS_FIRST)} testId={`${testId}-error`} />
        ) : (
          <WriteErrorAlert error={error} testId={`${testId}-error`} />
        )}
      </Stack>
    </ActionDialog>
  );
}
