import { Checkbox, Option, Select, Stack, Typography } from '@mui/joy';
import { COMPONENT_IMPACTS, type ComponentImpact } from '@bike4mind/common/status';
import { useStatusComponents } from '@client/app/hooks/data/adminStatusPage';

export type AffectedComponents = Record<string, ComponentImpact>;

const COMPONENT_IMPACT_LABELS: Record<ComponentImpact, string> = {
  degraded: 'Degraded',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

export const toAffectedComponents = (
  components: readonly { slug?: string | null; impact: string }[] | undefined
): AffectedComponents =>
  Object.fromEntries(
    (components ?? []).flatMap(component =>
      component.slug ? [[component.slug, component.impact as ComponentImpact]] : []
    )
  );

export const toComponentPayload = (affected: AffectedComponents) =>
  Object.entries(affected).map(([slug, impact]) => ({ slug, impact }));

/** Checkbox list of the public components an incident touches, each with its own impact. */
export function AffectedComponentsField({
  value,
  onChange,
  defaultImpact,
  disabled,
}: {
  value: AffectedComponents;
  onChange: (next: AffectedComponents) => void;
  defaultImpact: ComponentImpact;
  disabled?: boolean;
}) {
  const components = useStatusComponents();
  const selectable = (components.data ?? []).filter(component => !component.retiredAt);

  return (
    <Stack gap={0.75}>
      <Typography level="title-sm">Affected components</Typography>
      <Stack gap={0.75} data-testid="status-incident-components">
        {selectable.length === 0 && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            No components to pick from.
          </Typography>
        )}
        {selectable.map(component => (
          <Stack key={component.key} direction="row" gap={1} alignItems="center" flexWrap="wrap">
            <Checkbox
              size="sm"
              disabled={disabled}
              checked={component.publicSlug in value}
              label={component.name}
              slotProps={{ input: { 'data-testid': `status-affected-${component.publicSlug}` } }}
              onChange={event => {
                const next = { ...value };
                if (event.target.checked) next[component.publicSlug] = defaultImpact;
                else delete next[component.publicSlug];
                onChange(next);
              }}
            />
            {component.publicSlug in value && (
              <Select
                size="sm"
                value={value[component.publicSlug]}
                disabled={disabled}
                onChange={(_, next) => next && onChange({ ...value, [component.publicSlug]: next })}
              >
                {COMPONENT_IMPACTS.map(option => (
                  <Option key={option} value={option}>
                    {COMPONENT_IMPACT_LABELS[option]}
                  </Option>
                ))}
              </Select>
            )}
          </Stack>
        ))}
      </Stack>
    </Stack>
  );
}
