import { useState } from 'react';
import { Alert, Button, Drawer, IconButton, Stack, Tooltip, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import {
  useStatusProduct,
  useStatusProducts,
  type StatusProduct,
  type StatusProductProbeResult,
  type StatusProductRow,
} from '@client/app/hooks/data/statusPage';
import { getErrorMessage } from '@client/app/utils/error';
import {
  AdminPermissionAction,
  DataTable,
  Dash,
  EmptyState,
  ErrorState,
  Fact,
  SectionCard,
  StatStrip,
  StatTile,
  StatusChip,
  formatUtc,
  relativeTime,
  useMissingAdminPermission,
  type DataColumn,
} from '../shared';
import { ADMIN_REGION_GAP, adminFocusScope } from '../shared/adminStyles';
import { ProductActionDialog, ProductActionsMenu, type ProductDialogMode } from './ProductActions';
import { ProductFormDialog } from './ProductFormDialog';
import {
  ALERT_RULE_LABELS,
  PROBE_OUTCOME_CHIPS,
  PRODUCT_HOSTING_LABELS,
  PRODUCT_MONITORING_LABELS,
  needsEgress,
  productStateChip,
} from './statusPageLabels';

const muted = { color: 'admin.inkMuted' } as const;

type StatusDomain = NonNullable<StatusProduct['statusDomains']>[number];

const STATUS_DOMAIN_REASON_LABELS: Record<string, string> = {
  unreachable: 'Unreachable',
  not_redirect: 'Not a redirect',
  wrong_target: 'Wrong target',
  missing_marker: 'Missing marker',
  wrong_product: 'Wrong product',
};

function statusDomainChip(domain: StatusDomain): { tone: 'good' | 'warn' | 'neutral'; label: string } {
  const check = domain.lastCheck;
  if (domain.removedAt) {
    if (!check) return { tone: 'neutral', label: 'Removed, not checked' };
    return check.redirectsHere
      ? { tone: 'warn', label: 'Removed, still redirects' }
      : { tone: 'good', label: 'Removed' };
  }
  if (!check) return { tone: 'neutral', label: 'Not checked' };
  if (check.verified) return { tone: 'good', label: 'Verified' };
  return { tone: 'warn', label: STATUS_DOMAIN_REASON_LABELS[check.reason ?? ''] ?? 'Not verified' };
}

const Time = ({ iso, now }: { iso: string | null | undefined; now: number }) => {
  if (!iso) return <Dash />;
  const date = new Date(iso);
  return (
    <Tooltip title={formatUtc(date)}>
      <Typography component="time" dateTime={date.toISOString()} tabIndex={0} level="body-sm" noWrap>
        {relativeTime(date, now)}
      </Typography>
    </Tooltip>
  );
};

type DialogState = { key: string; mode: ProductDialogMode } | { key: null; mode: 'create' };

/** The product registry: onboarding, publishing and retirement, with a drawer per product. */
export function EcosystemView() {
  const query = useStatusProducts(true);
  const manageMissing = useMissingAdminPermission('status:manage');
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mountedAt] = useState(() => Date.now());
  const now = query.dataUpdatedAt || mountedAt;
  const rows = query.data?.products ?? [];
  const dialogRow = dialog?.key ? rows.find(row => row.key === dialog.key) : undefined;

  if (query.error) {
    return (
      <ErrorState
        message="Couldn't load the products."
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }

  const live = rows.filter(row => !row.retiredAt);
  const openAction = (key: string, mode: ProductDialogMode) => {
    setNotice(null);
    setDialog({ key, mode });
  };
  const done = (_product: StatusProduct, message: string) => {
    setDialog(null);
    setNotice(message);
  };

  const columns: readonly DataColumn<StatusProductRow>[] = [
    {
      id: 'name',
      label: 'Product',
      render: row => (
        <Stack gap={0.25} sx={{ minWidth: 0 }}>
          <Typography level="body-sm" noWrap sx={{ color: 'admin.ink' }} title={row.name}>
            {row.name}
          </Typography>
          <Typography level="body-xs" sx={muted} fontFamily="code">
            {row.publicSlug}
          </Typography>
        </Stack>
      ),
    },
    {
      id: 'state',
      label: 'Status',
      width: '8rem',
      render: row => <StatusChip {...productStateChip(row)} data-testid={`status-product-state-${row.key}`} />,
    },
    {
      id: 'monitoring',
      label: 'Monitoring',
      width: '12rem',
      render: row => <Typography level="body-sm">{PRODUCT_MONITORING_LABELS[row.monitoring]}</Typography>,
    },
    {
      id: 'egress',
      label: 'Egress',
      width: '9rem',
      render: row =>
        manageMissing ? (
          <Dash />
        ) : row.egress ? (
          <StatusChip tone="good" label="Set" />
        ) : needsEgress(row) && !row.retiredAt ? (
          <StatusChip tone="warn" label="Needed" data-testid={`status-product-egress-needed-${row.key}`} />
        ) : (
          <Dash />
        ),
    },
    {
      id: 'sites',
      label: 'Sites',
      numeric: true,
      width: '5rem',
      render: row => row.sites.filter(site => !site.retiredAt).length,
    },
  ];

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="status-ecosystem-view">
      {notice && (
        <Alert color="neutral" data-testid="status-ecosystem-notice">
          {notice}
        </Alert>
      )}
      <StatStrip aria-label="Ecosystem key numbers">
        <StatTile
          label="Published"
          value={query.data ? live.filter(r => r.lifecycle === 'published').length : <Dash />}
        />
        <StatTile label="Pending" value={query.data ? live.filter(r => r.lifecycle === 'pending').length : <Dash />} />
        {!manageMissing && (
          <StatTile label="Waiting on egress" value={query.data ? live.filter(needsEgress).length : <Dash />} />
        )}
        <StatTile label="Retired" value={query.data ? rows.length - live.length : <Dash />} />
      </StatStrip>
      <SectionCard
        title="Products"
        body="custom"
        action={
          <AdminPermissionAction requirement="status:manage">
            {disabled => (
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => {
                  setNotice(null);
                  setDialog({ key: null, mode: 'create' });
                }}
                data-testid="status-product-new-btn"
              >
                Onboard product
              </Button>
            )}
          </AdminPermissionAction>
        }
        data-testid="status-products-card"
      >
        <DataTable<StatusProductRow>
          framed={false}
          rows={rows}
          columns={columns}
          getRowId={row => row.key}
          label="Ecosystem products"
          testId="status-products-table"
          rowTestId={row => `status-product-row-${row.key}`}
          onRowActivate={row => setDetailKey(row.key)}
          isRowMuted={row => !!row.retiredAt}
          loading={query.isPending}
          onRetry={() => void query.refetch()}
          pagination={false}
          minWidth="44rem"
          rowActions={row => (
            <ProductActionsMenu
              product={row}
              testPrefix="status-product-actions"
              onAction={mode => openAction(row.key, mode)}
            />
          )}
          empty={
            <EmptyState
              title="No products yet"
              description="Onboard a product to list it in the ecosystem section once it is published."
              action={
                <Button
                  variant="outlined"
                  color="neutral"
                  onClick={() => void query.refetch()}
                  data-testid="status-products-refresh-btn"
                >
                  Refresh
                </Button>
              }
            />
          }
        />
      </SectionCard>

      <ProductDrawer
        productKey={detailKey}
        now={now}
        onClose={() => setDetailKey(null)}
        onAction={mode => detailKey && openAction(detailKey, mode)}
      />

      {dialog?.mode === 'create' && <ProductFormDialog onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.mode === 'edit' && dialogRow && (
        <ProductFormDialog
          product={dialogRow}
          dependsOnSlugs={dialogRow.dependsOnSlugs.flatMap(slug => (slug ? [slug] : []))}
          onClose={() => setDialog(null)}
          onDone={done}
        />
      )}
      {dialog && dialog.mode !== 'create' && dialog.mode !== 'edit' && dialogRow && (
        <ProductActionDialog product={dialogRow} mode={dialog.mode} onClose={() => setDialog(null)} onDone={done} />
      )}
    </Stack>
  );
}

