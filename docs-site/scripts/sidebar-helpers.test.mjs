import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findUngroupedDirs, filterContributing } from './sidebar-helpers.mjs';

const groups = [
  ['Use', ['features']],
  ['Contribute', ['developers/contributing', 'testing']],
];

test('findUngroupedDirs: reports directories in no group', () => {
  assert.deepEqual(findUngroupedDirs(groups, ['features', 'testing', 'newdir'], []), ['newdir']);
});

test('findUngroupedDirs: counts a nested entry as its top-level directory', () => {
  assert.deepEqual(findUngroupedDirs(groups, ['developers'], []), []);
});

test('findUngroupedDirs: skips excluded and underscore-prefixed directories', () => {
  assert.deepEqual(findUngroupedDirs(groups, ['security', '_partials', 'features'], ['security']), []);
});

test('filterContributing: removes only the contributing category', () => {
  const keep = { type: 'doc', id: 'developers/building-on-b4m' };
  const contributing = {
    type: 'category',
    label: 'Contributing',
    items: [{ type: 'doc', id: 'developers/contributing/development' }],
  };
  const other = { type: 'category', label: 'Other', items: [{ type: 'doc', id: 'developers/other/x' }] };
  assert.deepEqual(filterContributing([keep, contributing, other]), [keep, other]);
});
