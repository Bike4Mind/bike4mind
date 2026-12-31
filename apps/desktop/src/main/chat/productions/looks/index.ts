import type { ProductionTemplateId } from '@shared/productionTemplates';
import { boldTypeLook } from './boldType';
import { cinematicLook } from './cinematic';
import { SAFE_GUIDE } from './common';
import { paperCollageLook } from './paperCollage';
import { boldTypeShots } from './shots/boldTypeShots';
import { cinematicShots } from './shots/cinematicShots';
import { paperCollageShots } from './shots/paperCollageShots';
import { spotlightShots } from './shots/spotlightShots';
import type { ShotDress, ShotLayout } from './shots/types';
import { spotlightLook } from './spotlight';
import type { DirectLook } from './types';

const LOOKS: Record<ProductionTemplateId, DirectLook> = {
  'app-launch': spotlightLook,
  'paper-collage': paperCollageLook,
  cinematic: cinematicLook,
  'bold-type': boldTypeLook,
};

const SHOTS: Record<ProductionTemplateId, ShotDress> = {
  'app-launch': spotlightShots,
  'paper-collage': paperCollageShots,
  cinematic: cinematicShots,
  'bold-type': boldTypeShots,
};

export const getDirectLook = (id: ProductionTemplateId): DirectLook => LOOKS[id];

export const getTemplateShots = (id: ProductionTemplateId): ShotDress => SHOTS[id];

function layoutLine({ id, role, about, visuals: [least, most], imagesOnly }: ShotLayout): string {
  const count = least === most ? `${least}` : `${least}-${most}`;
  return `- ${id} (${role}, ${count} ${imagesOnly ? 'pictures only' : most === 1 ? 'visual' : 'visuals'}): ${about}`;
}

/** What studio_style answers by default: only what choosing and filling the ready-made shots takes. */
export function layoutGuide(id: ProductionTemplateId): string {
  const { name, guide } = LOOKS[id];
  const sound = guide.split('\n').find(line => line.startsWith('Sound:'));
  return [
    `The ${name} template has these finished, animated shots. Fill them with studio_template_shots, all shots in one call:`,
    SHOTS[id].layouts.map(layoutLine).join('\n'),
    'Choose by what each shot shows, and do not use one layout twice while another suits. Colours, type, motion, sizes, ' +
      'cropping and every aspect ratio are handled for you. Prefer real screenshots and art; rebuild a screen as blocks, ' +
      'with its real labels, when it exists only as code.',
    ...(sound ? [sound] : []),
    'Only for a shot no layout suits, call studio_style with custom: true for the full writing guide, then studio_scene.',
  ].join('\n\n');
}

/** What studio_style answers for a shot written by hand: the look, its ready-made pieces and one finished scene. */
export const lookMaterial = ({ name, guide, kit, example }: DirectLook): string =>
  [
    `The ${name} template: how it works`,
    guide,
    SAFE_GUIDE,
    'Ready-made pieces, already loaded in every studio_scene of this production (do not paste them in):',
    kit,
    'Mark the element that shows the product with data-product="what it is", such as data-product="Checkout screen".',
    `A finished scene, to learn from and not to copy. ${example.about} Your shots show this product instead, with its own screens, words and layout.`,
    `sharedCss:\n${example.sharedCss}`,
    `html:\n${example.scene.html}`,
    `css:\n${example.scene.css}`,
    `script:\n${example.scene.script}`,
  ].join('\n\n');

export type { DirectLook } from './types';
