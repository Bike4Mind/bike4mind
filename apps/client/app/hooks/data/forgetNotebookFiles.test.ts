import { describe, expect, it } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { IFabFileDocument } from '@bike4mind/common';
import { markListingOnly } from '@client/app/utils/listingOnlyFile';
import { fabFileKeys } from './fabFileKeys';
import { forgetNotebookFiles } from './forgetNotebookFiles';

describe('forgetNotebookFiles', () => {
  it('drops the notebook lists and its listing-only files, and keeps everything else', () => {
    const [attachment, mine] = markListingOnly([
      { id: 'attachment' },
      { id: 'mine', userId: 'me' },
    ] as IFabFileDocument[]);
    const ownList = fabFileKeys.ownList({ search: '', filters: {}, sort: 'asc', sortField: 'createdAt' });
    const dropped = [
      [fabFileKeys.ownBySession('left'), [attachment, mine]],
      [fabFileKeys.sessionListing('left', ['attachment']), { files: [attachment], omittedCount: 1 }],
      [fabFileKeys.quest('q1'), { files: [attachment], omittedCount: 0 }],
      [fabFileKeys.doc('attachment'), attachment],
    ] as const;
    const kept = [
      [fabFileKeys.ownBySession('other'), [mine]],
      [fabFileKeys.doc('mine'), mine],
      [ownList, { pages: [], pageParams: [] }],
      [['sessions', 'other'], { id: 'other' }],
    ] as const;
    const queryClient = new QueryClient();
    [...dropped, ...kept].forEach(([key, data]) => queryClient.setQueryData(key, data));

    forgetNotebookFiles(queryClient, 'left');

    dropped.forEach(([key]) => expect(queryClient.getQueryState(key), JSON.stringify(key)).toBeUndefined());
    kept.forEach(([key, data]) => expect(queryClient.getQueryData(key), JSON.stringify(key)).toEqual(data));
  });
});
