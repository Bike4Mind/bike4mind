import { useEffect, useRef, useState } from 'react';
import { useLocation } from '@tanstack/react-router';
import { z } from 'zod';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { useUser } from '@client/app/contexts/UserContext';
import { useGetJoinedProjects } from '@client/app/hooks/data/projects';
import { PointStep, useAttachCue } from '../genericSteps';
import type { TutorialStepProps } from '../types';

const paramsSchema = z.object({
  /** The sidebar entry to point at: its row, else the More menu that holds it, else More itself. */
  navKey: z.string().optional(),
  /** What moves the step on besides Next: the route matching, the route no longer matching, or an element showing. */
  completeWhen: z
    .object({ route: z.string().optional(), routeNot: z.string().optional(), element: z.string().optional() })
    .optional(),
  /**
   * Types `value` into the input once it shows, unless the user already typed something. With `uniqueAmong`,
   * a numeric suffix keeps the value clear of names the user already has, so a rerun does not hit a duplicate.
   */
  fill: z.object({ testid: z.string(), value: z.string(), uniqueAmong: z.enum(['projects']).optional() }).optional(),
  /** Rings the module's sample file in the File Browser, as the attach step does. */
  ringFile: z.object({ fileName: z.string() }).optional(),
  /** The anchor sits in the side menu, which a phone keeps behind its menu button until opened. */
  inSideMenu: z.boolean().optional(),
});

type GuidedParams = z.infer<typeof paramsSchema>;

const byTestid = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(testid)}"]`);

function observeBody(callback: () => void) {
  callback();
  const observer = new MutationObserver(callback);
  observer.observe(document.body, { childList: true, subtree: true });
  return () => observer.disconnect();
}

/** Keeps the latest `complete`, since the runner hands a fresh one each render. */
function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

function NavCue({ navKey, setAnchor }: Pick<TutorialStepProps, 'setAnchor'> & { navKey: string }) {
  useEffect(() => {
    let current: string | undefined;
    let announced = false;
    return observeBody(() => {
      const anchor = [`sidenav-more-${navKey}`, `sidenav-nav-${navKey}`, 'sidenav-nav-more'].find(byTestid);
      // The body mutates constantly; only a changed anchor is worth a runner re-render.
      if (announced && anchor === current) return;
      announced = true;
      current = anchor;
      setAnchor(anchor, { placement: 'right' });
    });
  }, [navKey, setAnchor]);
  return null;
}

/** The phone header's button that opens the side menu drawer; `aria-expanded` says whether it is open. */
export const SIDE_MENU_BUTTON_ANCHOR = 'notebook-header-menu-btn';

/**
 * On a phone, rings the menu button while the side menu is closed, so the card points at something the user can
 * press instead of floating with nothing ringed. Desktop shows the side menu, so the step's own anchor stands.
 */
function SideMenuCue({ setAnchor }: Pick<TutorialStepProps, 'setAnchor'>) {
  const phone = useIsMobile();
  useEffect(() => {
    if (!phone) return;
    let ringing: boolean | undefined;
    const sync = () => {
      const closed = byTestid(SIDE_MENU_BUTTON_ANCHOR)?.getAttribute('aria-expanded') === 'false';
      if (closed === ringing) return;
      ringing = closed;
      // The button sits in the header, outside the step's scope inside the menu.
      setAnchor(closed ? SIDE_MENU_BUTTON_ANCHOR : undefined, closed ? { scope: undefined } : undefined);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded'],
    });
    return () => {
      observer.disconnect();
      // Widened past phone width with the menu closed: the step's own anchor shows again.
      if (ringing) setAnchor(undefined);
    };
  }, [phone, setAnchor]);
  return null;
}

function RouteWatch({ when, complete }: { when: NonNullable<GuidedParams['completeWhen']>; complete: () => void }) {
  const pathname = useLocation({ select: location => location.pathname });
  const completeRef = useLatest(complete);
  const { route, routeNot } = when;
  useEffect(() => {
    const matches = route !== undefined && new RegExp(route).test(pathname);
    const left = routeNot !== undefined && !new RegExp(routeNot).test(pathname);
    if (matches || left) completeRef.current();
  }, [pathname, route, routeNot, completeRef]);
  return null;
}

