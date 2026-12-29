import React, { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { a11yAttr } from './a11y';
import { Drawer, Modal, ModalDialog } from '@mui/joy';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import {
  ABOVE_COACH_CARD,
  CoachMark,
  LATEST_ANSWER_SELECTOR,
  dockCard,
  dockPhoneCard,
  holdCard,
  phoneCardTop,
  placeCard,
  type Rect,
} from './CoachMark';
import { coachAbove, coachCover, coachTopBar } from './coachCover';

const viewport = { width: 1728, height: 936 };
const card = { width: 340, height: 170 };
const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });
const cardAt = ({ left, top }: { left: number; top: number }) => rect(left, top, left + card.width, top + card.height);
const overlaps = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const onScreen = (r: Rect) =>
  r.left >= 16 && r.top >= 16 && r.right <= viewport.width - 16 && r.bottom <= viewport.height - 16;

describe('placeCard', () => {
  it('sits above a control at the bottom of the screen, inside the viewport', () => {
    const send = rect(1664, 872, 1718, 922);
    const placed = placeCard({ target: send, obstacles: [], card, viewport });
    expect(placed.side).toBe('above');
    expect(placed.top).toBe(872 - 12 - card.height);
    expect(onScreen(cardAt(placed))).toBe(true);
    expect(overlaps(cardAt(placed), send)).toBe(false);
  });

  it('rises past a toast that lands beside the control', () => {
    const send = rect(1664, 872, 1718, 922);
    const toast = rect(1348, 840, 1704, 912);
    const placed = placeCard({ target: send, obstacles: [toast], card, viewport });
    expect(placed.side).toBe('above');
    expect(placed.top).toBe(840 - 12 - card.height);
    expect(overlaps(cardAt(placed), toast)).toBe(false);
  });

  it('keeps clear of the whole target, so a canvas node keeps its title readable', () => {
    const node = rect(1129, 384, 1493, 614);
    const placed = placeCard({ target: node, obstacles: [], card, viewport });
    expect(overlaps(cardAt(placed), node)).toBe(false);
    expect(onScreen(cardAt(placed))).toBe(true);
  });

  it('takes the preferred side when it fits, top-aligned with the target', () => {
    const sidebarLink = rect(4, 124, 341, 180);
    const placed = placeCard({ target: sidebarLink, obstacles: [], card, viewport, prefer: 'right' });
    expect(placed).toEqual({ side: 'right', left: 341 + 12, top: 124 });
  });

  it('places left of the target when asked, leaving the panel beside it readable', () => {
    const submit = rect(934, 482, 1166, 532);
    const placed = placeCard({ target: submit, obstacles: [], card, viewport, prefer: 'left' });
    expect(placed).toEqual({ side: 'left', left: 934 - 12 - card.width, top: 482 });
  });

  it('falls back from a preferred side with no room', () => {
    const nearRight = rect(1500, 400, 1712, 440);
    const placed = placeCard({ target: nearRight, obstacles: [], card, viewport, prefer: 'right' });
    expect(placed.side).not.toBe('right');
    expect(overlaps(cardAt(placed), nearRight)).toBe(false);
  });

  it('slides a side placement down to stay on screen', () => {
    const low = rect(100, 880, 200, 920);
    const placed = placeCard({ target: low, obstacles: [], card, viewport, prefer: 'right' });
    expect(placed.side).toBe('right');
    expect(placed.top).toBe(viewport.height - 16 - card.height);
  });

  it('stays on screen, covering as little of the target as it can, when no side is clear', () => {
    const tall = rect(10, 10, 1718, 836);
    const placed = placeCard({ target: tall, obstacles: [], card, viewport });
    expect(placed).toEqual({ side: 'below', left: 16, top: viewport.height - 16 - card.height });
    expect(onScreen(cardAt(placed))).toBe(true);
  });

  describe('beside a tall answer', () => {
    // Measured on a 1440x740 window: the composer and the answer above it, which runs past the screen's top.
    const laptop = { width: 1440, height: 740 };
    const tallCard = { width: 340, height: 221 };
    const composer = rect(418, 617, 1368, 724);
    const answer = rect(436, -141, 1346, 509);
    const at = ({ left, top }: { left: number; top: number }) =>
      rect(left, top, left + tallCard.width, top + tallCard.height);

    it('sits beside the composer rather than over the answer above it', () => {
      const placed = placeCard({
        target: composer,
        obstacles: [answer],
        card: tallCard,
        viewport: laptop,
        prefer: 'above',
      });
      expect(placed).toEqual({ side: 'left', left: 418 - 12 - 340, top: 740 - 16 - 221 });
      expect(overlaps(at(placed), answer)).toBe(false);
      expect(overlaps(at(placed), composer)).toBe(false);
    });

    it('slides sideways off an answer it cannot rise past, when neither side of the target has room', () => {
      const wide = rect(200, 600, 1240, 700);
      const narrowAnswer = rect(300, -200, 1000, 560);
      const placed = placeCard({ target: wide, obstacles: [narrowAnswer], card: tallCard, viewport: laptop });
      expect(placed).toEqual({ side: 'above', left: 1000 + 12, top: 600 - 12 - 221 });
      expect(overlaps(at(placed), narrowAnswer)).toBe(false);
      expect(overlaps(at(placed), wide)).toBe(false);
    });

    it('keeps off a ring inside the answer, covering as little of the answer as it can', () => {
      const expand = rect(1200, 300, 1240, 340);
      const placed = placeCard({ target: expand, obstacles: [answer], card: tallCard, viewport: laptop });
      expect(overlaps(at(placed), expand)).toBe(false);
      const { left, top } = placed;
      expect(left >= 16 && top >= 16 && left + 340 <= 1424 && top + 221 <= 724).toBe(true);
    });
  });
});

describe('holdCard', () => {
  const held = rect(24, 700, 364, 870);

  it('keeps the previous spot when it is clear of the target and obstacles', () => {
    const target = rect(900, 100, 1000, 140);
    expect(holdCard({ held, target, obstacles: [rect(900, 600, 1200, 700)], card, viewport })).toEqual({
      left: 24,
      top: 700,
    });
  });

  it('keeps it with no target, as a step docked in a corner', () => {
    expect(holdCard({ held, target: null, obstacles: [], card, viewport })).toEqual({ left: 24, top: 700 });
  });

  it('keeps the bottom edge when a taller card would cover an obstacle below its top', () => {
    const tall = { width: 340, height: 200 };
    expect(holdCard({ held, target: null, obstacles: [rect(0, 880, 500, 936)], card: tall, viewport })).toEqual({
      left: 24,
      top: 670,
    });
  });

  it('gives way when the spot would cover the target', () => {
    expect(holdCard({ held, target: rect(100, 760, 200, 800), obstacles: [], card, viewport })).toBeNull();
  });

  it('gives way when the spot would cover something the step avoids', () => {
    expect(holdCard({ held, target: null, obstacles: [rect(0, 800, 500, 936)], card, viewport })).toBeNull();
  });

  it('gives way when the spot is off screen for the card as it is now', () => {
    expect(holdCard({ held: rect(24, 800, 364, 936), target: null, obstacles: [], card, viewport })).toBeNull();
  });

  it('has nothing to keep before any card has been shown', () => {
    expect(holdCard({ held: null, target: null, obstacles: [], card, viewport })).toBeNull();
  });
});

