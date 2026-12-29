import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { STUDIO_COMPOSITION_LIMITS, type DirectorSteps, type StudioCompositionBrief } from '@bike4mind/common';
import { LOCAL_TOOLS_MODES, localToolSteps } from '@shared/directSteps';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import type { ProductionTemplateId } from '@shared/productionTemplates';
import type {
  ProductionContextFile,
  ProductionDetail,
  ProductionDirectApi,
  ProductionDirectState,
  ProductionsApi,
} from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import {
  DirectFields,
  initialSource,
  useDirectSaver,
  withProjectBrief,
  type ProductContextApi,
  type Source,
} from './DirectFields';
import { FieldLabel, PlanningSection, useReportStatus } from './FieldSaveStatus';
import { useFieldAutosave, type FieldSaveStatus } from './useFieldAutosave';

/** Fields Direct does not ask for; shown while they hold a value the director still reads. */
const EXTRA_FIELDS = [
  { field: 'audience', label: 'Audience', placeholder: 'Busy commuters, 25-40' },
  { field: 'callToAction', label: 'Call to action', placeholder: 'Try it free this week' },
  { field: 'tone', label: 'Tone', placeholder: 'Wistful, quiet, hopeful' },
] as const;

/** Sets a brief field, dropping it when cleared so an empty field is never stored as "". */
export const withField = <Key extends keyof StudioCompositionBrief>(
  brief: StudioCompositionBrief,
  key: Key,
  value: StudioCompositionBrief[Key] | ''
): StudioCompositionBrief => {
  const { [key]: _previous, ...rest } = brief;
  return value ? { ...rest, [key]: value } : rest;
};

