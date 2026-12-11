import { useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Chip,
  FormControl,
  FormLabel,
  IconButton,
  Input,
  Option,
  Select,
  Stack,
  Switch,
  Typography,
} from '@mui/joy';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FEEDBACK_AI_AREAS,
  FEEDBACK_AI_SEVERITIES,
  FEEDBACK_CLIENT_PLATFORMS,
  FEEDBACK_ESCALATION_DEFAULT_HOURS,
  FEEDBACK_SUBJECTS,
  FeedbackType,
  type FeedbackRoutingConfigResponse,
  type FeedbackRoutingRuleInput,
  type FeedbackRoutingTeamInput,
} from '@bike4mind/common';
import {
  deleteFeedbackRoutingOnServer,
  getFeedbackRoutingFromServer,
  saveFeedbackRoutingOnServer,
  updateFeedbackAssigneeOnServer,
  type FeedbackRoutingSave,
} from '@client/app/utils/feedbackAPICalls';
import { getErrorMessage } from '@client/app/utils/error';
import { AdminDialog, Fact, SectionCard, StatusChip } from '../shared';
import { FEEDBACK_LIST_QUERY_KEY, FEEDBACK_RECORD_QUERY_KEY } from './queryKeys';
import type { IExtendedFeedbackDocument } from './types';

export const FEEDBACK_ROUTING_QUERY_KEY = ['admin', 'feedback', 'routing'] as const;

type RoutingTeam = FeedbackRoutingConfigResponse['teams'][number];
type RoutingRule = FeedbackRoutingConfigResponse['rules'][number];

export const useFeedbackRouting = () =>
  useQuery({ queryKey: FEEDBACK_ROUTING_QUERY_KEY, queryFn: getFeedbackRoutingFromServer, staleTime: 60_000 });

/** Display names for everyone on a routing team, by user id. */
export const useOwnerLabels = (): Map<string, string> => {
  const { data } = useFeedbackRouting();
  return useMemo(
    () => new Map(data?.teams.flatMap(team => team.members.map(m => [m.userId, m.label] as const)) ?? []),
    [data]
  );
};

const ESCALATION_LABELS = ['', 'Reminded', 'Team pinged', 'Sent to triage'];

/** Owner, reassign, and escalation step, for the report drawer. */
export function FeedbackOwnerControl({ record }: { record: IExtendedFeedbackDocument }) {
  const client = useQueryClient();
  const labels = useOwnerLabels();
  const reassign = useMutation({
    mutationFn: (assigneeId: string) => updateFeedbackAssigneeOnServer(record._id, assigneeId),
    onSuccess: () =>
      Promise.all(
        [FEEDBACK_LIST_QUERY_KEY, FEEDBACK_RECORD_QUERY_KEY, ['feedback-history', record._id]].map(queryKey =>
          client.invalidateQueries({ queryKey })
        )
      ),
  });
  const options = [...labels].sort((a, b) => a[1].localeCompare(b[1]));
  const step = record.escalationLevel ?? 0;
  return (
    <>
      <Fact label="Owner">
        <Select
          size="sm"
          placeholder="Nobody yet"
          value={record.assigneeId ?? null}
          disabled={reassign.isPending}
          onChange={(_, value) => {
            if (value && value !== record.assigneeId) reassign.mutate(value);
          }}
          slotProps={{
            button: { 'aria-label': 'Owner of this report', 'data-testid': 'feedback-detail-owner-select' },
            listbox: { sx: { zIndex: 1400 } },
          }}
          sx={{ maxWidth: '16rem' }}
        >
          {record.assigneeId && !labels.has(record.assigneeId) && (
            <Option value={record.assigneeId}>{record.assigneeId}</Option>
          )}
          {options.map(([userId, label]) => (
            <Option key={userId} value={userId}>
              {label}
            </Option>
          ))}
        </Select>
      </Fact>
      {reassign.isError && (
        <Alert color="danger" data-testid="feedback-detail-owner-error">
          {getErrorMessage(reassign.error)}
        </Alert>
      )}
      {step > 0 && (
        <Fact label="Escalation">
          <StatusChip
            tone="warn"
            label={ESCALATION_LABELS[step] ?? `Step ${step}`}
            data-testid="feedback-escalation-chip"
          />
        </Fact>
      )}
    </>
  );
}