describe('dockCard', () => {
  const composer = rect(354, 652, 1555, 755);
  const statusLine = rect(354, 615, 1555, 645);
  const small = { width: 1568, height: 765 };

  it('stays in its corner when nothing there is in the way', () => {
    expect(dockCard({ side: 'right', card, viewport: small, obstacles: [] })).toBe(24);
    expect(
      dockCard({ side: 'left', card, viewport: { width: 2000, height: 765 }, obstacles: [rect(400, 600, 1200, 760)] })
    ).toBe(24);
  });

  it('rises above the composer and the status line over it, in either corner', () => {
    for (const side of ['left', 'right'] as const) {
      const bottom = dockCard({ side, card, viewport: small, obstacles: [composer, statusLine] });
      expect(bottom).toBe(small.height - statusLine.top + 12);
      const left = side === 'left' ? 24 : small.width - 24 - card.width;
      const top = small.height - bottom - card.height;
      const docked = rect(left, top, left + card.width, top + card.height);
      expect(overlaps(docked, composer) || overlaps(docked, statusLine)).toBe(false);
    }
  });

  it('stays on screen when the card is too tall to fit above what it avoids', () => {
    const tall = { width: 340, height: 700 };
    expect(dockCard({ side: 'right', card: tall, viewport: small, obstacles: [composer] })).toBe(
      small.height - 700 - 16
    );
  });
});

describe('dockPhoneCard', () => {
  const phone = { width: 390, height: 844 };
  const tall = { width: 358, height: 220 };

  it('docks to the bottom when the target sits high on the screen', () => {
    expect(dockPhoneCard({ target: rect(16, 80, 374, 300), obstacles: [], card: tall, viewport: phone })).toBe(
      'bottom'
    );
  });

  it('docks to the top when the target is the answer at the end of the chat', () => {
    expect(dockPhoneCard({ target: rect(16, 480, 374, 760), obstacles: [], card: tall, viewport: phone })).toBe('top');
  });

  it('takes the clear edge that also keeps off an obstacle', () => {
    const target = rect(16, 300, 374, 400);
    const composer = rect(0, 740, 390, 844);
    expect(dockPhoneCard({ target, obstacles: [composer], card: tall, viewport: phone })).toBe('top');
  });

  it('holds its edge while the target stays clear of it, and moves once the target scrolls under it', () => {
    const input = { obstacles: [], card: tall, viewport: phone, current: 'top' as const };
    expect(dockPhoneCard({ ...input, target: rect(16, 300, 374, 400) })).toBe('top');
    expect(dockPhoneCard({ ...input, target: rect(16, 100, 374, 200) })).toBe('bottom');
  });

  it('counts a top-docked card from below the top bar, so it leaves the menu button clear', () => {
    const input = {
      obstacles: [],
      card: tall,
      viewport: phone,
      current: 'top' as const,
      target: rect(16, 250, 374, 300),
    };
    expect(dockPhoneCard(input)).toBe('top');
    expect(dockPhoneCard({ ...input, topInset: 56 })).toBe('bottom');
  });

  it('stays put on an answer taller than the screen, so scrolling it does not flip the card', () => {
    const input = { obstacles: [], card: tall, viewport: phone };
    expect(dockPhoneCard({ ...input, target: rect(16, 0, 374, 844), current: 'top' })).toBe('top');
    expect(dockPhoneCard({ ...input, target: rect(16, 0, 374, 844), current: 'bottom' })).toBe('bottom');
    expect(dockPhoneCard({ ...input, target: rect(16, -400, 374, 700) })).toBe('bottom');
  });

  describe('over a short conversation', () => {
    // Measured on a 480x900 phone: the ringed files button over the composer, and an answer that fits on screen.
    const wide = { width: 480, height: 900 };
    const phoneCard = { width: 448, height: 200 };
    const files = rect(0, 749, 56, 801);
    const answer = rect(16, 238, 464, 458);
    const input = { target: files, card: phoneCard, viewport: wide, topInset: 56 };

    it('docks just above the target when each clear edge would cover the answer', () => {
      expect(dockPhoneCard({ ...input, obstacles: [answer] })).toBe('beside');
      expect(phoneCardTop('beside', input)).toBe(749 - 12 - 200);
    });

    it('docks just below a target in the top half', () => {
      expect(phoneCardTop('beside', { ...input, target: rect(16, 100, 200, 140) })).toBe(140 + 12);
    });

    it('keeps to the top edge when beside the target would cover the answer too', () => {
      expect(dockPhoneCard({ ...input, obstacles: [rect(16, 238, 464, 640)] })).toBe('top');
    });

    it('holds beside the target while it fits there, and leaves once the card grows too tall to', () => {
      expect(dockPhoneCard({ ...input, obstacles: [], current: 'beside' })).toBe('beside');
      const grown = { ...input, card: { width: 448, height: 700 }, obstacles: [], current: 'beside' as const };
      expect(dockPhoneCard(grown)).toBe('top');
    });
  });

  describe('when an open nav drawer brings its account button up under the card', () => {
    // A 390x844 phone with the drawer open: the ringed notebook row, and the account button at the drawer's foot.
    const notebook = rect(10, 324, 335, 376);
    const account = rect(16, 772, 329, 828);
    const input = { target: notebook, card: tall, viewport: phone, current: 'bottom' as const, topInset: 56 };

    it('leaves the bottom for the top when the top is clear of the target and every obstacle', () => {
      expect(dockPhoneCard({ ...input, obstacles: [account] })).toBe('top');
    });

    it('docks beside the target when only that spot is clear of both', () => {
      expect(dockPhoneCard({ ...input, obstacles: [account, rect(16, 60, 374, 300)] })).toBe('beside');
    });

    it('stays at the bottom when no other spot is clear of the obstacles either', () => {
      expect(dockPhoneCard({ ...input, obstacles: [account, rect(16, 60, 374, 640)] })).toBe('bottom');
    });

    it('holds a top it already sits on once the drawer closes over a page whose answer it covers', () => {
      expect(dockPhoneCard({ ...input, current: 'top', obstacles: [rect(16, -900, 374, 690)] })).toBe('top');
    });
  });
});

