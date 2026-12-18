import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { GrantPackageGrants, grantPackageGrantsText } from './GrantPackageGrants';

describe('GrantPackageGrants', () => {
  it('renders storage and landing chips after entitlements and tags', () => {
    render(
      <GrantPackageGrants
        pkg={{ entitlements: ['a:pro'], tags: ['t1'], storageMb: 512, landingPath: '/start' }}
        testId="g"
      />
    );
    expect(screen.getByTestId('g-entitlement-a:pro')).toBeInTheDocument();
    expect(screen.getByTestId('g-tag-t1')).toBeInTheDocument();
    expect(screen.getByTestId('g-storage')).toHaveTextContent('512 MB storage');
    expect(screen.getByTestId('g-landing')).toHaveTextContent('lands on /start');
  });

  it('shows the placeholder only when all four are empty', () => {
    const { rerender } = render(<GrantPackageGrants pkg={{ entitlements: [], tags: [] }} testId="g" />);
    expect(screen.getByTestId('g-none')).toBeInTheDocument();
    rerender(<GrantPackageGrants pkg={{ storageMb: 100 }} testId="g" />);
    expect(screen.queryByTestId('g-none')).not.toBeInTheDocument();
    rerender(<GrantPackageGrants pkg={{ landingPath: '/x' }} testId="g" />);
    expect(screen.queryByTestId('g-none')).not.toBeInTheDocument();
  });

  it('text helper includes storage and landing, and says no grants when empty', () => {
    expect(grantPackageGrantsText({ entitlements: ['a'], tags: ['t'], storageMb: 1024, landingPath: '/x' })).toBe(
      'entitlements: a; tags: t; storage: 1,024 MB; landing: /x'
    );
    expect(grantPackageGrantsText({ entitlements: [], tags: [] })).toBe('no grants');
  });
});
