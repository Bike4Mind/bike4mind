import type { TutorialStep } from '@bike4mind/common';
import { PROJECTS_SHEET_NAME } from './sheet';

export const PROJECTS_PROMPT = `Using ${PROJECTS_SHEET_NAME}, what is due in week 2, and who owns each task?`;

// Plain point steps: the walk crosses to the Projects page and back, and the host keeps the card on screen there.
// Steps 2-8 keep the card where the one before left it, so it does not hop between corners.
export const PROJECTS_STEPS: TutorialStep[] = [
  {
    id: 'projects-open',
    type: 'guided-point',
    anchor: 'sidenav-nav-projects',
    placement: 'right',
    // The card follows the entry to More when the sidebar folds Projects there.
    params: { navKey: 'projects', completeWhen: { route: '^/projects/?$' } },
    title: 'Open Projects',
    body: 'A project keeps notebooks and files together, so its notebooks can use its files. Open Projects in the side menu, or in More if it is not listed.',
  },
  {
    id: 'projects-create',
    type: 'guided-point',
    keepPosition: true,
    anchor: 'new-project-btn',
    placement: 'below',
    params: { completeWhen: { element: 'name-input' } },
    title: 'Make a project',
    body: 'Press New Project to open the form.',
  },
  // The dialog steps carry no anchor: the dialog covers it, and an anchored card on a phone docks on the edge
  // away from the anchor, over the dialog's own buttons. Unanchored, the card docks above what it avoids.
  {
    id: 'projects-name',
    type: 'guided-point',
    keepPosition: true,
    placement: 'left',
    avoid: '[data-testid="create-project-submit-btn"]',
    // A rerun of the tutorial finds the earlier run's project, so the sample name takes a free suffix.
    params: {
      fill: { testid: 'name-input', value: 'Website refresh', uniqueAmong: 'projects' },
      completeWhen: { route: '^/projects/[^/]+' },
    },
    title: 'Name it',
    body: 'A sample name is filled in. Change it if you like, then press Create Project.',
  },
  {
    id: 'projects-files-tab',
    type: 'point',
    keepPosition: true,
    anchor: 'project-tab-files',
    placement: 'below',
    // Once File Browser opens over the tab, the card docks clear of the button that adds the picked file.
    avoid: '[data-testid="file-browser-add-files-btn"]',
    title: 'Add a file',
    body: 'Open Project Files and press File Browser, then press Next.',
  },
  {
    id: 'projects-pick-file',
    type: 'guided-point',
    keepPosition: true,
    placement: 'left',
    avoid: '[data-testid="file-browser-add-files-btn"]',
    params: { ringFile: { fileName: PROJECTS_SHEET_NAME } },
    title: 'Pick the file',
    body: 'Pick sample-project-plan.csv and add it. We put that made-up file in your files for this. Then press Next.',
  },
  {
    id: 'projects-notebooks-tab',
    type: 'point',
    keepPosition: true,
    anchor: 'project-tab-notebooks',
    placement: 'below',
    avoid: '[data-testid="generic-add-items-submit-btn"]',
    title: 'Bring in this notebook',
    body: 'Open Notebooks and press Add Notebooks, then press Next.',
  },
  {
    id: 'projects-pick-notebook',
    type: 'point',
    keepPosition: true,
    placement: 'left',
    avoid: '[data-testid="generic-add-items-submit-btn"]',
    title: 'Pick this notebook',
    body: 'Tick the top Tutorial: Work in a project, the newest, and add it. Then press Next.',
  },
  {
    id: 'projects-open-notebook',
    type: 'guided-point',
    keepPosition: true,
    anchor: 'project-session-title-link',
    placement: 'below',
    params: { completeWhen: { routeNot: '^/projects' } },
    title: 'Open it from the project',
    body: 'Open the notebook from this list. A notebook opened from its project can use the project files.',
  },
  {
    id: 'projects-ask',
    type: 'prompt',
    turn: 0,
    prompt: PROJECTS_PROMPT,
    // The whole composer, not Send: a phone shows Send only once the box has text.
    anchor: 'session-bottom-container',
    placement: 'above',
    title: 'Ask about the file',
    body: 'A question about the project file is waiting in the message box. Press Send.',
  },
  {
    id: 'projects-done',
    type: 'bridge',
    title: 'Make it yours',
    body: 'Start a project for real work from Projects. To share one, invite teammates from its Members tab.',
    action: 'Done',
  },
];
