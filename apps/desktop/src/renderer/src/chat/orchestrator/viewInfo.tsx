import { useMemo, type ReactNode } from 'react';
import {
  AquariumIcon,
  BoardIcon,
  ConstellationIcon,
  PlanIcon,
  SwimlanesIcon,
  TableIcon,
  TavernIcon,
  TileWallIcon,
  TransitIcon,
} from '../icons';
import type { OrchestratorViewId } from './orchestratorViews';
import type { AgentDetailsSkin } from './AgentPeekDrawer';
import type { FinaleHostArt, FinaleLook } from './FinaleBanner';
import type { SceneDefinition } from './scene/sceneDefinition';
import { skinScene } from './scene/sceneSkin';
import { useSkinTheme } from './skins';
import { OFFICE_SCENE } from './office/officeScene';
import { TAVERN_SCENE } from './tavern/tavernScene';
import { AQUARIUM_SCENE } from './aquarium/aquariumScene';

// Data only, kept apart from the ViewSwitcher menu so the chat shell can read it without loading the menu.

export type ViewGroup = 'scene' | 'layout';

/** What the stage and shell need to know about a scene view, so neither checks a view id. */
export interface SceneStageInfo {
  /** Draws the parent as a host character, so the finale banner and the empty prompt sit in the scene. */
  host: boolean;
  /** Answers every agent request in its own dialogue box, so the stage and composer leave theirs out. */
  inSceneDecisions: boolean;
  finale: FinaleLook;
  /** The host's portrait on the finale banner; the Innkeeper if unset. */
  hostArt?: FinaleHostArt;
  /** The scene's lines for the settled Needs-you card, quiet header, talk button, empty stage and finale. */
  copy: SceneDefinition['copy']['stage'];
  /** The scene as it ships; useSceneStageInfo reads the active skin's version of it. */
  definition: SceneDefinition;
}

/** A scene on the framework (scene/SceneStage) has every feature, so its info is read off its definition. */
const frameworkScene = (scene: SceneDefinition): SceneStageInfo => ({
  host: true,
  inSceneDecisions: true,
  finale: scene.look.finale,
  hostArt: scene.cast.host.sprites,
  copy: scene.copy.stage,
  definition: scene,
});

const TAVERN_STAGE_COPY = TAVERN_SCENE.copy.stage;

interface ViewInfo {
  label: string;
  description: string;
  group: ViewGroup;
  icon: ReactNode;
  /** Settles into a quiet scene when idle (ambient.ts), so the menu offers "Quiet when idle". */
  ambient: boolean;
  detailsSkin?: AgentDetailsSkin;
  /** Set for every `scene` view. */
  scene?: SceneStageInfo;
}

/** Every view's menu entry; typed by id so adding a view to ORCHESTRATOR_VIEWS fails until it has one. */
export const ORCHESTRATOR_VIEW_INFO: Record<OrchestratorViewId, ViewInfo> = {
  tavern: {
    label: 'Tavern',
    description: 'Agents as characters around the inn',
    group: 'scene',
    icon: <TavernIcon />,
    ambient: true,
    detailsSkin: {
      light: { background: '#f2ece1', border: '#c4b8a5' },
      dark: { background: '#29251f', border: '#5d5345' },
    },
    scene: frameworkScene(TAVERN_SCENE),
  },
  aquarium: {
    label: 'Aquarium',
    description: 'A quiet tank, one fish per agent',
    group: 'scene',
    icon: <AquariumIcon />,
    ambient: true,
    detailsSkin: {
      light: { background: '#e7eff0', border: '#a9bec3' },
      dark: { background: '#1d2c31', border: '#49616a' },
    },
    scene: frameworkScene(AQUARIUM_SCENE),
  },
  office: {
    label: 'Office',
    description: 'Manager and the team at Paper company',
    group: 'scene',
    icon: <BoardIcon />,
    ambient: true,
    detailsSkin: {
      light: { background: '#eef0e6', border: '#aebbab' },
      dark: { background: '#222d2a', border: '#4c5f58' },
      radius: '2px',
    },
    scene: frameworkScene(OFFICE_SCENE),
  },
  board: {
    label: 'Board',
    description: 'Columns by state, like a kanban',
    group: 'layout',
    icon: <BoardIcon />,
    ambient: false,
  },
  table: {
    label: 'Table',
    description: 'Every agent in sortable rows',
    group: 'layout',
    icon: <TableIcon />,
    ambient: false,
  },
  plan: {
    label: 'Plan',
    description: 'Done, working on and next for every agent',
    group: 'layout',
    icon: <PlanIcon />,
    ambient: false,
  },
  'tile-wall': {
    label: 'Tile Wall',
    description: 'A calm grid, one tile per agent',
    group: 'layout',
    icon: <TileWallIcon />,
    ambient: false,
  },
  swimlanes: {
    label: 'Swimlanes',
    description: 'One lane per agent, nested under its parent',
    group: 'layout',
    icon: <SwimlanesIcon />,
    ambient: false,
  },
  constellation: {
    label: 'Constellation',
    description: 'Agents as stars around the orchestrator',
    group: 'layout',
    icon: <ConstellationIcon />,
    ambient: false,
  },
  transit: {
    label: 'Transit',
    description: 'A line of stops, agents placed by phase',
    group: 'layout',
    icon: <TransitIcon />,
    ambient: false,
  },
};

/**
 * A scene view's info as the active skin dresses it (copy, host art); undefined for a layout. The feature
 * flags and `definition` stay the view's own, so a skinned scene has exactly the features of the bare one.
 */
export function useSceneStageInfo(view: OrchestratorViewId): SceneStageInfo | undefined {
  const theme = useSkinTheme();
  const info = ORCHESTRATOR_VIEW_INFO[view].scene;
  const block = info && theme.scenes[info.definition.id];
  return useMemo(() => {
    if (!info || !block) return info;
    const skinned = skinScene(info.definition, block, theme.id);
    return { ...info, hostArt: skinned.cast.host.sprites, copy: skinned.copy.stage };
  }, [info, block, theme.id]);
}

/** A view's stage lines under the active skin; a layout, which never settles or hosts, falls back to the Tavern's. */
export function useSceneStageCopy(view: OrchestratorViewId): SceneStageInfo['copy'] {
  return useSceneStageInfo(view)?.copy ?? TAVERN_STAGE_COPY;
}
