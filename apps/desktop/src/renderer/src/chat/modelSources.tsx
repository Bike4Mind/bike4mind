import Typography from '@mui/joy/Typography';
import { useMemo, type ReactNode } from 'react';
import type { ChatMessage, ChatModelOption, ChatSessionMeta } from '@shared/chat';
import { findModelOption, isLocalModel, LOCKED_MODELS_EXPLANATION, parseLocalModelId } from '@shared/chat';
import { LOCAL_SERVER_ID, LOCAL_SERVER_NAME, serverIdOfRuntime } from '@shared/modelServers';
import { CloudIcon, ServerIcon } from './icons';
import { modelLocation, modelServer, type ServerRef } from './modelPickerFilters';
import { extendModelSources } from './modelSourceExtensions';
import { mergeRouteVariants } from './modelRouteVariants';
import type { ModelCatalogController } from './useChat';

/** What a source may read about the conversation the picker acts for. */
export interface ModelSourceContext {
  catalog: ModelCatalogController;
  /** The conversation's saved model id (`session.model`). */
  modelId: string | null;
  /** The conversation itself, for sources that keep their choice in other session fields. */
  session: ChatSessionMeta | null;
  sessionId: string | null;
  hasHistory: boolean;
  /** Signed out: models are on this device, not on a server. */
  local: boolean;
  servers: readonly ServerRef[];
}

/** Asked before a conversation that has stayed local moves to a model off this device. */
export interface LeaveDeviceCopy {
  title: string;
  /** `where` is where the conversation runs now ("this computer", a server's name). */
  body: (where: string, to: ChatModelOption) => ReactNode;
}

/** How a row says where its model runs: an icon, with the label as its accessible name. */
export interface RowMark {
  icon: ReactNode;
  label: string;
}

/** One headed run of rows in the picker. A source contributes any number of these. */
export interface ModelGroup {
  key: string;
  /** Heading text, and the group's accessible name. Hidden when it is the only group and has nothing else in its heading, or when empty. */
  label: string;
  /** Lower draws first; ties keep registry order. */
  order: number;
  /** The location filter bucket its rows answer to (a source's `filter.key`). */
  location: string;
  rows: ChatModelOption[];
  /** Drawn in the heading after the label, e.g. a switcher that expands in place. Not a MenuItem, so it keeps the menu open. */
  headingSlot?: ReactNode;
  /** Right-aligned in the heading. */
  headingAside?: ReactNode;
  /** Drawn between the heading and the rows, e.g. what a heading-slot toggle expands. */
  belowHeading?: ReactNode;
  /** Appended to the heading in warning colour; rows' marks turn warning too. */
  warning?: string;
  /** Drawn under the rows, and alone when the group has none. */
  footer?: ReactNode;
  /** Status lines drawn under the heading in place of rows. */
  loading?: boolean;
  error?: string | null;
  /** Shown when the group has finished loading with no rows and no error. */
  empty?: string;
  /** Set when this group holds the conversation's current pick, overriding a match on `modelId`. */
  current?: string;
  /** Added to the chip when the current pick is in this group: `suffix` after the name (e.g. an account), `aria` to its accessible name. */
  chip?: { suffix: string; aria: string };
  mark: (model: ChatModelOption) => RowMark;
  /** Set when picking a row moves a local-only conversation off this device; confirmed first. */
  leavesDevice?: LeaveDeviceCopy;
  /** How picking a row applies. Absent, the picker's `onSelect(model.id)`. */
  select?: (model: ChatModelOption) => void | Promise<void>;
}

/** Where a reply ran (or where the conversation's next turn will), for the switched-model divider. */
export interface ModelPlace {
  /** Two stamps on one key ran in the same place on the same model. */
  key: string;
  modelName: string;
  /** "This computer", a server's name, a group heading. */
  where: string;
  icon: ReactNode;
}

/** A reply or a session: whatever records the model a turn ran on. Sources may read more fields off it. */
export type ModelStamp = Pick<ChatMessage, 'model'> | Pick<ChatSessionMeta, 'model' | 'engine'>;

export interface PlaceContext {
  models: readonly ChatModelOption[];
  servers: readonly ServerRef[];
}

export interface ModelSource {
  id: string;
  /** Its location filter chip. `always` draws it even while the source lists nothing. */
  filter: { key: string; label: string; always?: boolean };
  /**
   * A hook, called on every render of the picker. The registry is fixed at module load, so the
   * sources' hooks run in the same order every time.
   */
  useGroups: (context: ModelSourceContext) => ModelGroup[];
  /** Where a stamp ran, when this source owns it. The first source to answer wins. */
  placeOf?: (stamp: ModelStamp, context: PlaceContext) => ModelPlace | null;
}

const HOSTED_COPY: LeaveDeviceCopy = {
  title: 'Send this conversation to Bike4Mind?',
  body: (where, to) =>
    `This conversation is on ${where}. With ${to.name}${to.backend ? ` (${to.backend})` : ''}, your next message ` +
    `sends the whole conversation to Bike4Mind for a hosted model to answer, including any messages and tool ` +
    `results that have only been on ${where} so far.`,
};

