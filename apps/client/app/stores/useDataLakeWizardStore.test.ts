import { describe, it, expect, afterEach } from 'vitest';
import { toWizardTargetLake, useDataLakeWizardStore } from './useDataLakeWizardStore';
import type { WizardFile } from '../utils/folderTreeParser';
import { MAX_TAG_PREFIX_LENGTH, tagPrefixIssue } from '@bike4mind/common';

/**
 * Opening the wizard must start a genuinely clean create session - no config, tag prefix,
 * file, or opt-in choice from a prior session leaks into the next one.
 */

const staleFile = (): WizardFile => ({
  file: new File(['x'], 'a.txt', { type: 'text/plain' }),
  relativePath: 'old/a.txt',
  size: 1,
  type: 'text/plain',
  excluded: false,
  isDuplicate: false,
});

const seedStaleSession = () =>
  useDataLakeWizardStore.setState({
    allFiles: [staleFile()],
    optionalSteps: { preview: true, taxonomy: true },
    config: {
      name: 'Old Lake',
      description: 'old',
      tagPrefix: 'old:',
      requiredUserTag: 'x',
      requiredEntitlement: 'y',
      conflictResolution: 'skip',
    },
  });

/**
 * The create wizard asks for a source before anything else (#3817), and the answer decides the new
 * lake's origin - so switching it must not carry the abandoned source's content into the lake the
 * next one creates.
 */
describe('useDataLakeWizardStore - the chosen create source', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  it('starts unanswered, so the cards are what a fresh create shows', () => {
    useDataLakeWizardStore.getState().openWizard();

    expect(useDataLakeWizardStore.getState().createSource).toBeNull();
  });

  it('never asks in append mode - the target lake already declares its origin', () => {
    useDataLakeWizardStore.getState().openWizardForLake({
      id: 'lake1',
      slug: 'niche',
      name: 'Niche',
      fileTagPrefix: 'niche:',
      organizationId: 'org-1',
      canManage: true,
      isCreator: true,
    });

    expect(useDataLakeWizardStore.getState().createSource).toBe('upload');
  });

  it('drops all upload state the abandoned source gathered', () => {
    useDataLakeWizardStore.getState().setCreateSource('upload');
    useDataLakeWizardStore.setState({
      allFiles: [staleFile()],
      pendingDriveFolder: { driveFolderId: 'FOLDER1' },
      recoverableLake: { id: 'lake-1', tagPrefix: 'old:', slug: 'old' },
      hashingProgress: { total: 2, completed: 1, status: 'hashing' },
      duplicateCheckResults: { duplicateCount: 1, checkedAt: 1 },
    });

    useDataLakeWizardStore.getState().setCreateSource('googleDrive');

    const s = useDataLakeWizardStore.getState();
    expect(s.createSource).toBe('googleDrive');
    expect(s.allFiles).toEqual([]);
    expect(s.pendingDriveFolder).toBeNull();
    expect(s.recoverableLake).toBeNull();
    expect(s.hashingProgress).toEqual({ total: 0, completed: 0, status: 'idle' });
    expect(s.duplicateCheckResults).toBeNull();
  });

  it('keeps what the current source gathered when it is re-selected', () => {
    useDataLakeWizardStore.getState().setCreateSource('upload');
    useDataLakeWizardStore.setState({ allFiles: [staleFile()] });

    useDataLakeWizardStore.getState().setCreateSource('upload');

    expect(useDataLakeWizardStore.getState().allFiles).toHaveLength(1);
  });

  it('clears the answer when the user goes back to the cards', () => {
    useDataLakeWizardStore.getState().setCreateSource('googleDrive');

    useDataLakeWizardStore.getState().setCreateSource(null);

    expect(useDataLakeWizardStore.getState().createSource).toBeNull();
  });
});

describe('useDataLakeWizardStore - open starts a clean session', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  it('openWizard clears a prior session (no config/prefix/files leak)', () => {
    seedStaleSession();
    useDataLakeWizardStore.getState().setCreateSource('googleDrive');

    useDataLakeWizardStore.getState().openWizard();

    const s = useDataLakeWizardStore.getState();
    expect(s.isOpen).toBe(true);
    expect(s.step).toBe('source');
    expect(s.targetLake).toBeNull();
    // A prior session's source must not pre-answer the new session's first question.
    expect(s.createSource).toBeNull();
    expect(s.allFiles).toEqual([]);
    expect(s.config.name).toBe('');
    expect(s.config.tagPrefix).toBe('');
    // Opt-ins are per-session: a prior session's choices must not silently re-expand the flow.
    expect(s.optionalSteps).toEqual({ preview: false, taxonomy: false });
  });

  // A lake remembered from an earlier, unrelated failed session must never be offered
  // for reuse to a brand new one.
  it('openWizard clears a recoverableLake left over from a prior failed session', () => {
    useDataLakeWizardStore.getState().setRecoverableLake({ id: 'lake1', tagPrefix: 'old:' });

    useDataLakeWizardStore.getState().openWizard();

    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });

  it('openWizardForLake clears a prior session and preseeds config from the lake only', () => {
    seedStaleSession();

    useDataLakeWizardStore.getState().openWizardForLake({
      id: 'l1',
      slug: 'niche',
      name: 'Niche',
      fileTagPrefix: 'niche:',
    });

    const s = useDataLakeWizardStore.getState();
    expect(s.targetLake?.id).toBe('l1');
    expect(s.allFiles).toEqual([]);
    expect(s.config.name).toBe('Niche');
    expect(s.config.tagPrefix).toBe('niche:');
    // Stale fields from the prior session don't survive.
    expect(s.config.description).toBe('');
    expect(s.config.requiredUserTag).toBe('');
    expect(s.optionalSteps).toEqual({ preview: false, taxonomy: false });
  });
});

