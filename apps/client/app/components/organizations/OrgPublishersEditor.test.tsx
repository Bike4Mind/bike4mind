import { useState, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IOrganizationDocument, IUserDocument, WithId } from '@bike4mind/common';
import OrgPublishersEditor from './OrgPublishersEditor';

const members = [
  { id: 'u1', name: 'Alice', email: 'alice@acme.test' },
  { id: 'u2', name: 'Bob', email: 'bob@acme.test' },
  { id: 'owner1', name: 'Olivia Owner', email: 'olivia@acme.test' },
] as unknown as IUserDocument[];

const baseOrg = {
  id: 'org1',
  name: 'Acme',
  userId: 'owner1',
  users: [
    { userId: 'u1', permissions: ['read'] },
    { userId: 'u2', permissions: ['read'] },
  ],
  officialPublishing: { enabled: true, verifiedAt: new Date('2026-12-01') },
  publisherUserIds: [],
} as unknown as WithId<IOrganizationDocument>;

const onChange = vi.hoisted(() => vi.fn());

// The editor is controlled; this harness plays the part of OrganizationGroups holding the selection.
const Harness = ({ org, viewerIsOwner }: { org: WithId<IOrganizationDocument>; viewerIsOwner: boolean }) => {
  const [selected, setSelected] = useState<string[]>(org.publisherUserIds ?? []);
  return (
    <OrgPublishersEditor
      organization={org}
      members={members}
      assignableMembers={members.filter(member => member.id !== 'owner1')}
      viewerIsOwner={viewerIsOwner}
      selected={selected}
      onSelectedChange={ids => {
        onChange(ids);
        setSelected(ids);
      }}
    />
  );
};

const appTheme = extendTheme({ ...getThemeConfig() });
const renderEditor = (org: WithId<IOrganizationDocument>, viewerIsOwner = true) => {
  const tree = (editorOrg: WithId<IOrganizationDocument>): ReactNode => (
    <CssVarsProvider theme={appTheme}>
      <Harness org={editorOrg} viewerIsOwner={viewerIsOwner} />
    </CssVarsProvider>
  );
  return render(tree(org));
};

const addPublisher = async (name: string) => {
  const input = within(screen.getByTestId('org-publishers-input')).getByRole('combobox');
  fireEvent.focus(input);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name }));
};

describe('OrgPublishersEditor', () => {
  beforeEach(() => {
    onChange.mockReset();
  });

  it('shows the title, subtitle and the empty text as helper', () => {
    renderEditor(baseOrg);
    const card = screen.getByTestId('org-publishers-card');
    expect(card).toHaveTextContent('Official publishers');
    expect(card).toHaveTextContent('These people can publish posts as Acme. Everyone else publishes as themselves.');
    expect(screen.getByTestId('org-publishers-helper')).toHaveTextContent('Only the team owner can publish as Acme.');
  });

  it('tells the owner they can always publish', () => {
    renderEditor({ ...baseOrg, publisherUserIds: ['u1'] } as WithId<IOrganizationDocument>, true);
    expect(screen.getByTestId('org-publishers-helper')).toHaveTextContent(
      'You can always publish as Acme because you own this team. Removing someone keeps the posts they already published.'
    );
  });

  it('tells a platform admin that the owner can always publish', () => {
    renderEditor({ ...baseOrg, publisherUserIds: ['u1'] } as WithId<IOrganizationDocument>, false);
    expect(screen.getByTestId('org-publishers-helper')).toHaveTextContent(
      'The team owner can always publish as Acme. Removing someone keeps the posts they already published.'
    );
  });

  it('does not offer the owner as an option', async () => {
    renderEditor(baseOrg);
    const input = within(screen.getByTestId('org-publishers-input')).getByRole('combobox');
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await screen.findByRole('option', { name: 'Alice' });
    expect(screen.queryByRole('option', { name: 'Olivia Owner' })).not.toBeInTheDocument();
  });

  it('reports the full selection when someone is added, keeping people already on it', async () => {
    renderEditor({ ...baseOrg, publisherUserIds: ['u1'] } as WithId<IOrganizationDocument>);
    await addPublisher('Bob');
    expect(onChange).toHaveBeenCalledWith(['u1', 'u2']);
  });

  it('keeps a sitting publisher visible as a chip even when not assignable', () => {
    renderEditor({ ...baseOrg, publisherUserIds: ['u1'] } as WithId<IOrganizationDocument>);
    expect(screen.getByTestId('org-publishers-card')).toHaveTextContent('Alice');
  });
});