/** The Direct dialog's fields, saving as they change. */
export function BriefPanel({
  api,
  directApi,
  detail,
  onSaved,
  onKitChanged,
  paused = false,
  readOnly = false,
  onBusyChange,
  onStatusChange,
  flushRef,
}: {
  api: Pick<ProductionsApi, 'updateBrief'> & ProductContextApi;
  /** Absent without the Direct bridge; only the brief shows then. */
  directApi?: ProductionDirectApi;
  detail: ProductionDetail;
  onSaved: (next: ProductionDetail) => void;
  /** The brand kit changed from here; `next` is the production when the change returned it. */
  onKitChanged?: (next?: ProductionDetail) => void | Promise<void>;
  paused?: boolean;
  readOnly?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onStatusChange?: (status: FieldSaveStatus) => void;
  /** Receives a call that sends pending edits and resolves to why they were not saved. */
  flushRef?: MutableRefObject<(() => Promise<string | null>) | null>;
}) {
  const directStateRead = useRef<Promise<void> | null>(null);
  const {
    value: brief,
    set,
    status,
    flush,
  } = useFieldAutosave(
    detail.brief,
    async next => {
      // Let main associate existing shots with the previous summary before replacing it.
      await directStateRead.current;
      const result = await api.updateBrief({ id: detail.id, brief: next });
      if (result.ok) onSaved(result.value);
      return result;
    },
    paused
  );
  useReportStatus(status, onStatusChange);
  const [state, setState] = useState<ProductionDirectState | null>(null);
  const [steps, setSteps] = useState<DirectorSteps>({});
  const [source, setSource] = useState<Source>('cloud');
  const [voice, setVoice] = useState(DEFAULT_KOKORO_VOICE);
  const [look, setLook] = useState<ProductionTemplateId | null>(null);
  const [files, setFiles] = useState<ProductionContextFile[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saver = useDirectSaver(directApi, detail.id, setError);
  const [kept] = useState(() => EXTRA_FIELDS.filter(({ field }) => detail.brief[field]).map(({ field }) => field));

  useEffect(() => {
    let live = true;
    directStateRead.current = directApi
      ? directApi
          .state({ id: detail.id })
          .then(result => {
            if (!live) return;
            if (!result.ok) {
              setError(result.error.message);
              return;
            }
            setSteps(result.value.steps);
            setSource(initialSource(result.value));
            setVoice(result.value.voice ?? DEFAULT_KOKORO_VOICE);
            setLook(result.value.look ?? null);
            setFiles(result.value.files ?? []);
            setState(result.value);
          })
          .catch((cause: unknown) => {
            if (live) setError(cause instanceof Error ? cause.message : String(cause));
          })
      : null;
    void api
      .linkedFolder?.({ id: detail.id })
      .then(result => {
        if (!live) return;
        if (result.ok) setFolder(result.value);
        else setError(result.error.message);
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      live = false;
    };
  }, [api, directApi, detail.id]);

  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = async () => {
      const briefError = await flush();
      const directError = await saver.settled();
      return briefError ?? directError;
    };
    return () => {
      flushRef.current = null;
    };
  }, [flushRef, flush, saver]);

  const removing = useRef(new Set<string>());
  useEffect(() => {
    for (const fileId of removed) {
      if (removing.current.has(fileId)) continue;
      removing.current.add(fileId);
      // After the pending brief edit, or main would write the older brief back over it.
      void saver.save({ removeProductId: fileId }, flush()).then(async result => {
        if (result.ok) await onKitChanged?.();
        removing.current.delete(fileId);
        setRemoved(current => current.filter(id => id !== fileId));
      });
    }
  }, [removed, saver, flush, onKitChanged]);

  const productIds = [
    ...new Set([...(detail.brandKit?.productFileIds ?? []), ...(brief.productFileId ? [brief.productFileId] : [])]),
  ].filter(id => !removed.includes(id));
  const extras = EXTRA_FIELDS.filter(
    ({ field }) => kept.includes(field) || brief[field] || (field === 'tone' && detail.template === 'short_film')
  );

  return (
    <PlanningSection label="Brief" testId="production-brief-panel">
      <DirectFields
        idPrefix="production-brief"
        briefTestId="production-brief-summary-input"
        brief={brief.summary ?? ''}
        onBrief={summary => set(current => withField(current, 'summary', summary))}
        disabled={paused || readOnly}
        productionId={detail.id}
        library={api}
        state={state}
        steps={steps}
        onSteps={next => {
          setSteps(next);
          void saver.save({ steps: source === 'local' && state?.local ? localToolSteps(next, state.local) : next });
        }}
        source={source}
        onSource={next => {
          setSource(next);
          if (next === 'local' && state?.local) {
            void saver.save({ modes: LOCAL_TOOLS_MODES, steps: localToolSteps(steps, state.local) });
          } else if (next === 'cloud') {
            void saver.save({ modes: {}, steps });
          }
        }}
        voice={voice}
        onVoice={next => {
          setVoice(next);
          void saver.save({ voice: next });
        }}
        look={look}
        onLook={next => {
          setLook(next);
          void saver.save({ look: next });
        }}
        files={files.filter(file => !file.saved || productIds.includes(file.fileId))}
        onFiles={next => {
          setFiles(next);
          void saver.save({ files: next });
        }}
        savedProductIds={productIds}
        onRemoveProduct={fileId => {
          setRemoved(current => [...current, fileId]);
          if (brief.productFileId === fileId) set(current => withField(current, 'productFileId', ''));
        }}
        folder={folder}
        onFolder={setFolder}
        {...(onBusyChange ? { onBusyChange } : {})}
        onProjectBrief={project =>
          set(current => withField(current, 'summary', withProjectBrief(current.summary ?? '', project)))
        }
        {...(onKitChanged ? { onProjectImported: next => void onKitChanged(next) } : {})}
        extra={extras.map(({ field, label, placeholder }) => (
          <Stack key={field} spacing={0.5}>
            <FieldLabel htmlFor={`production-brief-${field}`}>{label}</FieldLabel>
            <Input
              size="sm"
              placeholder={placeholder}
              value={brief[field] ?? ''}
              disabled={paused || readOnly}
              onChange={event => set(current => withField(current, field, event.target.value))}
              slotProps={{
                input: {
                  id: `production-brief-${field}`,
                  maxLength: STUDIO_COMPOSITION_LIMITS.briefFieldMaxLength,
                  'data-testid': `production-brief-${field}-input`,
                },
              }}
            />
          </Stack>
        ))}
      />
      {error && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="production-brief-direct-error">
          {error}
        </Typography>
      )}
    </PlanningSection>
  );
}