describe('useDataLakeWizardStore - deriveTagPrefixFromName', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  const setName = (name: string) => useDataLakeWizardStore.getState().setConfig({ name });

  it('re-derives after a rename', () => {
    setName('Legal Contracts');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    setName('Medical Records');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('medical-records:');
  });

  it('never clobbers a prefix the user edited by hand', () => {
    setName('Legal Contracts');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();
    useDataLakeWizardStore.getState().setTagPrefix('custom:');

    setName('Medical Records');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('custom:');
  });

  it('never clobbers a hand-typed prefix that happens to match the derived value', () => {
    setName('Legal Contracts');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();
    // Retyping the exact same value the auto-derive produced must still count as "typed by
    // hand" - it must not leave the auto-derive provenance marker set.
    useDataLakeWizardStore.getState().setTagPrefix('legal-contracts:');

    setName('Medical Records');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('legal-contracts:');
  });

  it('refuses to derive into the reserved datalake: namespace', () => {
    // The server rejects it and Start Upload gates on it, so seeding it would block the user
    // over a value they never typed. Leaving it empty keeps the field theirs to fill.
    setName('Datalake');

    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('');
  });

  // The reported bug: the derived prefix came straight off the slug, whose own max is 60,
  // so a long name handed the user a value the create endpoint refuses at 30.
  it('caps the derived prefix at the server maximum', () => {
    setName('Triage Router Dry-Run Test (Ken, delete after)');

    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    const prefix = useDataLakeWizardStore.getState().config.tagPrefix;
    expect(prefix).toBe('triage-router-dry-run-test-ke:');
    expect(prefix.length).toBeLessThanOrEqual(MAX_TAG_PREFIX_LENGTH);
    expect(tagPrefixIssue(prefix)).toBeNull();
  });

  // The cut can land on a word boundary and leave "...test-:" - slugifyDataLakeName only
  // trims hyphens after its own 60-slice, so the second cut needs its own trim.
  it('leaves no dangling hyphen when the cap lands on a word boundary', () => {
    // This name's slug has its 29th character on a hyphen, so an un-trimmed cut would
    // produce "product-launch-retrospective-:".
    setName('Product Launch Retrospective Notes');

    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('product-launch-retrospective:');
  });

  // Pairs with the reserved-namespace case above: both are "nothing usable to offer", and both
  // must leave the field empty rather than seeding a value the user never typed. Without the
  // empty-stem guard in deriveTagPrefixFromLakeName this seeds a bare ':'.
  it('seeds nothing for a name with no alphanumerics', () => {
    setName('!!!');

    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('');
  });

  // The same guard must also CLEAR a prefix it previously derived - the rename contract is that
  // an auto-derived prefix never outlives the name it quotes.
  it('clears a previously derived prefix when the name loses its alphanumerics', () => {
    setName('Legal Contracts');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();
    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('legal-contracts:');

    setName('!!!');
    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('');
  });

  it('still derives for a name that merely starts with the reserved word', () => {
    setName('Datalake Archive');

    useDataLakeWizardStore.getState().deriveTagPrefixFromName();

    expect(useDataLakeWizardStore.getState().config.tagPrefix).toBe('datalake-archive:');
  });
});

describe('useDataLakeWizardStore - setRecoverableLake', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  it('sets and clears the remembered lake', () => {
    useDataLakeWizardStore.getState().setRecoverableLake({ id: 'lake1', tagPrefix: 'legal:' });
    expect(useDataLakeWizardStore.getState().recoverableLake).toEqual({ id: 'lake1', tagPrefix: 'legal:' });

    useDataLakeWizardStore.getState().setRecoverableLake(null);
    expect(useDataLakeWizardStore.getState().recoverableLake).toBeNull();
  });
});

describe('useDataLakeWizardStore - optional step opt-ins', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  it('toggles one step without disturbing the other', () => {
    useDataLakeWizardStore.getState().setOptionalStep('taxonomy', true);
    expect(useDataLakeWizardStore.getState().optionalSteps).toEqual({ preview: false, taxonomy: true });

    useDataLakeWizardStore.getState().setOptionalStep('preview', true);
    expect(useDataLakeWizardStore.getState().optionalSteps).toEqual({ preview: true, taxonomy: true });

    useDataLakeWizardStore.getState().setOptionalStep('taxonomy', false);
    expect(useDataLakeWizardStore.getState().optionalSteps).toEqual({ preview: true, taxonomy: false });
  });
});

