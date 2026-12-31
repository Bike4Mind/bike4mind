import type { ProductionTemplateId } from '@shared/productionTemplates';
import type { AuthoredScene, SceneLook } from '../localGeneration/authoredScene';

export interface LookFrame {
  width: number;
  height: number;
  /** The shot's length. */
  seconds: number;
}

/** A look as material for the director's own scenes: how it works, its ready-made pieces and one scene made with them. */
export interface DirectLook {
  id: ProductionTemplateId;
  name: string;
  /** One line carried on every turn; everything longer is behind the studio_style tool. */
  summary: string;
  guide: string;
  /** The classes and look.* calls that build() provides. */
  kit: string;
  /** Said in every image and clip prompt when the shots are generated instead of written. */
  imageStyle: string;
  /** Shows an invented product, so nothing in it can be mistaken for the user's. */
  example: { about: string; scene: AuthoredScene; sharedCss: string };
  /** `colors` are the product's own, #RRGGBB, main one first; may be empty. */
  build(colors: readonly string[], frame: LookFrame): SceneLook;
}