export function serverPhrase(server: ServerRef): string {
  return server.id === LOCAL_SERVER_ID ? 'this computer' : server.name;
}

function serverMark(model: ChatModelOption): RowMark {
  return { icon: <ServerIcon size={14} />, label: `Runs on ${serverPhrase(modelServer(model)!)}` };
}

const hostedMark = (): RowMark => ({ icon: <CloudIcon size={14} />, label: 'Hosted: messages go to Bike4Mind' });

/** The server a local model id names, from its catalog entry or, when that is missing, from the id. */
function serverOfLocalId(modelId: string, context: PlaceContext): ServerRef | null {
  const runtimeId = parseLocalModelId(modelId)?.runtimeId;
  if (!runtimeId) return null;
  const listed = findModelOption(context.models, modelId);
  if (listed) return modelServer(listed);
  const serverId = serverIdOfRuntime(runtimeId);
  if (!serverId) return { id: LOCAL_SERVER_ID, name: LOCAL_SERVER_NAME };
  return context.servers.find(server => server.id === serverId) ?? { id: serverId, name: 'a saved model server' };
}

function nameOf(modelId: string, context: PlaceContext): string {
  return findModelOption(context.models, modelId)?.name ?? parseLocalModelId(modelId)?.model ?? modelId;
}

/**
 * This computer, then each saved server in list order. Local before hosted because those lists are
 * short and chosen by the user, and hosted models carry the release dates that order the long tail.
 */
export const LOCAL_SOURCE: ModelSource = {
  id: 'local',
  filter: { key: 'local', label: 'Local', always: true },
  useGroups: ({ catalog }) =>
    useMemo(() => {
      const groups = new Map<string, ModelGroup>();
      for (const model of catalog.models) {
        const server = modelServer(model);
        if (!server) continue;
        const group = groups.get(server.id) ?? {
          key: server.id,
          label: server.name,
          order: server.id === LOCAL_SERVER_ID ? 100 : 200,
          location: 'local',
          rows: [],
          mark: serverMark,
        };
        group.rows.push(model);
        groups.set(server.id, group);
      }
      return [...groups.values()];
    }, [catalog.models]),
  placeOf: (stamp, context) => {
    if (!stamp.model) return null;
    const server = serverOfLocalId(stamp.model, context);
    if (!server) return null;
    return {
      key: `${server.id}\n${nameOf(stamp.model, context)}`,
      modelName: nameOf(stamp.model, context),
      where: server.id === LOCAL_SERVER_ID ? LOCAL_SERVER_NAME : server.name,
      icon: <ServerIcon size={14} />,
    };
  },
};

/**
 * One row per name, and none for a model another route still offers: a locked row shows no route, so
 * two of them would look identical and one beside a usable row would contradict it.
 */
export function lockedRows(
  locked: readonly ChatModelOption[] | undefined,
  offered: readonly ChatModelOption[]
): ChatModelOption[] {
  const names = new Set(offered.map(model => model.name));
  return (locked ?? []).filter(model => !names.has(model.name) && names.add(model.name));
}

/** Hosted models this account can use in web chat but not here: listed disabled, under what unlocks them. */
function lockedGroup(rows: ChatModelOption[]): ModelGroup {
  return {
    key: 'hosted-locked',
    label: 'Locked',
    order: 310,
    location: 'hosted',
    rows,
    mark: hostedMark,
    belowHeading: (
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        sx={{ px: 1.5, pb: 0.5, whiteSpace: 'normal' }}
        data-testid="model-picker-locked-note"
      >
        {LOCKED_MODELS_EXPLANATION}
      </Typography>
    ),
  };
}

/**
 * The account's server catalog, one row per model and provider (see mergeRouteVariants). It also
 * carries the catalog's own loading, error and empty lines, since those are about the whole list.
 */
export const HOSTED_SOURCE: ModelSource = {
  id: 'hosted',
  filter: { key: 'hosted', label: 'Hosted', always: true },
  useGroups: ({ catalog, modelId, hasHistory, local }) => {
    const { models, locked, loading, error } = catalog;
    const current = findModelOption(models, modelId)?.id ?? null;
    const rows = useMemo(
      () =>
        mergeRouteVariants(
          models.filter(model => modelLocation(model) === 'hosted'),
          current
        ),
      [models, current]
    );
    const warn = hasHistory && !!modelId && !!parseLocalModelId(modelId);
    const hosted = useMemo((): ModelGroup[] => {
      const listEmpty = models.length === 0;
      if (rows.length === 0 && !listEmpty && !error) return [];
      return [
        {
          key: 'hosted',
          // Signed out it only ever carries the list's status lines, which need no heading.
          label: local ? '' : 'Hosted',
          order: 300,
          location: 'hosted',
          rows,
          mark: hostedMark,
          leavesDevice: HOSTED_COPY,
          ...(warn ? { warning: 'sends this conversation to Bike4Mind' } : {}),
          error,
          ...(listEmpty ? { loading } : {}),
          ...(listEmpty && !local
            ? {
                empty:
                  'This server offers no models that can use tools. Add a provider key in its admin settings, or point a local Ollama at it.',
              }
            : {}),
        },
      ];
    }, [rows, models.length, loading, error, local, warn]);
    return useMemo(() => {
      const lockedOnly = lockedRows(locked, rows);
      return lockedOnly.length ? [...hosted, lockedGroup(lockedOnly)] : hosted;
    }, [hosted, locked, rows]);
  },
  placeOf: (stamp, context) => {
    if (!stamp.model || isLocalModel(stamp.model)) return null;
    return {
      key: `hosted\n${nameOf(stamp.model, context)}`,
      modelName: nameOf(stamp.model, context),
      where: 'Hosted',
      icon: <CloudIcon size={14} />,
    };
  },
};