function ElementWatch({ testid, complete }: { testid: string; complete: () => void }) {
  const completeRef = useLatest(complete);
  useEffect(
    () =>
      observeBody(() => {
        if (byTestid(testid)) completeRef.current();
      }),
    [testid, completeRef]
  );
  return null;
}

/** `base`, or `base 2`, `base 3`, ... whichever is first not in `taken`. Exact match, as the unique index is. */
export function freeName(base: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/**
 * Fills once the user's project names are known; a failed lookup resolves to none, so it still fills. Waits for
 * a fetch after mount: creating a project does not refresh this cached list, so a cached copy can miss the
 * earlier run's project.
 */
function FillUniqueProjectName({ testid, value }: { testid: string; value: string }) {
  const { currentUser } = useUser();
  const { data: projects, isFetchedAfterMount } = useGetJoinedProjects(currentUser?.id ?? '');
  if (!isFetchedAfterMount || !projects) return null;
  return (
    <FillInput
      testid={testid}
      value={freeName(
        value,
        projects.map(project => project.name)
      )}
    />
  );
}

function FillInput({ testid, value }: { testid: string; value: string }) {
  useEffect(() => {
    let filled = false;
    const stop = observeBody(() => {
      const node = byTestid(testid);
      // Joy's Input forwards data-testid to its root div, so the field sits underneath the node.
      const input = node instanceof HTMLInputElement ? node : node?.querySelector('input');
      if (filled || !input || input.value) return;
      filled = true;
      // The framework tracks the value setter, so assign through the prototype to fire its change handler.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return stop;
  }, [testid, value]);
  return null;
}

function RingFile({
  fileName,
  sheetFileId,
  setAnchor,
}: Pick<TutorialStepProps, 'sheetFileId' | 'setAnchor'> & { fileName: string }) {
  const [fileId, setFileId] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // Without the id the cue still rings the first matching row, so a failed lookup is not worth a message.
    sheetFileId()
      .then(id => live && setFileId(id))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [sheetFileId]);
  const cue = useAttachCue(fileId, fileName);
  useEffect(
    () => setAnchor(cue.anchor, cue.placement && { placement: cue.placement }),
    [cue.anchor, cue.placement, setAnchor]
  );
  return null;
}

/**
 * A point step that also follows what the user does: it moves on when the user's action lands, and can aim
 * the card at a sidebar entry that may sit under More or behind the phone's menu button, type a sample value,
 * or ring the sample file. Next stays as the fallback. `step.params` carries the settings; unreadable ones
 * leave a plain point step.
 */
export function GuidedPointStep(props: TutorialStepProps) {
  const parsed = paramsSchema.safeParse(props.step.params ?? {});
  const params: GuidedParams = parsed.success ? parsed.data : {};
  const { completeWhen, navKey, fill, ringFile, inSideMenu } = params;
  return (
    <>
      {inSideMenu && <SideMenuCue setAnchor={props.setAnchor} />}
      {navKey && <NavCue navKey={navKey} setAnchor={props.setAnchor} />}
      {completeWhen && (completeWhen.route !== undefined || completeWhen.routeNot !== undefined) && (
        <RouteWatch when={completeWhen} complete={props.complete} />
      )}
      {completeWhen?.element && <ElementWatch testid={completeWhen.element} complete={props.complete} />}
      {fill &&
        (fill.uniqueAmong === 'projects' ? (
          <FillUniqueProjectName testid={fill.testid} value={fill.value} />
        ) : (
          <FillInput testid={fill.testid} value={fill.value} />
        ))}
      {ringFile && (
        <RingFile fileName={ringFile.fileName} sheetFileId={props.sheetFileId} setAnchor={props.setAnchor} />
      )}
      <PointStep {...props} />
    </>
  );
}
