/** Product tag on an email image: a lowercase slug, the same shape the upload route and the model both enforce. */
export const EMAIL_ASSET_PRODUCT_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const EMAIL_ASSET_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif'] as const;
export type EmailAssetContentType = (typeof EMAIL_ASSET_CONTENT_TYPES)[number];

/** Who uploaded: a person in the admin console (`session`), or an agent. The values of CampaignSendActor in server-utils. */
export const EMAIL_ASSET_ACTORS = ['session', 'apiKey', 'mcp', 'chat', 'desktop', 'cli'] as const;
export type EmailAssetActor = (typeof EMAIL_ASSET_ACTORS)[number];

/** One image in the email image library, as the admin list route returns it. */
export type EmailAssetListItem = {
  id: string;
  key: string;
  url: string;
  contentType: EmailAssetContentType;
  bytes: number;
  width: number;
  height: number;
  products: string[];
  originalName: string | null;
  createdAt: string;
  /** Over the size the editor warns about for email images. */
  large: boolean;
  /** A full admin can retry deletion, but the image cannot be inserted. */
  purging: boolean;
};