function ProductDrawer({
  productKey,
  now,
  onClose,
  onAction,
}: {
  productKey: string | null;
  now: number;
  onClose: () => void;
  onAction: (mode: ProductDialogMode) => void;
}) {
  const detail = useStatusProduct(productKey);
  const manageMissing = useMissingAdminPermission('status:manage');
  const data = detail.data;
  const product = data?.product;

  const resultColumns: readonly DataColumn<StatusProductProbeResult>[] = [
    {
      id: 'probe',
      label: 'Check',
      render: row => (
        <Stack gap={0.25} sx={{ minWidth: 0 }}>
          <Typography level="body-sm" fontFamily="code" noWrap title={row.probeKey}>
            {row.probeKey}
          </Typography>
          <Typography level="body-xs" sx={muted}>
            {row.siteKey}
          </Typography>
        </Stack>
      ),
    },
    {
      id: 'outcome',
      label: 'Result',
      width: '7rem',
      render: row =>
        row.result ? (
          <StatusChip
            {...(PROBE_OUTCOME_CHIPS[row.result.outcome] ?? { label: row.result.outcome, tone: 'neutral' })}
            data-testid={`status-product-check-${row.probeKey}`}
          />
        ) : (
          <StatusChip tone="neutral" label="No result" data-testid={`status-product-check-${row.probeKey}`} />
        ),
    },
    {
      id: 'detail',
      label: 'Detail',
      wrap: true,
      render: row =>
        row.result ? (
          <Typography level="body-sm">
            {[
              row.result.statusCode !== null ? `HTTP ${row.result.statusCode}` : null,
              row.result.latencyMs !== null ? `${row.result.latencyMs} ms` : null,
              row.result.errorClass,
              row.result.errorDetail,
            ]
              .filter(Boolean)
              .join(' - ') || 'No detail'}
          </Typography>
        ) : (
          <Dash />
        ),
    },
    { id: 'at', label: 'Ran', width: '7rem', render: row => <Time iso={row.result?.at} now={now} /> },
  ];

  return (
    <Drawer
      anchor="right"
      open={!!productKey}
      onClose={onClose}
      slotProps={{
        content: {
          'aria-labelledby': 'status-product-drawer-title',
          sx: {
            width: { xs: '100%', md: 'min(44rem, 100%)' },
            bgcolor: 'admin.surface',
            color: 'admin.ink',
            boxShadow: 'lg',
            p: 0,
          },
        },
      }}
      data-testid="status-product-drawer"
    >
      <Stack sx={{ height: '100%', minHeight: 0, ...adminFocusScope }}>
        <Stack
          direction="row"
          alignItems="center"
          gap={1}
          sx={{ px: 2.5, py: 1.5, borderBottom: '1px solid', borderColor: 'admin.border' }}
        >
          <Typography id="status-product-drawer-title" level="title-lg" component="h2" sx={{ mr: 'auto' }} noWrap>
            {product?.name ?? 'Product'}
          </Typography>
          {product && (
            <ProductActionsMenu product={product} testPrefix="status-product-drawer-actions" onAction={onAction} />
          )}
          <IconButton
            size="sm"
            variant="plain"
            aria-label="Close"
            onClick={onClose}
            data-testid="status-product-drawer-close"
          >
            <CloseIcon />
          </IconButton>
        </Stack>
        <Stack gap={2} sx={{ p: 2.5, overflowY: 'auto', minHeight: 0 }}>
          {detail.isPending && productKey && <Typography level="body-sm">Loading product</Typography>}
          {detail.error && (
            <Alert color="danger" data-testid="status-product-drawer-error">
              {getErrorMessage(detail.error)}
            </Alert>
          )}
          {product && data && (
            <>
              <Stack direction="row" gap={1} flexWrap="wrap">
                <StatusChip {...productStateChip(product)} />
                {!manageMissing && needsEgress(product) && !product.retiredAt && (
                  <StatusChip tone="warn" label="Waiting on egress" data-testid="status-product-drawer-egress-needed" />
                )}
              </Stack>

              <SectionCard title="Open alerts" body="custom" data-testid="status-product-alerts-card">
                <Stack gap={1} sx={{ px: 2, py: 1.5 }}>
                  {!product.linkedClientId ? (
                    <Typography level="body-sm" sx={muted} data-testid="status-product-alerts-unlinked">
                      No connected app is linked, so there are no traffic alerts to show.
                    </Typography>
                  ) : data.openAlerts.length === 0 ? (
                    <Typography level="body-sm" sx={muted} data-testid="status-product-alerts-none">
                      No open alerts for {product.linkedClientId}.
                    </Typography>
                  ) : (
                    data.openAlerts.map(alert => (
                      <Stack
                        key={alert.id}
                        direction="row"
                        gap={1}
                        alignItems="center"
                        data-testid={`status-product-alert-${alert.rule}`}
                      >
                        <StatusChip tone="bad" label={ALERT_RULE_LABELS[alert.rule] ?? alert.rule} />
                        <Typography level="body-sm" sx={muted}>
                          Open since
                        </Typography>
                        <Time iso={alert.openedAt} now={now} />
                      </Stack>
                    ))
                  )}
                </Stack>
              </SectionCard>

              <SectionCard title="Last check" body="custom" data-testid="status-product-check-card">
                <Stack gap={0}>
                  <Stack direction="row" gap={1} alignItems="center" sx={{ px: 2, pt: 1.5 }}>
                    <Typography level="body-sm" sx={muted}>
                      Status checks last finished
                    </Typography>
                    <Time iso={data.lastCheck.tickFinishedAt} now={now} />
                  </Stack>
                  <DataTable<StatusProductProbeResult>
                    framed={false}
                    rows={[
                      ...(data.lastCheck.product ? [{ siteKey: 'product', ...data.lastCheck.product }] : []),
                      ...data.lastCheck.results,
                    ]}
                    columns={resultColumns}
                    getRowId={row => `${row.siteKey}:${row.probeKey}`}
                    label="Last check results"
                    testId="status-product-check-table"
                    onRetry={() => void detail.refetch()}
                    pagination={false}
                    minWidth="32rem"
                    empty={
                      <EmptyState
                        title="No checks for this product yet"
                        description="A site's checks appear here once they are configured and have run."
                        action={
                          <Button
                            variant="outlined"
                            color="neutral"
                            onClick={() => void detail.refetch()}
                            data-testid="status-product-check-refresh-btn"
                          >
                            Refresh
                          </Button>
                        }
                      />
                    }
                  />
                </Stack>
              </SectionCard>

              <SectionCard title="Details" data-testid="status-product-details-card">
                <Fact label="Key">{product.key}</Fact>
                <Fact label="Public slug">{product.publicSlug}</Fact>
                <Fact label="Hosting">{PRODUCT_HOSTING_LABELS[product.hosting]}</Fact>
                <Fact label="Monitoring">{PRODUCT_MONITORING_LABELS[product.monitoring]}</Fact>
                <Fact label="Runs on">
                  {data.dependsOn.map(dep => dep.slug ?? dep.componentKey).join(', ') || null}
                </Fact>
                <Fact label="Sites">
                  {product.sites
                    .filter(site => !site.retiredAt)
                    .map(site => `${site.name} (${site.url})`)
                    .join(', ') || null}
                </Fact>
                <Fact label="Status domains" data-testid="status-product-status-domains">
                  {product.statusDomains?.length ? (
                    <Stack gap={0.5}>
                      {product.statusDomains.map(domain => (
                        <Stack key={domain.host} direction="row" gap={1} alignItems="center" flexWrap="wrap">
                          <Typography level="body-sm">{domain.host}</Typography>
                          <StatusChip
                            {...statusDomainChip(domain)}
                            data-testid={`status-product-status-domain-${domain.host}`}
                          />
                          {domain.lastCheck?.detail && (
                            <Typography level="body-xs" sx={muted}>
                              {domain.lastCheck.detail}
                            </Typography>
                          )}
                        </Stack>
                      ))}
                    </Stack>
                  ) : null}
                </Fact>
                <Fact label="Connected app" data-testid="status-product-linked-client">
                  {product.linkedClientId}
                </Fact>
                <Fact label="Contact">{product.contactEmail}</Fact>
                <Fact label="Internal notes">{product.internalNotes}</Fact>
              </SectionCard>

              {!manageMissing && (
                <SectionCard title="Egress" data-testid="status-product-egress-card">
                  <Fact label="Check address" data-testid="status-product-egress-check-url">
                    {product.egress?.checkUrl}
                  </Fact>
                  <Fact label="Allowed hosts">{product.egress?.allowedHosts.join(', ')}</Fact>
                  <Fact label="Credential name">{product.egress?.credentialRef}</Fact>
                </SectionCard>
              )}
            </>
          )}
        </Stack>
      </Stack>
    </Drawer>
  );
}