export const BUILT_IN_MODEL_SOURCES: readonly ModelSource[] = [HOSTED_SOURCE, LOCAL_SOURCE];

/** Every source the picker draws, fixed at module load. */
export const MODEL_SOURCES: readonly ModelSource[] = extendModelSources(BUILT_IN_MODEL_SOURCES);

/** Each source's groups, in draw order. `sources` must be the same array on every render. */
export function useModelSourceGroups(sources: readonly ModelSource[], context: ModelSourceContext): ModelGroup[] {
  // A hook per source: `sources` is fixed per mount, so they run in the same order every render.
  const perSource = sources.map(source => source.useGroups(context));
  // Keyed on each source's own result, so a source that memoizes its groups keeps the picker's memos warm.
  return useMemo(
    () =>
      perSource
        .flat()
        .map((group, index) => ({ group, index }))
        .sort((a, b) => a.group.order - b.group.order || a.index - b.index)
        .map(entry => entry.group),
    perSource
  );
}

export function placeOf(sources: readonly ModelSource[], stamp: ModelStamp, context: PlaceContext): ModelPlace | null {
  for (const source of sources) {
    const place = source.placeOf?.(stamp, context);
    if (place) return place;
  }
  return null;
}

export interface ModelSwitch {
  label: string;
  icon: ReactNode;
}

export interface ModelSwitches {
  /** Keyed by the user-side row (a prompt, automatic turn, relay or notice) the switch comes before. */
  before: ReadonlyMap<string, ModelSwitch>;
  /** The conversation's model has changed since its last reply and nothing has been sent on it yet. */
  pending: ModelSwitch | null;
}

function switchTo(place: ModelPlace): ModelSwitch {
  return { label: `Switched to ${place.modelName} \u00b7 ${place.where}`, icon: place.icon };
}

/**
 * Where a conversation changed model between replies, derived from the model each reply records
 * rather than stored. A switch is drawn before the first prompt after the last reply on the old
 * model, or, when no prompt was typed, before the row that started the turn (an automatic turn, a
 * relay, a notice). One the conversation has not sent on yet is drawn at the end.
 */
export function modelSwitches(
  messages: readonly ChatMessage[],
  session: ModelStamp | null,
  sources: readonly ModelSource[],
  context: PlaceContext
): ModelSwitches {
  const before = new Map<string, ModelSwitch>();
  let last: ModelPlace | null = null;
  // The first row of each kind since the last reply.
  let prompt: string | null = null;
  let turnRow: string | null = null;
  let notice: string | null = null;
  for (const message of messages) {
    if (message.role === 'user') {
      if (message.automatic || message.relay) turnRow ??= message.id;
      else if (message.system) notice ??= message.id;
      else prompt ??= message.id;
      continue;
    }
    if (message.role !== 'assistant' || message.system || message.relay || message.boundary) continue;
    const place = message.model ? placeOf(sources, message, context) : null;
    if (place) {
      const anchor = prompt ?? turnRow ?? notice;
      if (last && place.key !== last.key && anchor) before.set(anchor, switchTo(place));
      last = place;
    }
    // A reply that records no model (older, synced from the web) still answered what came before it.
    prompt = turnRow = notice = null;
  }
  const next = session?.model ? placeOf(sources, session, context) : null;
  if (!last || !next || next.key === last.key) return { before, pending: null };
  // Sent but not answered yet: the prompt already went to the new model. A notice starts no turn.
  const sent = prompt ?? turnRow;
  if (sent) {
    before.set(sent, switchTo(next));
    return { before, pending: null };
  }
  return { before, pending: switchTo(next) };
}

/** The switches of the conversation on screen, recomputed as its replies or model change. */
export function useModelSwitches(
  messages: readonly ChatMessage[],
  session: ModelStamp | null,
  context: PlaceContext,
  sources: readonly ModelSource[] = MODEL_SOURCES
): ModelSwitches {
  const { models, servers } = context;
  return useMemo(
    () => modelSwitches(messages, session, sources, { models, servers }),
    [messages, session, sources, models, servers]
  );
}