describe('useDataLakeWizardStore - GitHub repository picker', () => {
  afterEach(() => useDataLakeWizardStore.setState({ gitHubRepoPickerLakeId: null }));

  it('opens for a lake id and closes back to null', () => {
    expect(useDataLakeWizardStore.getState().gitHubRepoPickerLakeId).toBeNull();

    useDataLakeWizardStore.getState().openGitHubRepoPicker('lake1');
    expect(useDataLakeWizardStore.getState().gitHubRepoPickerLakeId).toBe('lake1');

    useDataLakeWizardStore.getState().closeGitHubRepoPicker();
    expect(useDataLakeWizardStore.getState().gitHubRepoPickerLakeId).toBeNull();
  });

  // The picker is mounted inside the manager: left set, it would reappear on the next manager open.
  it('closes with the manager', () => {
    useDataLakeWizardStore.getState().openManager('mine', 'lake1');
    useDataLakeWizardStore.getState().openGitHubRepoPicker('lake1');
    useDataLakeWizardStore.getState().closeManager();
    expect(useDataLakeWizardStore.getState().gitHubRepoPickerLakeId).toBeNull();
  });
});

describe('useDataLakeWizardStore - GitHub connect failure', () => {
  afterEach(() => useDataLakeWizardStore.setState({ gitHubConnectFailure: null }));

  it('records the failed lake and its reason, and clears back to null', () => {
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toBeNull();

    useDataLakeWizardStore.getState().setGitHubConnectFailure({ lakeId: 'lake1', message: 'Cancelled.' });
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toEqual({ lakeId: 'lake1', message: 'Cancelled.' });

    useDataLakeWizardStore.getState().setGitHubConnectFailure(null);
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toBeNull();
  });

  // Left set, a stale reason would reappear on the lake the next time the manager opens.
  it('clears with the manager', () => {
    useDataLakeWizardStore.getState().openManager('mine', 'lake1');
    useDataLakeWizardStore.getState().setGitHubConnectFailure({ lakeId: 'lake1', message: 'Cancelled.' });
    useDataLakeWizardStore.getState().closeManager();
    expect(useDataLakeWizardStore.getState().gitHubConnectFailure).toBeNull();
  });
});

describe('toWizardTargetLake', () => {
  const lake = { id: 'lake1', slug: 'docs', name: 'Docs', fileTagPrefix: 'docs', isCreator: false };

  it('carries the origin, so the GitHub connect control can ask to switch a curated lake', () => {
    expect(toWizardTargetLake({ ...lake, origin: 'curated' }).origin).toBe('curated');
    expect(toWizardTargetLake({ ...lake, origin: 'connector-fed' }).origin).toBe('connector-fed');
  });

  it('leaves an absent origin absent, which the control reads as curated', () => {
    expect(toWizardTargetLake(lake).origin).toBeUndefined();
  });
});

describe('useDataLakeWizardStore - adoptAutoTagPrefix', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());

  const store = () => useDataLakeWizardStore.getState();

  it('adopts over an auto-derived prefix and keeps it re-derivable on rename', () => {
    store().setConfig({ name: 'Acme' });
    store().deriveTagPrefixFromName();

    store().adoptAutoTagPrefix('acme-1:');
    expect(store().config.tagPrefix).toBe('acme-1:');

    store().setConfig({ name: 'Globex' });
    store().deriveTagPrefixFromName();
    expect(store().config.tagPrefix).toBe('globex:');
  });

  // Leaving Configure and coming back must not drop the free `-N` back to the held base: a retry
  // would then miss the lake its failed attempt archived under that `-N`.
  it('keeps an adopted prefix when the name is unchanged', () => {
    store().setConfig({ name: 'Acme' });
    store().deriveTagPrefixFromName();
    store().adoptAutoTagPrefix('acme-1:');

    store().deriveTagPrefixFromName();

    expect(store().config.tagPrefix).toBe('acme-1:');
  });

  it('never overwrites a prefix the user typed', () => {
    store().setConfig({ name: 'Acme' });
    store().deriveTagPrefixFromName();
    store().setTagPrefix('legal:');

    store().adoptAutoTagPrefix('acme-1:');

    expect(store().config.tagPrefix).toBe('legal:');
  });
});

describe('useDataLakeWizardStore - topic schedule floor', () => {
  afterEach(() => useDataLakeWizardStore.getState().resetWizard());
  const store = () => useDataLakeWizardStore.getState();

  it('falls back to every 6 hours when a feed-only hourly schedule meets the search source', () => {
    store().setTopic({ source: 'feed', cadence: 'hourly' });
    expect(store().topic.cadence).toBe('hourly');

    store().setTopic({ source: 'search' });

    expect(store().topic.cadence).toBe('every_6_hours');
  });

  it('keeps hourly on a feed and daily on search', () => {
    store().setTopic({ source: 'feed', cadence: 'hourly' });
    expect(store().topic.cadence).toBe('hourly');

    store().setTopic({ source: 'search', cadence: 'daily' });
    expect(store().topic.cadence).toBe('daily');
  });
});
