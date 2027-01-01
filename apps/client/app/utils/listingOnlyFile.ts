import type { IFabFileDocument } from '@bike4mind/common';

/** A file the viewer can use only through the link a notebook list gave: `/api/files/<id>` refuses them. */
type ListingOnlyFile = IFabFileDocument & { listingOnly?: boolean };

export const isListingOnly = (file: object | undefined): boolean => !!(file && (file as ListingOnlyFile).listingOnly);

/** A notebook list sends such a file in a reduced shape, which has no `userId`. */
export const markListingOnly = (files: IFabFileDocument[]): ListingOnlyFile[] =>
  files.map(file => (file.userId ? file : { ...file, listingOnly: true }));