describe('CoachMark', () => {
  const boxes = new Map<string, Rect>();
  const realWidth = window.innerWidth;
  const realHeight = window.innerHeight;

  afterEach(() => {
    boxes.clear();
    // Deleted, not reassigned: the real one lives on Element.prototype, and a copy left here would hide later files' stubs of it.
    Reflect.deleteProperty(HTMLElement.prototype, 'getBoundingClientRect');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: realWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: realHeight });
  });

  const stubRects = () => {
    HTMLElement.prototype.getBoundingClientRect = vi.fn(function (this: HTMLElement) {
      const key = this.getAttribute('data-testid') ?? (this.hasAttribute('data-sonner-toast') ? 'toast' : '');
      const r = boxes.get(key) ?? rect(0, 0, 0, 0);
      return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r };
    });
  };

  it('places itself above an anchor at the bottom, clear of its ring and of a toast', async () => {
    boxes.set('send', rect(980, 712, 1010, 742));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    boxes.set('toast', rect(650, 690, 1010, 750));
    stubRects();
    render(
      <>
        <button data-testid="send">Send</button>
        <ol>
          <li data-sonner-toast="">Adding file</li>
        </ol>
        <CoachMark stepKey="s" body="Press Send." anchor="send" onLeave={() => undefined} />
      </>
    );
    const cardEl = screen.getByTestId('tutorial-coach-card');
    await waitFor(() => expect(cardEl).toHaveStyle({ top: `${690 - 12 - 150}px` }));
    expect(cardEl).toHaveStyle({ left: `${window.innerWidth - 340 - 16}px` });
  });

  it('docks above an element it avoids when it has no anchor', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1568 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 765 });
    boxes.set('composer', rect(354, 652, 1555, 755));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <>
        <div data-testid="composer" />
        <CoachMark
          stepKey="s"
          body="Read the answer."
          placement="left"
          avoid='[data-testid="composer"]'
          onLeave={() => undefined}
        />
      </>
    );
    const cardEl = screen.getByTestId('tutorial-coach-card');
    await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px', bottom: `${765 - 652 + 12}px` }));
  });

  describe('keepPosition', () => {
    const setup = () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1568 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 765 });
      boxes.set('anchor', rect(1200, 80, 1300, 120));
      // Where the first step's card sits once shown: the bottom-left corner.
      boxes.set('tutorial-coach-card', rect(24, 590, 364, 740));
      stubRects();
    };
    const first = () => (
      <>
        <button data-testid="anchor">Open</button>
        <CoachMark stepKey="first" body="One." placement="left" onLeave={() => undefined} />
      </>
    );
    const second = (keepPosition: boolean) => (
      <>
        <button data-testid="anchor">Open</button>
        <CoachMark
          stepKey="second"
          body="Two."
          anchor="anchor"
          placement="below"
          keepPosition={keepPosition}
          onLeave={() => undefined}
        />
      </>
    );

    it('stays where the previous step left the card, not beside the new anchor', async () => {
      setup();
      const { rerender } = render(first());
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px' }));
      rerender(second(true));
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px', top: '590px' }));
    });

    it('holds the spot carried in from the previous step, not its own latest one', async () => {
      setup();
      const { rerender } = render(first());
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px' }));
      rerender(second(true));
      await waitFor(() => expect(cardEl).toHaveStyle({ top: '590px' }));
      // The card now measures elsewhere, as it does after following an anchor: the next render of this step
      // holds the spot carried in from the previous step, not wherever the card last sat.
      boxes.set('tutorial-coach-card', rect(700, 300, 1040, 450));
      rerender(second(true));
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px', top: '590px' }));
    });

    it('moves beside the new anchor without it', async () => {
      setup();
      const { rerender } = render(first());
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px' }));
      rerender(second(false));
      await waitFor(() => expect(cardEl).toHaveStyle({ top: `${120 + 6 + 12}px` }));
    });

    it('gives way when the previous spot would cover the new anchor', async () => {
      setup();
      boxes.set('anchor', rect(100, 600, 200, 640));
      const { rerender } = render(first());
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px' }));
      rerender(second(true));
      await waitFor(() => expect(cardEl).not.toHaveStyle({ top: '590px', left: '24px' }));
    });

    it('docks to the phone edge instead of holding a spot from before the window narrowed', async () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1568 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      boxes.set('anchor', rect(16, 600, 374, 640));
      // Saved on the wide screen; it still fits and clears the anchor once narrowed, so only the phone check stops the hold.
      boxes.set('tutorial-coach-card', rect(24, 300, 364, 450));
      stubRects();
      const { rerender } = render(first());
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px' }));
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      rerender(second(true));
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '16px' }));
      expect(cardEl).not.toHaveStyle({ top: '300px' });
    });
  });

  it('keeps clear of an avoided element beside its anchor, as a status line over the composer', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1568 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 765 });
    boxes.set('send', rect(1500, 712, 1540, 742));
    boxes.set('status', rect(354, 615, 1555, 645));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <>
        <div data-testid="status" />
        <button data-testid="send">Send</button>
        <CoachMark
          stepKey="s"
          body="Press Send."
          anchor="send"
          avoid='[data-testid="status"]'
          onLeave={() => undefined}
        />
      </>
    );
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ top: `${615 - 12 - 150}px` }));
  });

  describe('over a note stacked above the composer', () => {
    // A 1200 x 800 desktop with the side menu open: the composer spans x 300-1180 with Send in its bottom row,
    // the 32px status line sits over it, and the low-balance offer (title, three lines of copy, its button row and
    // 8px padding: about 142px tall) sits 8px above that line.
    const composer = rect(300, 680, 1180, 792);
    const note = rect(300, 490, 1180, 632);
    const coachCard = { width: 340, height: 190 };

    const renderStepOne = (withNote = true) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
      boxes.set('session-bottom-container', composer);
      boxes.set('send-message-btn', rect(1140, 744, 1172, 776));
      if (withNote) boxes.set('session-composer-notes', note);
      boxes.set('tutorial-coach-card', rect(0, 0, coachCard.width, coachCard.height));
      stubRects();
      const tree = (showNote: boolean) => (
        <>
          <div data-testid="session-composer-notes">
            {showNote && (
              <div data-testid="affordable-model-offer">
                <button>Get Pro</button>
                <button>Top up</button>
              </div>
            )}
          </div>
          <div data-testid="session-bottom-container">
            <button data-testid="send-message-btn">Send</button>
          </div>
          <CoachMark
            stepKey="first-steps-send"
            body="Press Send."
            anchor="send-message-btn"
            anchorScope='[data-testid="session-bottom-container"]'
            placement="above"
            onLeave={() => undefined}
          />
        </>
      );
      const view = render(tree(withNote));
      return { cardEl: screen.getByTestId('tutorial-coach-card'), view, tree };
    };
    const placed = (el: HTMLElement) => {
      const left = parseFloat(el.style.left);
      const top = parseFloat(el.style.top);
      return rect(left, top, left + coachCard.width, top + coachCard.height);
    };

    it('rises above the notes rather than covering their buttons', async () => {
      const { cardEl } = renderStepOne();
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '300px', top: `${note.top - 12 - coachCard.height}px` }));
      expect(overlaps(placed(cardEl), note)).toBe(false);
      expect(overlaps(placed(cardEl), composer)).toBe(false);
    });

    it('sits just above the composer when no note is showing', async () => {
      const { cardEl } = renderStepOne(false);
      await waitFor(() =>
        expect(cardEl).toHaveStyle({ left: '300px', top: `${composer.top - 12 - coachCard.height}px` })
      );
    });

    it('drops back above the composer once the note is dismissed', async () => {
      const { cardEl, view, tree } = renderStepOne();
      await waitFor(() => expect(cardEl).toHaveStyle({ top: `${note.top - 12 - coachCard.height}px` }));
      boxes.delete('session-composer-notes');
      view.rerender(tree(false));
      await waitFor(() => expect(cardEl).toHaveStyle({ top: `${composer.top - 12 - coachCard.height}px` }));
    });
  });

  it("docks the step pill clear of the composer's voice button, which no step has to name", async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1568 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 765 });
    boxes.set('voice-record-btn', rect(1490, 712, 1522, 744));
    boxes.set('tutorial-coach-pill', rect(0, 0, 110, 32));
    stubRects();
    render(
      <>
        <button data-testid="voice-record-btn">Voice</button>
        <CoachMark stepKey="s" body="b" progress={{ index: 2, count: 14 }} onLeave={() => undefined} />
      </>
    );
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    await waitFor(() =>
      expect(screen.getByTestId('tutorial-coach-pill')).toHaveStyle({ right: '24px', bottom: `${765 - 712 + 12}px` })
    );
  });

  it('scrolls an anchor half under the bottom of its scrolling box into view', async () => {
    boxes.set('chat', rect(0, 100, 600, 700));
    boxes.set('chip', rect(20, 680, 300, 720));
    stubRects();
    const scroll = vi.fn();
    render(
      <>
        <div data-testid="chat" style={{ overflowY: 'auto' }}>
          <button
            data-testid="chip"
            ref={el => {
              if (el) el.scrollIntoView = scroll;
            }}
          >
            Open the canvas
          </button>
        </div>
        <CoachMark stepKey="s" body="Open the canvas." anchor="chip" onLeave={() => undefined} />
      </>
    );
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' }));
  });

  it('leaves an anchor alone when its scrolling box shows all of it', async () => {
    boxes.set('chat', rect(0, 100, 600, 700));
    boxes.set('chip', rect(20, 600, 300, 640));
    stubRects();
    const scroll = vi.fn();
    render(
      <>
        <div data-testid="chat" style={{ overflowY: 'auto' }}>
          <button
            data-testid="chip"
            ref={el => {
              if (el) el.scrollIntoView = scroll;
            }}
          >
            Open the canvas
          </button>
        </div>
        <CoachMark stepKey="s" body="Open the canvas." anchor="chip" onLeave={() => undefined} />
      </>
    );
    await screen.findByTestId('tutorial-anchor-ring');
    expect(scroll).not.toHaveBeenCalled();
  });

  const renderChip = (scroll: () => void) =>
    render(
      <>
        <div data-testid="chat" style={{ overflowY: 'auto' }}>
          <button
            data-testid="chip"
            ref={el => {
              if (el) el.scrollIntoView = scroll;
            }}
          >
            Open the canvas
          </button>
        </div>
        <CoachMark stepKey="s" body="Open the canvas." anchor="chip" onLeave={() => undefined} />
      </>
    );
  const replyLandsAbove = () => {
    boxes.set('chip', rect(20, 680, 300, 720));
    act(() => {
      screen.getByTestId('chat').prepend(document.createElement('p'));
    });
  };

  it('scrolls the anchor back into view when the page pushes it out just after it appears', async () => {
    boxes.set('chat', rect(0, 100, 600, 700));
    boxes.set('chip', rect(20, 600, 300, 640));
    stubRects();
    const scroll = vi.fn();
    renderChip(scroll);
    await screen.findByTestId('tutorial-anchor-ring');
    expect(scroll).not.toHaveBeenCalled();
    replyLandsAbove();
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' }));
  });

  it('leaves the anchor where the page put it once the user has scrolled', async () => {
    boxes.set('chat', rect(0, 100, 600, 700));
    boxes.set('chip', rect(20, 600, 300, 640));
    stubRects();
    const scroll = vi.fn();
    renderChip(scroll);
    await screen.findByTestId('tutorial-anchor-ring');
    fireEvent.wheel(window);
    replyLandsAbove();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(scroll).not.toHaveBeenCalled();
  });

  it('still reveals a push-out that lands just before the settle window closes', async () => {
    const realNow = Date.now;
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    try {
      boxes.set('chat', rect(0, 100, 600, 700));
      boxes.set('chip', rect(20, 600, 300, 640));
      stubRects();
      const scroll = vi.fn();
      renderChip(scroll);
      await screen.findByTestId('tutorial-anchor-ring');
      replyLandsAbove();
      await new Promise(resolve => setTimeout(resolve, 40));
      offset = 2500;
      act(() => {
        screen.getByTestId('chat').append(document.createElement('p'));
      });
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' }));
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('re-places itself when the window resizes, though the anchor has not moved', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
    boxes.set('send', rect(600, 712, 630, 742));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <>
        <button data-testid="send">Send</button>
        <CoachMark stepKey="s" body="Press Send." anchor="send" onLeave={() => undefined} />
      </>
    );
    const cardEl = screen.getByTestId('tutorial-coach-card');
    await waitFor(() => expect(cardEl).toHaveStyle({ left: `${600 - 6}px` }));
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    await waitFor(() => expect(cardEl).toHaveStyle({ left: `${800 - 340 - 16}px` }));
  });

  describe('over an open dialog', () => {
    // The project tour's Add Notebooks dialog at 1500 x 900: a footer of actions, a search box and a list of rows,
    // each with its checkbox at the left.
    const rows = [260, 320, 380, 440, 500, 560, 620, 680, 740];
    const addNotebooks = (width: number) => {
      const left = width < 600 ? 10 : 275;
      const right = width - left;
      boxes.set('dlg', rect(left, 45, right, 855));
      boxes.set('dlg-close', rect(right - 35, 55, right - 10, 80));
      boxes.set('dlg-search', rect(left + 30, 180, right - 30, 216));
      rows.forEach((top, i) => boxes.set(`dlg-row-${i}`, rect(left + 45, top, left + 65, top + 20)));
      boxes.set('dlg-actions', rect(left, 795, right, 855));
      boxes.set('dlg-select-all', rect(right - 330, 809, right - 190, 841));
      boxes.set('dlg-add', rect(right - 170, 809, right - 30, 841));
      return (
        <div role="dialog" aria-modal="true" data-testid="dlg">
          <button data-testid="dlg-close">Close</button>
          <input data-testid="dlg-search" />
          {rows.map((_, i) => (
            <input key={i} type="checkbox" data-testid={`dlg-row-${i}`} />
          ))}
          <div className="MuiDialogActions-root" data-testid="dlg-actions">
            <button data-testid="dlg-select-all">Select all</button>
            <button data-testid="dlg-add" disabled>
              Add 0 items
            </button>
          </div>
        </div>
      );
    };
    const sizeWindow = (width: number, height: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    };

    it('docks above the footer while the dialog covers its anchor, not over the Add button', async () => {
      sizeWindow(1500, 900);
      boxes.set('project-tab-notebooks', rect(400, 200, 500, 230));
      boxes.set('tutorial-coach-card', rect(0, 0, 340, 170));
      stubRects();
      render(
        <>
          <div {...{ [a11yAttr('ariaHidden')]: 'true' }}>
            <button data-testid="project-tab-notebooks">Notebooks</button>
          </div>
          {addNotebooks(1500)}
          <CoachMark
            stepKey="s"
            body="Open Notebooks and press Add Notebooks."
            anchor="project-tab-notebooks"
            placement="below"
            onLeave={() => undefined}
          />
        </>
      );
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ right: '24px', bottom: `${900 - 795 + 12}px` }));
    });

    it("moves to the other side rather than over a row's checkbox in its own corner", async () => {
      sizeWindow(1500, 900);
      boxes.set('tutorial-coach-card', rect(0, 0, 340, 170));
      stubRects();
      render(
        <>
          {addNotebooks(1500)}
          <CoachMark stepKey="s" body="Tick the top notebook." placement="left" onLeave={() => undefined} />
        </>
      );
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ right: '24px', bottom: `${900 - 795 + 12}px` }));
      expect(cardEl.style.left).toBe('');
    });

    it('keeps off the footer on a phone, where every spot covers some row', async () => {
      sizeWindow(390, 900);
      boxes.set('tutorial-coach-card', rect(0, 0, 340, 170));
      stubRects();
      render(
        <>
          {addNotebooks(390)}
          <CoachMark stepKey="s" body="Tick the top notebook." placement="left" onLeave={() => undefined} />
        </>
      );
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ bottom: `${900 - 795 + 12}px` }));
    });

    it('ignores a dialog kept mounted while closed, docking in its corner', async () => {
      sizeWindow(1500, 900);
      boxes.set('tutorial-coach-card', rect(0, 0, 340, 170));
      stubRects();
      // Joy portals a modal's root straight into the body and marks it hidden while closed.
      const closedRoot = document.body.appendChild(document.createElement('div'));
      closedRoot.className = 'MuiModal-root MuiModal-hidden';
      render(addNotebooks(1500), { container: closedRoot });
      render(<CoachMark stepKey="s" body="Tick the top notebook." placement="left" onLeave={() => undefined} />);
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(cardEl).toHaveStyle({ left: '24px', bottom: '24px' });
      closedRoot.remove();
    });

    it('docks in its corner once the dialog closes', async () => {
      sizeWindow(1500, 900);
      boxes.set('tutorial-coach-card', rect(0, 0, 340, 170));
      stubRects();
      const dialog = addNotebooks(1500);
      const page = (open: boolean) => (
        <>
          {open && dialog}
          <CoachMark stepKey="s" body="Tick the top notebook." placement="left" onLeave={() => undefined} />
        </>
      );
      const { rerender } = render(page(true));
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle({ right: '24px' }));
      rerender(page(false));
      await waitFor(() => expect(cardEl).toHaveStyle({ left: '24px', bottom: '24px' }));
    });
  });

  it('drops the ring while a modal covers the anchor, and brings it back once the modal closes', async () => {
    boxes.set('verb', rect(650, 457, 772, 485));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <>
        <div data-testid="app-root">
          <button data-testid="verb">Inputs &amp; solve</button>
        </div>
        <CoachMark stepKey="s" body="Open the problem." anchor="verb" onLeave={() => undefined} />
      </>
    );
    await waitFor(() => expect(screen.getByTestId('tutorial-anchor-ring')).toBeInTheDocument());
    const root = screen.getByTestId('app-root');
    act(() => root.setAttribute(a11yAttr('ariaHidden'), 'true'));
    await waitFor(() => expect(screen.queryByTestId('tutorial-anchor-ring')).toBeNull());
    act(() => root.removeAttribute(a11yAttr('ariaHidden')));
    await waitFor(() => expect(screen.getByTestId('tutorial-anchor-ring')).toBeInTheDocument());
  });

  it('docks full width to the top on a phone, clear of an answer at the end of the chat', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    boxes.set('answer', rect(16, 480, 374, 760));
    boxes.set('tutorial-coach-card', rect(0, 0, 358, 200));
    stubRects();
    render(
      <>
        <div data-testid="answer">The plan</div>
        <CoachMark stepKey="s" body="Read the answer." anchor="answer" onLeave={() => undefined} />
      </>
    );
    const cardEl = screen.getByTestId('tutorial-coach-card');
    await waitFor(() => expect(cardEl).toHaveStyle({ top: '16px', left: '16px' }));
    expect(cardEl).toHaveStyle({ width: 'calc(100vw - 32px)' });
  });

  const appTheme = extendTheme({ ...getThemeConfig() });
  const LatestAnswer = ({ scroller }: { scroller?: React.Ref<HTMLDivElement> }) => (
    <div ref={scroller} data-testid="chat-scroller" style={{ overflowY: 'auto' }}>
      <div data-testid="virtuoso-item-list">
        <div>
          <div data-testid="ai-response-root-container">The answer</div>
        </div>
      </div>
    </div>
  );

  it('finds the newest answer with the selector it keeps clear of', () => {
    render(<LatestAnswer />);
    expect(document.querySelector(LATEST_ANSWER_SELECTOR)).toBe(screen.getByTestId('ai-response-root-container'));
  });

  it('keeps off the newest answer on a desktop, sitting beside its anchor instead', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 740 });
    boxes.set('send', rect(1300, 660, 1340, 700));
    boxes.set('ai-response-root-container', rect(436, -141, 1346, 509));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <CssVarsProvider theme={appTheme}>
        <LatestAnswer />
        <button data-testid="send">Send</button>
        <CoachMark stepKey="s" body="Press Send." anchor="send" onLeave={() => undefined} />
      </CssVarsProvider>
    );
    await waitFor(() =>
      expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ left: `${1294 - 12 - 340}px`, top: '574px' })
    );
  });

  it('scrolls the start of an answer out from under a top-docked phone card, once per step', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    boxes.set('send', rect(330, 780, 374, 820));
    boxes.set('ai-response-root-container', rect(16, 100, 374, 700));
    boxes.set('tutorial-coach-card', rect(16, 16, 374, 216));
    stubRects();
    const scrollBy = vi.fn();
    const scroller = (el: HTMLDivElement | null) => {
      if (!el) return;
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 2000 });
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 700 });
      el.scrollBy = scrollBy;
    };
    const step = (stepKey: string) => (
      <CssVarsProvider theme={appTheme}>
        <LatestAnswer scroller={scroller} />
        <button data-testid="send">Send</button>
        <CoachMark stepKey={stepKey} body="Press Send." anchor="send" onLeave={() => undefined} />
      </CssVarsProvider>
    );
    const { rerender } = render(step('s'));
    await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ top: 100 - 216 - 12 }));
    expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ top: '16px' });
    rerender(step('s'));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(scrollBy).toHaveBeenCalledTimes(1);
  });

  it('docks below the top bar on a phone, leaving its menu button pressable', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    boxes.set('bar', rect(0, 0, 390, 56));
    boxes.set('answer', rect(16, 480, 374, 760));
    boxes.set('tutorial-coach-card', rect(0, 0, 358, 200));
    stubRects();
    render(
      <>
        <header data-testid="bar" {...coachTopBar} />
        <div data-testid="answer">The plan</div>
        <CoachMark stepKey="s" body="Read the answer." anchor="answer" onLeave={() => undefined} />
      </>
    );
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ top: '72px', left: '16px' }));
  });

  it('opens a card capped at half a phone screen at its top, not scrolled to its button', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(
      <CoachMark stepKey="s" body="b" onLeave={() => undefined}>
        <button data-tutorial-primary="">Next</button>
      </CoachMark>
    );
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toHaveFocus());
    expect(focus.mock.contexts).toContain(next);
    for (const [i, el] of focus.mock.contexts.entries())
      if (el === next) expect(focus.mock.calls[i][0]).toEqual({ preventScroll: true });
    focus.mockRestore();
  });

  it('reopens a hidden card from its pill at its top, not scrolled to its button', async () => {
    render(
      <CoachMark stepKey="s" body="b" progress={{ index: 1, count: 3 }} onLeave={() => undefined}>
        <button data-tutorial-primary="">Next</button>
      </CoachMark>
    );
    const next = screen.getByRole('button', { name: 'Next' });
    await waitFor(() => expect(next).toHaveFocus());
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    fireEvent.click(screen.getByTestId('tutorial-coach-pill'));
    await waitFor(() => expect(focus.mock.contexts).toContain(next));
    for (const [i, el] of focus.mock.contexts.entries())
      if (el === next) expect(focus.mock.calls[i][0]).toEqual({ preventScroll: true });
    focus.mockRestore();
  });

  it('hides under an open nav drawer, and stays up when its anchor is in the drawer', async () => {
    boxes.set('verb', rect(650, 457, 772, 485));
    boxes.set('nav-item', rect(20, 200, 300, 236));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    const Page = ({ open, anchor }: { open: boolean; anchor: string }) => (
      <>
        <nav data-testid="drawer" {...coachCover(open)}>
          <a data-testid="nav-item" href="#s">
            Session
          </a>
        </nav>
        <button data-testid="verb">Inputs &amp; solve</button>
        <CoachMark stepKey={anchor} body="b" anchor={anchor} onLeave={() => undefined} />
      </>
    );
    const { rerender } = render(<Page open={false} anchor="verb" />);
    await screen.findByTestId('tutorial-anchor-ring');
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    expect(screen.getByTestId('tutorial-coach-pill')).toBeVisible();

    rerender(<Page open anchor="verb" />);
    await waitFor(() => expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull());
    expect(screen.getByTestId('tutorial-coach-card')).not.toBeVisible();
    expect(screen.queryByTestId('tutorial-anchor-ring')).toBeNull();

    rerender(<Page open={false} anchor="verb" />);
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-pill')).toBeVisible());
    fireEvent.click(screen.getByTestId('tutorial-coach-pill'));
    rerender(<Page open anchor="verb" />);
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).not.toBeVisible());

    rerender(<Page open anchor="nav-item" />);
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).toBeVisible());
    expect(screen.getByTestId('tutorial-anchor-ring')).toBeInTheDocument();

    rerender(<Page open={false} anchor="verb" />);
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).toBeVisible());
  });

  describe('on a phone with the nav drawer open over a long answer', () => {
    // Measured as First steps' last step lays out at 390x844: the step-4 answer runs from far above the screen to
    // just over the composer, the drawer's notebook row is ringed, and the account button sits at its foot.
    const AVOID_ANSWER = '[data-testid="virtuoso-item-list"] > :last-child [data-testid="ai-response"]';
    const scrollBy = vi.fn();
    const scroller = (el: HTMLDivElement | null) => {
      if (!el) return;
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 3000 });
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 700 });
      el.scrollBy = scrollBy;
    };
    const Page = ({ open, anchor = 'sidenav-item-session-btn' }: { open: boolean; anchor?: string }) => (
      <>
        <header data-testid="bar" {...coachTopBar} />
        <div ref={scroller} style={{ overflowY: 'auto' }}>
          <div data-testid="virtuoso-item-list">
            <div>
              <div data-testid="ai-response-root-container">
                <div data-testid="ai-response">Your three biggest costs after rent</div>
              </div>
            </div>
          </div>
        </div>
        <button data-testid="send">Send</button>
        <nav data-testid="sidenav-container" {...coachCover(open)}>
          <button data-testid="sidenav-item-session-btn">Tutorial: First steps</button>
          <div data-testid="profile-menu-card" role="button" tabIndex={0}>
            Account menu
          </div>
        </nav>
        <CoachMark
          stepKey="first-steps-notebooks"
          body="This conversation is saved as a notebook in the side menu."
          anchor={anchor}
          avoid={AVOID_ANSWER}
          onLeave={() => undefined}
        />
      </>
    );
    const layOut = () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
      boxes.set('bar', rect(0, 0, 390, 56));
      boxes.set('ai-response-root-container', rect(16, -900, 374, 690));
      boxes.set('ai-response', rect(16, -900, 374, 690));
      boxes.set('sidenav-item-session-btn', rect(16, 330, 329, 370));
      boxes.set('profile-menu-card', rect(16, 772, 329, 828));
      boxes.set('tutorial-coach-card', rect(16, 72, 374, 292));
      stubRects();
      scrollBy.mockClear();
    };
    const BOTTOM = { left: '16px', bottom: '16px' };
    const TOP = { left: '16px', top: '72px' };
    const quiet = () => act(() => new Promise(resolve => setTimeout(resolve, 300)));

    it('docks to the top, clear of the account button, as the hidden answer stops counting', async () => {
      layOut();
      render(<Page open />);
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle(TOP));
      await quiet();
      expect(cardEl).toHaveStyle(TOP);
      // The answer sits under the drawer, so a card docked over it does not scroll it.
      expect(scrollBy).not.toHaveBeenCalled();
    });

    it('keeps to the bottom with the drawer closed, as before', async () => {
      layOut();
      render(<Page open={false} />);
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle(BOTTOM));
      await quiet();
      expect(cardEl).toHaveStyle(BOTTOM);
    });

    it('moves off the account button once the drawer opens, though only its cover attribute changes', async () => {
      layOut();
      render(<Page open={false} />);
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle(BOTTOM));
      await quiet();
      act(() => screen.getByTestId('sidenav-container').setAttribute('data-coach-cover', 'true'));
      await waitFor(() => expect(cardEl).toHaveStyle(TOP));
    });

    it('still keeps off the answer on a step whose anchor is outside the drawer', async () => {
      layOut();
      boxes.set('send', rect(330, 400, 374, 440));
      boxes.set('ai-response-root-container', rect(16, 500, 374, 700));
      boxes.set('ai-response', rect(16, 500, 374, 700));
      render(<Page open={false} anchor="send" />);
      await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle(TOP));
    });

    it('leaves the account button of a closed drawer out of its way', async () => {
      layOut();
      boxes.set('send', rect(330, 400, 374, 440));
      boxes.delete('ai-response-root-container');
      boxes.delete('ai-response');
      render(<Page open={false} anchor="send" />);
      const cardEl = screen.getByTestId('tutorial-coach-card');
      await waitFor(() => expect(cardEl).toHaveStyle(BOTTOM));
      await quiet();
      expect(cardEl).toHaveStyle(BOTTOM);
    });
  });

  it('takes focus to its primary button once a drawer that hid it closes', async () => {
    const Page = ({ open }: { open: boolean }) => (
      <>
        <nav {...coachCover(open)} />
        <button data-testid="elsewhere">Elsewhere</button>
        <CoachMark stepKey="s" body="b" onLeave={() => undefined}>
          <button data-tutorial-primary="">Next</button>
        </CoachMark>
      </>
    );
    const { rerender } = render(<Page open />);
    await waitFor(() => expect(screen.getByTestId('tutorial-coach-card')).not.toBeVisible());
    act(() => screen.getByTestId('elsewhere').focus());
    rerender(<Page open={false} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus());
  });

  it('follows an anchor that a layout shift moves without resizing it', async () => {
    boxes.set('submit', rect(900, 300, 1000, 340));
    boxes.set('tutorial-coach-card', rect(0, 0, 340, 150));
    stubRects();
    render(
      <>
        <div data-testid="panel">
          <button data-testid="submit">Submit</button>
        </div>
        <CoachMark stepKey="s" body="Press Submit." anchor="submit" onLeave={() => undefined} />
      </>
    );
    const ring = await screen.findByTestId('tutorial-anchor-ring');
    expect(ring).toHaveStyle({ top: `${300 - 6}px` });
    boxes.set('submit', rect(900, 420, 1000, 460));
    act(() => {
      screen.getByTestId('panel').prepend(document.createElement('p'));
    });
    await waitFor(() => expect(screen.getByTestId('tutorial-anchor-ring')).toHaveStyle({ top: `${420 - 6}px` }));
  });

  it('finds an anchor that slides on screen in a CSS transition once the transition ends', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    boxes.set('menu-item', rect(8, 900, 382, 944));
    boxes.set('tutorial-coach-card', rect(0, 0, 358, 200));
    stubRects();
    render(
      <>
        <div data-testid="drawer">
          <button data-testid="menu-item">Add</button>
        </div>
        <CoachMark stepKey="s" body="Choose Add." anchor="menu-item" onLeave={() => undefined} />
      </>
    );
    expect(screen.queryByTestId('tutorial-anchor-ring')).toBeNull();
    boxes.set('menu-item', rect(8, 640, 382, 684));
    act(() => {
      screen.getByTestId('drawer').dispatchEvent(new Event('transitionend', { bubbles: true }));
    });
    expect(await screen.findByTestId('tutorial-anchor-ring')).toHaveStyle({ top: `${640 - 6}px` });
    expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ top: '16px' });
  });

  it('docks by where an anchor lands, not where it passed through while its sheet slid up', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    boxes.set('file-row', rect(16, 700, 374, 830));
    boxes.set('tutorial-coach-card', rect(0, 0, 358, 200));
    stubRects();
    render(
      <>
        <div data-testid="sheet">
          <button data-testid="file-row">monthly-spending.csv</button>
        </div>
        <CoachMark stepKey="s" body="Select the file." anchor="file-row" onLeave={() => undefined} />
      </>
    );
    expect(await screen.findByTestId('tutorial-anchor-ring')).toHaveStyle({ top: `${700 - 6}px` });
    boxes.set('file-row', rect(16, 355, 374, 485));
    act(() => {
      screen.getByTestId('sheet').dispatchEvent(new Event('transitionend', { bubbles: true }));
    });
    await waitFor(() => expect(screen.getByTestId('tutorial-anchor-ring')).toHaveStyle({ top: `${355 - 6}px` }));
    // The bottom is the phone card's home edge; the top would cover the sheet's header, search and tabs.
    expect(screen.getByTestId('tutorial-coach-card')).toHaveStyle({ bottom: '16px' });
  });

  it('shows the step count, or the heading on a card without one', () => {
    const { rerender } = render(
      <CoachMark stepKey="s" body="b" progress={{ index: 1, count: 14 }} onLeave={() => undefined} />
    );
    expect(screen.getByTestId('tutorial-coach-progress')).toHaveTextContent('Step 1 of 14');
    rerender(<CoachMark stepKey="s" body="b" heading="All 14 steps done" onLeave={() => undefined} />);
    expect(screen.getByTestId('tutorial-coach-progress')).toHaveTextContent('All 14 steps done');
    rerender(
      <CoachMark
        stepKey="s"
        body="b"
        heading="All 14 steps done"
        onShowSteps={() => undefined}
        onLeave={() => undefined}
      />
    );
    expect(screen.getByTestId('tutorial-coach-steps')).toHaveTextContent('All 14 steps done');
  });

  it('leaves focus where the user put it when the card goes, and hands it to the anchor otherwise', () => {
    const view = render(
      <>
        <button data-testid="send">Send</button>
        <input data-testid="elsewhere" />
        <CoachMark stepKey="s" body="Press Send." anchor="send" onLeave={() => undefined}>
          <button data-testid="in-card">Inside</button>
        </CoachMark>
      </>
    );
    screen.getByTestId('elsewhere').focus();
    view.rerender(
      <>
        <button data-testid="send">Send</button>
        <input data-testid="elsewhere" />
      </>
    );
    expect(document.activeElement).toBe(screen.getByTestId('elsewhere'));
  });

  it('hands focus to the anchor when the card unmounts with focus inside it', () => {
    const view = render(
      <>
        <button data-testid="send">Send</button>
        <CoachMark stepKey="s" body="Press Send." anchor="send" onLeave={() => undefined}>
          <button data-testid="in-card">Inside</button>
        </CoachMark>
      </>
    );
    screen.getByTestId('in-card').focus();
    view.rerender(<button data-testid="send">Send</button>);
    expect(document.activeElement).toBe(screen.getByTestId('send'));
  });

  it('keeps Tab inside a panel card, wrapping at either end', () => {
    render(
      <CoachMark stepKey="s" body="b" title="Done" panel onLeave={() => undefined}>
        <button data-testid="first-quest">First</button>
        <button data-testid="last-quest">Last</button>
      </CoachMark>
    );
    const card = screen.getByTestId('tutorial-coach-card');
    const stops = Array.from(card.querySelectorAll('button'));
    const last = stops[stops.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(stops[0]);
    fireEvent.keyDown(stops[0], { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('brings Tab back into a panel card once focus has fallen to the page behind it', () => {
    render(
      <>
        <button data-testid="behind">Behind</button>
        <CoachMark stepKey="s" body="b" title="Done" panel onLeave={() => undefined}>
          <button data-testid="first-quest">First</button>
          <button data-testid="last-quest">Last</button>
        </CoachMark>
      </>
    );
    const stops = Array.from(screen.getByTestId('tutorial-coach-card').querySelectorAll('button'));
    const behind = screen.getByTestId('behind');
    behind.focus();
    fireEvent.keyDown(behind, { key: 'Tab' });
    expect(document.activeElement).toBe(stops[0]);
    document.body.focus();
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(stops[stops.length - 1]);
  });

  it('closes a panel on Escape even when focus is outside the card', () => {
    const onLeave = vi.fn();
    render(
      <CoachMark stepKey="s" body="b" title="Done" panel onLeave={onLeave}>
        <button>Only</button>
      </CoachMark>
    );
    document.body.focus();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('keeps focus in a panel when the scrim is pressed', () => {
    render(
      <CoachMark stepKey="s" body="b" title="Done" panel onLeave={() => undefined}>
        <button>Only</button>
      </CoachMark>
    );
    expect(fireEvent.mouseDown(screen.getByTestId('tutorial-panel-scrim'))).toBe(false);
  });

  it('focuses a panel card that offers no primary button, so focus is inside the modal', () => {
    render(
      <CoachMark stepKey="s" body="b" title="Done" panel onLeave={() => undefined}>
        <button>Secondary</button>
      </CoachMark>
    );
    expect(document.activeElement).toBe(screen.getByTestId('tutorial-coach-card'));
  });

  it('leaves Tab alone on a card that is not a panel', () => {
    render(
      <CoachMark stepKey="s" body="b" onLeave={() => undefined}>
        <button data-testid="only">Only</button>
      </CoachMark>
    );
    const stops = Array.from(screen.getByTestId('tutorial-coach-card').querySelectorAll('button'));
    const last = stops[stops.length - 1];
    last.focus();
    expect(fireEvent.keyDown(last, { key: 'Tab' })).toBe(true);
    expect(document.activeElement).toBe(last);
  });

  it('hides into a step pill on close, reopens from it, and returns on its own for the next step', () => {
    const onLeave = vi.fn();
    const props = { body: 'b', progress: { index: 3, count: 14 }, onLeave };
    const { rerender } = render(<CoachMark stepKey="s3" {...props} />);
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    expect(screen.getByTestId('tutorial-coach-card')).not.toBeVisible();
    expect(screen.getByTestId('tutorial-coach-pill')).toHaveTextContent('Step 3 of 14');
    expect(onLeave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('tutorial-coach-pill'));
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
    expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull();

    fireEvent.keyDown(screen.getByTestId('tutorial-coach-card'), { key: 'Escape' });
    expect(screen.getByTestId('tutorial-coach-pill')).toBeVisible();
    rerender(<CoachMark stepKey="s4" {...props} progress={{ index: 4, count: 14 }} />);
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
    expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull();

    // A step hidden earlier opens as a card when the user comes back to it.
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    rerender(<CoachMark stepKey="s3" {...props} />);
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
    expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull();

    fireEvent.click(screen.getByTestId('tutorial-coach-leave'));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('brings a hidden card back when its step turns done, so what comes next is not left behind the pill', () => {
    const props = { stepKey: 's5', body: 'b', progress: { index: 5, count: 14 }, onLeave: () => undefined };
    const { rerender } = render(<CoachMark {...props} />);
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    expect(screen.getByTestId('tutorial-coach-pill')).toBeVisible();

    rerender(<CoachMark {...props} done />);
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
    expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull();

    // Once done, the card can still be tucked away again.
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    expect(screen.getByTestId('tutorial-coach-pill')).toBeVisible();
  });

  it('offers no Leave on a card that ends the module, keeping its own action and the hide button', () => {
    render(
      <CoachMark stepKey="finale" body="b" title="Where next" offerLeave={false} onLeave={vi.fn()}>
        <button data-testid="finale-done">Done</button>
      </CoachMark>
    );
    expect(screen.queryByTestId('tutorial-coach-leave')).toBeNull();
    expect(screen.queryByText('Leave tutorial')).toBeNull();
    expect(screen.getByTestId('finale-done')).toBeInTheDocument();
    expect(screen.getByTestId('tutorial-coach-hide')).toBeInTheDocument();
  });

  it('closes a panel card from its X, with no pill and no separate Leave', () => {
    const onLeave = vi.fn();
    render(<CoachMark stepKey="bridge" body="b" title="Done" panel onLeave={onLeave} />);
    expect(screen.queryByTestId('tutorial-coach-hide')).toBeNull();
    const close = screen.getByTestId('tutorial-coach-leave');
    expect(close).toHaveAttribute(a11yAttr('ariaLabel'), 'Leave tutorial');
    expect(screen.getAllByTestId('tutorial-coach-leave')).toHaveLength(1);

    fireEvent.click(close);
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('tutorial-coach-pill')).toBeNull();
    expect(screen.getByTestId('tutorial-coach-card')).toBeVisible();
  });

  it('pulses the ring until the target is pressed, and pulses again on the next step', () => {
    const target = document.createElement('button');
    target.setAttribute('data-testid', 'target');
    target.getBoundingClientRect = () => DOMRect.fromRect({ x: 100, y: 100, width: 80, height: 32 });
    document.body.appendChild(target);
    try {
      const { rerender } = render(<CoachMark stepKey="s1" body="b" anchor="target" onLeave={() => undefined} />);
      expect(screen.getByTestId('tutorial-anchor-ring')).toHaveAttribute('data-pulsing', 'true');
      fireEvent.click(target);
      expect(screen.getByTestId('tutorial-anchor-ring')).not.toHaveAttribute('data-pulsing');
      rerender(<CoachMark stepKey="s2" body="b" anchor="target" onLeave={() => undefined} />);
      expect(screen.getByTestId('tutorial-anchor-ring')).toHaveAttribute('data-pulsing', 'true');
    } finally {
      target.remove();
    }
  });
});

describe('CoachMark over a step dialog', () => {
  const appTheme = extendTheme({ ...getThemeConfig() });
  const title = 'Open the import dialog';
  const hiddenAncestor = (el: HTMLElement) => el.closest('[aria-hidden="true"]');

  function MountProbe({ onMount }: { onMount: () => void }) {
    useEffect(onMount, [onMount]);
    return null;
  }

  function Page({
    open,
    stacked = false,
    keepMounted = false,
    coach = true,
    over,
    onMount = () => undefined,
  }: {
    open: boolean;
    stacked?: boolean;
    keepMounted?: boolean;
    coach?: boolean;
    /** A drawer opened over the step dialog: the tutorial's own step list or the nav, which cover the card, or another. */
    over?: 'steps' | 'nav' | 'plain';
    onMount?: () => void;
  }) {
    return (
      <CssVarsProvider theme={appTheme}>
        {coach && (
          <CoachMark stepKey="import" title={title} body="Pick a file." onLeave={() => undefined}>
            <MountProbe onMount={onMount} />
          </CoachMark>
        )}
        <Modal open={open} keepMounted={keepMounted}>
          <ModalDialog aria-label="Import" data-testid="import-dialog">
            <button type="button">Choose file</button>
          </ModalDialog>
        </Modal>
        <Modal open={stacked}>
          <ModalDialog aria-label="Confirm" data-testid="confirm-dialog">
            <button type="button">OK</button>
          </ModalDialog>
        </Modal>
        <Drawer open={over === 'steps'} slotProps={{ root: { sx: { zIndex: ABOVE_COACH_CARD }, ...coachAbove } }}>
          <div data-testid="steps-drawer">Steps</div>
        </Drawer>
        <Drawer open={over === 'nav'}>
          <nav data-testid="nav-drawer" {...coachCover(over === 'nav')}>
            Nav
          </nav>
        </Drawer>
        <Drawer open={over === 'plain'}>
          <div data-testid="plain-drawer">Details</div>
        </Drawer>
      </CssVarsProvider>
    );
  }

  it('moves the card into an open dialog so assistive tech reads it, and back home after, without remounting the step', async () => {
    const onMount = vi.fn();
    const { rerender } = render(<Page open={false} onMount={onMount} />);
    const home = screen.getByTestId('tutorial-coach-home');
    expect(home).toContainElement(screen.getByTestId('tutorial-coach-card'));

    rerender(<Page open onMount={onMount} />);
    // The modal hides the page the card renders in, so only a card that moved is still read.
    await waitFor(() => expect(hiddenAncestor(home)).not.toBeNull());
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull());
    expect(screen.getByRole('dialog', { name: title })).toBe(screen.getByTestId('tutorial-coach-card'));

    rerender(<Page open={false} onMount={onMount} />);
    await waitFor(() => expect(home).toContainElement(screen.getByTestId('tutorial-coach-card')));
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull();
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
    expect(onMount).toHaveBeenCalledTimes(1);
  });

  it('keeps the pill readable while the card is tucked away over an open dialog', async () => {
    render(<Page open />);
    fireEvent.click(screen.getByTestId('tutorial-coach-hide'));
    const pill = await screen.findByTestId('tutorial-coach-pill');
    await waitFor(() => expect(hiddenAncestor(pill)).toBeNull());
    expect(screen.getByRole('button', { name: 'Show tutorial card' })).toBe(pill);
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-home'))).not.toBeNull();
  });

  it('follows the topmost of two stacked dialogs, and returns to the one under it when that closes', async () => {
    const { rerender } = render(<Page open />);
    await waitFor(() =>
      expect(screen.getByTestId('import-dialog').parentElement).toContainElement(
        screen.getByTestId('tutorial-coach-card')
      )
    );

    rerender(<Page open stacked />);
    await waitFor(() =>
      expect(screen.getByTestId('confirm-dialog').parentElement).toContainElement(
        screen.getByTestId('tutorial-coach-card')
      )
    );
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull();

    rerender(<Page open />);
    await waitFor(() =>
      expect(screen.getByTestId('import-dialog').parentElement).toContainElement(
        screen.getByTestId('tutorial-coach-card')
      )
    );
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull();
  });

  it('comes home when a dialog kept mounted closes, which only flips aria-hidden', async () => {
    const { rerender } = render(<Page open keepMounted />);
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-home'))).not.toBeNull());
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull());

    rerender(<Page open={false} keepMounted />);
    await waitFor(() =>
      expect(screen.getByTestId('tutorial-coach-home')).toContainElement(screen.getByTestId('tutorial-coach-card'))
    );
    expect(screen.getByTestId('import-dialog')).toBeInTheDocument();
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull();
  });

  it('leaves nothing behind in the dialog when the card unmounts there', async () => {
    const { rerender } = render(<Page open />);
    const modalRoot = screen.getByTestId('import-dialog').parentElement as HTMLElement;
    await waitFor(() => expect(modalRoot).toContainElement(screen.getByTestId('tutorial-coach-card')));
    const withCard = modalRoot.childElementCount;

    rerender(<Page open coach={false} />);
    expect(screen.queryByTestId('tutorial-coach-card')).toBeNull();
    expect(modalRoot.childElementCount).toBe(withCard - 1);
  });

  it.each([
    ['the step list drawn above the card', 'steps'],
    ['a nav drawer marked to cover the card', 'nav'],
  ] as const)('stays home under %s, and returns to the step dialog after it closes', async (_, over) => {
    const dialogHolds = (el: HTMLElement) => screen.getByTestId('import-dialog').parentElement!.contains(el);
    const { rerender } = render(<Page open />);
    await waitFor(() => expect(dialogHolds(screen.getByTestId('tutorial-coach-card'))).toBe(true));

    rerender(<Page open over={over} />);
    await screen.findByTestId(over === 'steps' ? 'steps-drawer' : 'nav-drawer');
    await waitFor(() =>
      expect(screen.getByTestId('tutorial-coach-home')).toContainElement(screen.getByTestId('tutorial-coach-card'))
    );

    rerender(<Page open />);
    await waitFor(() => expect(dialogHolds(screen.getByTestId('tutorial-coach-card'))).toBe(true));
  });

  it("lets a click on the card bubble to the step dialog's React parents only while the card sits in it", async () => {
    const onClick = vi.fn();
    const Wrapped = ({ open }: { open: boolean }) => (
      <CssVarsProvider theme={appTheme}>
        <CoachMark stepKey="import" title={title} body="Pick a file." onLeave={() => undefined} />
        <div onClick={onClick}>
          <Modal open={open}>
            <ModalDialog aria-label="Import" data-testid="import-dialog" />
          </Modal>
        </div>
      </CssVarsProvider>
    );
    const { rerender } = render(<Wrapped open={false} />);
    fireEvent.click(screen.getByTestId('tutorial-coach-card'));
    expect(onClick).not.toHaveBeenCalled();

    rerender(<Wrapped open />);
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull());
    fireEvent.click(screen.getByTestId('tutorial-coach-card'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('sends Shift+Tab from the card back into the step dialog, where focus stays', async () => {
    render(<Page open />);
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull());
    const hideButton = screen.getByTestId('tutorial-coach-hide');
    act(() => hideButton.focus());
    expect(hideButton).toHaveFocus();

    fireEvent.keyDown(hideButton, { key: 'Tab', shiftKey: true });
    const choose = screen.getByRole('button', { name: 'Choose file' });
    expect(choose).toHaveFocus();
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    expect(choose).toHaveFocus();
  });

  it('moves into a drawer opened over the step dialog, and back into the dialog after the drawer closes', async () => {
    const holds = (testid: string) =>
      screen
        .getByTestId(testid)
        .closest('.MuiDrawer-root, .MuiModal-root')!
        .contains(screen.getByTestId('tutorial-coach-card'));
    const { rerender } = render(<Page open />);
    await waitFor(() => expect(holds('import-dialog')).toBe(true));

    rerender(<Page open over="plain" />);
    await waitFor(() => expect(holds('plain-drawer')).toBe(true));
    expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull();

    // The closed drawer stays in the page, and Joy leaves its root without aria-hidden.
    rerender(<Page open />);
    await waitFor(() => expect(holds('import-dialog')).toBe(true));
    expect(screen.getByTestId('tutorial-coach-card').closest('.MuiDrawer-hidden')).toBeNull();
  });

  it('comes home, not into a closed drawer, when the dialog closes after drawers mounted under it', async () => {
    const { rerender } = render(<Page open />);
    await waitFor(() => expect(hiddenAncestor(screen.getByTestId('tutorial-coach-card'))).toBeNull());

    rerender(<Page open={false} />);
    await waitFor(() => expect(screen.queryByTestId('import-dialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('tutorial-coach-home')).toContainElement(screen.getByTestId('tutorial-coach-card'))
    );
    expect(screen.getByTestId('tutorial-coach-card').closest('.MuiDrawer-hidden')).toBeNull();
  });
});
