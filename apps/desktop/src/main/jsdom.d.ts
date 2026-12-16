/** The part of jsdom the main-process tests use. The package ships no types, and this project has no DOM lib. */
declare module 'jsdom' {
  export type JsdomElement = {
    readonly id: string;
    readonly innerHTML: string;
    closest(selector: string): JsdomElement | null;
    querySelectorAll(selector: string): ArrayLike<JsdomElement>;
  };

  export type JsdomWindow = {
    readonly document: {
      getElementById(id: string): JsdomElement | null;
      querySelector(selector: string): JsdomElement | null;
      querySelectorAll(selector: string): ArrayLike<JsdomElement>;
    };
    readonly Element: { prototype: { getBoundingClientRect: (this: JsdomElement) => object } };
    readonly MessageEvent: new (type: string, init: { data: unknown; source: JsdomWindow }) => object;
    addEventListener(
      type: 'message',
      listener: (event: { data?: { type?: string; message?: string } | null }) => void
    ): void;
    dispatchEvent(event: object): boolean;
    close(): void;
  };

  export class JSDOM {
    constructor(
      html: string,
      options?: { runScripts?: 'dangerously'; pretendToBeVisual?: boolean; beforeParse?(window: JsdomWindow): void }
    );
    readonly window: JsdomWindow;
  }
}