const csv = (value: string) =>
  value
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);

function TeamForm({ team, onSave }: { team?: RoutingTeam; onSave: (data: FeedbackRoutingTeamInput) => void }) {
  const [name, setName] = useState(team?.name ?? '');
  const [isTriage, setIsTriage] = useState(team?.isTriage ?? false);
  const [slackWebhookUrl, setSlackWebhookUrl] = useState(team?.slackWebhookUrl ?? '');
  const [hours, setHours] = useState(team?.escalationHours ?? { ...FEEDBACK_ESCALATION_DEFAULT_HOURS });
  const [members, setMembers] = useState(
    team?.members.map(({ userId, slackMemberId, away }) => ({ userId, slackMemberId: slackMemberId ?? '', away })) ?? []
  );
  const patchMember = (index: number, patch: Partial<(typeof members)[number]>) =>
    setMembers(list => list.map((member, i) => (i === index ? { ...member, ...patch } : member)));
  return (
    <Stack gap={1.5}>
      <FormControl>
        <FormLabel>Team name</FormLabel>
        <Input value={name} onChange={e => setName(e.target.value)} data-testid="routing-team-name" />
      </FormControl>
      <Checkbox
        label="Triage team (takes reports no rule matches, and the last escalation step)"
        checked={isTriage}
        onChange={e => setIsTriage(e.target.checked)}
      />
      <FormControl>
        <FormLabel>Slack incoming webhook for the team channel</FormLabel>
        <Input
          value={slackWebhookUrl}
          onChange={e => setSlackWebhookUrl(e.target.value)}
          placeholder="https://hooks.slack.com/..."
        />
      </FormControl>
      <Stack direction="row" gap={1}>
        {(['remind', 'team', 'triage'] as const).map(key => (
          <FormControl key={key}>
            <FormLabel>
              {key === 'remind' ? 'Remind after (h)' : key === 'team' ? 'Team after (h)' : 'Triage after (h)'}
            </FormLabel>
            <Input
              type="number"
              value={hours[key]}
              onChange={e => setHours(h => ({ ...h, [key]: Number(e.target.value) }))}
            />
          </FormControl>
        ))}
      </Stack>
      <Typography level="title-sm">Members (staff accounts only)</Typography>
      {members.map((member, index) => (
        <Stack key={index} direction="row" gap={1} alignItems="center">
          <Input
            placeholder="User id"
            value={member.userId}
            onChange={e => patchMember(index, { userId: e.target.value.trim() })}
            sx={{ flex: 2 }}
            slotProps={{ input: { 'aria-label': 'Member user id' } }}
          />
          <Input
            placeholder="Slack member id"
            value={member.slackMemberId}
            onChange={e => patchMember(index, { slackMemberId: e.target.value.trim() })}
            sx={{ flex: 1 }}
            slotProps={{ input: { 'aria-label': 'Member Slack id' } }}
          />
          <Switch
            checked={member.away}
            onChange={e => patchMember(index, { away: e.target.checked })}
            endDecorator="Away"
          />
          <IconButton aria-label="Remove member" onClick={() => setMembers(list => list.filter((_, i) => i !== index))}>
            <DeleteOutlineIcon />
          </IconButton>
        </Stack>
      ))}
      <Button
        variant="plain"
        onClick={() => setMembers(list => [...list, { userId: '', slackMemberId: '', away: false }])}
      >
        Add member
      </Button>
      <Button
        data-testid="routing-team-save"
        onClick={() =>
          onSave({
            name,
            isTriage,
            slackWebhookUrl,
            escalationHours: hours,
            members: members.map(({ userId, slackMemberId, away }) => ({
              userId,
              away,
              ...(slackMemberId ? { slackMemberId } : {}),
            })),
          })
        }
      >
        Save team
      </Button>
    </Stack>
  );
}

function MultiSelect<T extends string>(props: {
  label: string;
  options: readonly T[];
  value: T[] | undefined;
  onChange: (value: T[]) => void;
}) {
  return (
    <FormControl>
      <FormLabel>{props.label}</FormLabel>
      <Select
        multiple
        placeholder="Any"
        value={props.value ?? []}
        onChange={(_, value) => props.onChange(value as T[])}
        slotProps={{ listbox: { sx: { zIndex: 1400 } } }}
      >
        {props.options.map(option => (
          <Option key={option} value={option}>
            {option}
          </Option>
        ))}
      </Select>
    </FormControl>
  );
}

