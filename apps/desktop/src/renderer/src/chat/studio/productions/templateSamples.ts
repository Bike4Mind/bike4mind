import type { ProductionTemplateId } from '@shared/productionTemplates';

// A glob rather than imports, so a sample that is not there leaves the card without one instead of breaking the build.
const files = import.meta.glob<string>('../../../assets/templates/*.{mp4,jpg}', {
  eager: true,
  query: '?url',
  import: 'default',
});
const asset = (name: string): string | undefined => files[`../../../assets/templates/${name}`];

export const templateSample = (id: ProductionTemplateId) => ({
  video: asset(`${id}.mp4`),
  poster: asset(`${id}.jpg`),
});
