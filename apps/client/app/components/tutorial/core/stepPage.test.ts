import { describe, expect, it } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import { isUnderPage, stepDestinationOf } from './stepPage';

const step = (id: string, anchor?: string): TutorialStep => ({ id, type: 'point', body: '', anchor });

// Shaped like the core Projects and Import history walks, which leave their notebook part of the way.
const steps: TutorialStep[] = [
  step('open-projects', 'sidenav-nav-projects'),
  step('create', 'new-project-btn'),
  step('name'),
  step('files-tab', 'project-tab-files'),
  step('notebooks-tab', 'project-tab-notebooks'),
  step('open-notebook', 'project-session-title-link'),
  step('ask', 'session-bottom-container'),
  step('ask-done'),
  step('settings', 'settings-tab'),
  step('open-importer', 'settings-import-history-btn'),
  step('upload'),
  step('after'),
];

describe('stepDestinationOf', () => {
  it.each([
    ['create', '/projects'],
    ['files-tab', '/projects'],
    ['notebooks-tab', '/projects'],
    ['open-notebook', '/projects'],
    ['settings', '/profile'],
    ['open-importer', '/profile'],
  ])('puts %s on %s', (stepId, page) => {
    expect(stepDestinationOf(steps, stepId)?.to).toBe(page);
  });

  it('opens the profile Settings tab for the import button, which renders only there', () => {
    expect(stepDestinationOf(steps, 'open-importer')).toEqual({ to: '/profile', search: { tab: 'settings' } });
  });

  it('opens the Settings tab for the unanchored steps that follow the import button', () => {
    expect(stepDestinationOf(steps, 'upload')).toEqual({ to: '/profile', search: { tab: 'settings' } });
    expect(stepDestinationOf(steps, 'after')).toEqual({ to: '/profile', search: { tab: 'settings' } });
  });

  it('leaves the profile tab to the page default for the settings tab itself, which shows on every tab', () => {
    expect(stepDestinationOf(steps, 'settings')).toEqual({ to: '/profile' });
  });

  it('puts a step with no anchor where the nearest anchored step before it shows', () => {
    expect(stepDestinationOf(steps, 'name')?.to).toBe('/projects');
    expect(stepDestinationOf(steps, 'after')?.to).toBe('/profile');
    expect(stepDestinationOf(steps, 'ask-done')).toBeUndefined();
  });

  it('keeps a step whose anchor is on no known page on the notebook', () => {
    expect(stepDestinationOf(steps, 'open-projects')).toBeUndefined();
    expect(stepDestinationOf(steps, 'ask')).toBeUndefined();
    expect(stepDestinationOf([step('a', 'constructor')], 'a')).toBeUndefined();
  });

  it('keeps an unknown step, or an unanchored first step, on the notebook', () => {
    expect(stepDestinationOf(steps, 'gone')).toBeUndefined();
    expect(stepDestinationOf([step('first'), step('next', 'new-project-btn')], 'first')).toBeUndefined();
  });
});

describe('isUnderPage', () => {
  it('counts the page and pages under it', () => {
    expect(isUnderPage('/projects', '/projects')).toBe(true);
    expect(isUnderPage('/projects/p1', '/projects')).toBe(true);
  });

  it('does not count another page that shares the prefix', () => {
    expect(isUnderPage('/projectsx', '/projects')).toBe(false);
    expect(isUnderPage('/notebooks/p1', '/projects')).toBe(false);
  });
});