function RuleForm({
  rule,
  teams,
  nextOrder,
  onSave,
}: {
  rule?: RoutingRule;
  teams: RoutingTeam[];
  nextOrder: number;
  onSave: (data: FeedbackRoutingRuleInput) => void;
}) {
  const [data, setData] = useState<FeedbackRoutingRuleInput>(
    rule ? (({ id: _id, ...rest }) => rest)(rule) : { order: nextOrder, teamId: teams[0]?.id ?? '', enabled: true }
  );
  const patch = (next: Partial<FeedbackRoutingRuleInput>) => setData(current => ({ ...current, ...next }));
  const list = <T,>(value: T[]) => (value.length > 0 ? value : undefined);
  return (
    <Stack gap={1.5}>
      <Stack direction="row" gap={1}>
        <FormControl>
          <FormLabel>Order (lowest first)</FormLabel>
          <Input type="number" value={data.order} onChange={e => patch({ order: Number(e.target.value) })} />
        </FormControl>
        <FormControl sx={{ flex: 1 }}>
          <FormLabel>Team</FormLabel>
          <Select
            value={data.teamId}
            onChange={(_, value) => value && patch({ teamId: value })}
            slotProps={{ listbox: { sx: { zIndex: 1400 } } }}
          >
            {teams.map(team => (
              <Option key={team.id} value={team.id}>
                {team.name}
              </Option>
            ))}
          </Select>
        </FormControl>
      </Stack>
      <Checkbox label="Enabled" checked={data.enabled} onChange={e => patch({ enabled: e.target.checked })} />
      <Typography level="body-sm">Every field you fill in must match. Empty fields match anything.</Typography>
      <MultiSelect
        label="Type"
        options={Object.values(FeedbackType)}
        value={data.type}
        onChange={v => patch({ type: list(v) })}
      />
      <MultiSelect
        label="Subject"
        options={FEEDBACK_SUBJECTS}
        value={data.subject}
        onChange={v => patch({ subject: list(v) })}
      />
      <MultiSelect
        label="Platform"
        options={FEEDBACK_CLIENT_PLATFORMS}
        value={data.platform}
        onChange={v => patch({ platform: list(v) })}
      />
      <MultiSelect
        label="AI area"
        options={FEEDBACK_AI_AREAS}
        value={data.aiArea}
        onChange={v => patch({ aiArea: list(v) })}
      />
      <MultiSelect
        label="AI severity"
        options={FEEDBACK_AI_SEVERITIES}
        value={data.aiSeverity}
        onChange={v => patch({ aiSeverity: list(v) })}
      />
      <FormControl>
        <FormLabel>Page path starts with</FormLabel>
        <Input
          value={data.pathPrefix ?? ''}
          onChange={e => patch({ pathPrefix: e.target.value || undefined })}
          placeholder="/notebooks"
        />
      </FormControl>
      <FormControl>
        <FormLabel>Organization ids (comma separated)</FormLabel>
        <Input
          value={data.organizationId?.join(', ') ?? ''}
          onChange={e => patch({ organizationId: list(csv(e.target.value)) })}
        />
      </FormControl>
      <Button data-testid="routing-rule-save" onClick={() => onSave(data)}>
        Save rule
      </Button>
    </Stack>
  );
}

const ruleSummary = (rule: RoutingRule) =>
  [
    rule.type?.join('/'),
    rule.subject?.join('/'),
    rule.platform?.join('/'),
    rule.aiArea && `area ${rule.aiArea.join('/')}`,
    rule.aiSeverity && `severity ${rule.aiSeverity.join('/')}`,
    rule.pathPrefix && `path ${rule.pathPrefix}*`,
    rule.organizationId && `${rule.organizationId.length} org(s)`,
  ]
    .filter(Boolean)
    .join(', ') || 'Everything';

type Editing = { kind: 'team'; team?: RoutingTeam } | { kind: 'rule'; rule?: RoutingRule } | null;

/** Teams, members, away flags and rules that decide who owns a new report. */
export default function FeedbackRoutingDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const client = useQueryClient();
  const routing = useFeedbackRouting();
  const [editing, setEditing] = useState<Editing>(null);
  const onSaved = (data: FeedbackRoutingConfigResponse) => {
    client.setQueryData(FEEDBACK_ROUTING_QUERY_KEY, data);
    setEditing(null);
  };
  const save = useMutation({
    mutationFn: (body: FeedbackRoutingSave) => saveFeedbackRoutingOnServer(body),
    onSuccess: onSaved,
  });
  const remove = useMutation({
    mutationFn: ({ kind, id }: { kind: 'team' | 'rule'; id: string }) => deleteFeedbackRoutingOnServer(kind, id),
    onSuccess: data => client.setQueryData(FEEDBACK_ROUTING_QUERY_KEY, data),
  });
  const teams = routing.data?.teams ?? [];
  const rules = routing.data?.rules ?? [];
  const error = save.error ?? remove.error;

  return (
    <AdminDialog
      open={open}
      onClose={onClose}
      title="Feedback routing"
      width={760}
      data-testid="feedback-routing-dialog"
    >
      <Stack gap={2}>
        {error && <Alert color="danger">{getErrorMessage(error)}</Alert>}
        {editing?.kind === 'team' ? (
          <Stack gap={1}>
            <Typography level="title-md">{editing.team ? `Edit ${editing.team.name}` : 'New team'}</Typography>
            <TeamForm team={editing.team} onSave={data => save.mutate({ kind: 'team', id: editing.team?.id, data })} />
            <Button variant="plain" color="neutral" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </Stack>
        ) : editing?.kind === 'rule' ? (
          <Stack gap={1}>
            <Typography level="title-md">{editing.rule ? 'Edit rule' : 'New rule'}</Typography>
            <RuleForm
              rule={editing.rule}
              teams={teams}
              nextOrder={(rules.at(-1)?.order ?? -1) + 1}
              onSave={data => save.mutate({ kind: 'rule', id: editing.rule?.id, data })}
            />
            <Button variant="plain" color="neutral" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </Stack>
        ) : (
          <>
            <Typography level="body-sm">
              A new report goes to the first matching rule&apos;s team, else the triage team. The member with the fewest
              open reports gets it; away members are skipped.
            </Typography>
            <SectionCard title="Teams" body="custom" data-testid="routing-teams">
              <Stack sx={{ p: 2 }} gap={1}>
                {teams.map(team => (
                  <Stack key={team.id} direction="row" gap={1} alignItems="center" flexWrap="wrap">
                    <Typography level="title-sm">{team.name}</Typography>
                    {team.isTriage && <Chip size="sm">Triage</Chip>}
                    <Typography level="body-xs" sx={{ flex: 1 }}>
                      {team.members.map(m => `${m.label}${m.away ? ' (away)' : ''}`).join(', ') || 'No members'}
                    </Typography>
                    <Button size="sm" variant="plain" onClick={() => setEditing({ kind: 'team', team })}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="plain"
                      color="neutral"
                      onClick={() => remove.mutate({ kind: 'team', id: team.id })}
                    >
                      Delete
                    </Button>
                  </Stack>
                ))}
                <Button variant="outlined" onClick={() => setEditing({ kind: 'team' })} data-testid="routing-add-team">
                  Add team
                </Button>
              </Stack>
            </SectionCard>
            <SectionCard title="Rules" body="custom" data-testid="routing-rules">
              <Stack sx={{ p: 2 }} gap={1}>
                {rules.map(rule => (
                  <Stack key={rule.id} direction="row" gap={1} alignItems="center">
                    <Typography level="body-sm" sx={{ flex: 1, opacity: rule.enabled ? 1 : 0.5 }}>
                      {rule.order}. {ruleSummary(rule)} to{' '}
                      {teams.find(team => team.id === rule.teamId)?.name ?? 'a deleted team'}
                    </Typography>
                    <Button size="sm" variant="plain" onClick={() => setEditing({ kind: 'rule', rule })}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="plain"
                      color="neutral"
                      onClick={() => remove.mutate({ kind: 'rule', id: rule.id })}
                    >
                      Delete
                    </Button>
                  </Stack>
                ))}
                <Button
                  variant="outlined"
                  disabled={teams.length === 0}
                  onClick={() => setEditing({ kind: 'rule' })}
                  data-testid="routing-add-rule"
                >
                  Add rule
                </Button>
              </Stack>
            </SectionCard>
          </>
        )}
      </Stack>
    </AdminDialog>
  );
}
