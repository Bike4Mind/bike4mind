/**
 * What every look's script starts with: finding elements, and showing a product being used. Positions are read when a
 * tween first plays, because the fonts that settle the layout load after the script has run.
 */
export const COMMON_SCRIPT = `
const frame = shotFrame;
const stageEl = document.getElementById('scene');
const seconds = Number(document.getElementById('root').dataset.duration);
const all = target => {
  const found = typeof target === 'string' ? [...document.querySelectorAll(target)] : Array.isArray(target) ? target : [target];
  if (!found.length || !found[0]) throw new Error('look: nothing in the scene matches ' + target);
  return found;
};
const one = target => all(target)[0];
// The checks would otherwise report the words under a crossing transition as unreadable.
const crossing = { get on() { return stageEl.hasAttribute('data-layout-allow-occlusion') ? 1 : 0; }, set on(value) { stageEl.toggleAttribute('data-layout-allow-occlusion', value > 0.5); } };
const middle = (target, root) => {
  let el = one(target);
  while (!('offsetLeft' in el)) el = el.parentNode;
  let x = el.offsetWidth / 2, y = el.offsetHeight / 2;
  for (; el && el !== root; el = el.offsetParent) { x += el.offsetLeft; y += el.offsetTop; }
  return { x, y };
};
// Below and right of the middle, so the cursor does not cover the label.
const aim = (target, root) => {
  const el = one(target), { x, y } = middle(el, root);
  return { x: x + (el.offsetWidth || 0) * 0.25, y: y + (el.offsetHeight || 0) * 0.25 };
};
// A panel standing in perspective carries its own cursor, so the two turn together.
const hands = new Map();
const tap = (target, at, travel = 0.5) => {
  const to = one(target), board = to.closest('[data-board]') || stageEl;
  // A target this shape leaves out has no place, and the cursor would wait in the frame's corner.
  if (!to.getClientRects().length) return;
  if (!hands.has(board)) {
    const hand = document.createElement('div');
    hand.className = 'cursor';
    hand.setAttribute('data-layout-ignore', '');
    hand.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 2l15 11.5-6.8.9L8.6 21z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"></path></svg>';
    board.append(hand);
    hands.set(board, { hand, pressed: null });
  }
  const state = hands.get(board), { hand, pressed: from } = state, start = Math.max(0, at - travel);
  state.pressed = to;
  const origin = () => (from ? aim(from, board) : { x: board.offsetWidth * 0.92, y: board.offsetHeight * 0.9 });
  tl.set(hand, { visibility: 'visible' }, start);
  tl.fromTo(hand, { x: () => origin().x, y: () => origin().y }, { x: () => aim(to, board).x, y: () => aim(to, board).y, duration: Math.max(0.05, at - start), ease: 'power2.inOut', immediateRender: false }, start);
  tl.fromTo(hand, { scale: 1 }, { scale: 0.8, duration: 0.09, repeat: 1, yoyo: true, immediateRender: false }, at);
  tl.fromTo(to, { scale: 1 }, { scale: 0.95, duration: 0.09, repeat: 1, yoyo: true, immediateRender: false }, at);
};
const type = (target, at, duration = 1) => {
  const el = one(target), letters = [...el.textContent], line = document.createElement('span');
  el.textContent = '';
  // One child, or a flex row would lay out every letter by itself and drop the spaces.
  line.style.whiteSpace = 'pre-wrap';
  el.append(line);
  letters.forEach((letter, i) => {
    const span = document.createElement('span');
    span.textContent = letter;
    span.style.visibility = 'hidden';
    line.append(span);
    tl.set(span, { visibility: 'visible' }, at + (i / letters.length) * duration);
  });
};
const swap = (from, to, at) => {
  all(to).forEach(el => { el.style.visibility = 'hidden'; });
  tl.set(all(from), { visibility: 'hidden' }, at);
  tl.set(all(to), { visibility: 'visible' }, at);
};
`;

/**
 * The 9:16 insets are where TikTok, Reels and Shorts all leave text uncovered, as the HyperFrames check measures it.
 * --caption-space is set by the shot's page (authoredScene.ts).
 */
export const COMMON_CSS = `#scene { --safe-top: 5%; --safe-left: 4%; --safe-right: 4%; --safe-bottom: max(5%, var(--caption-space)); }
#scene[data-aspect="9:16"] { --safe-top: 15.5%; --safe-left: 11.5%; --safe-right: 28.5%; --safe-bottom: max(35.5%, var(--caption-space)); }
.safe { position: absolute; left: var(--safe-left); top: var(--safe-top); right: var(--safe-right); bottom: var(--safe-bottom); }
.cursor { position: absolute; left: 0; top: 0; width: 58px; height: 58px; z-index: 30; visibility: hidden; transform-origin: 20% 10%; }
.cursor svg { position: absolute; left: -10px; top: -5px; width: 100%; height: 100%; overflow: visible; filter: drop-shadow(0 4px 6px rgba(0, 0, 0, 0.35)); }
`;

/** Where words and interface may go, the same for every look. */
export const SAFE_GUIDE = `Room for captions and phone controls: every word, label, button and key action stays inside the safe area, which ends above the captions when they are on. Only backgrounds, plain edges of a panel and decoration reach outside it.
- .safe is an empty box over exactly that area: lay the words and the product out inside it with flex. Or position with var(--safe-top), var(--safe-left), var(--safe-right) and var(--safe-bottom), the distances from each edge of the frame.
- In 9:16 it is the middle half of the height, and narrower on the right, where the phone's buttons are. Stack a short headline over the product, show only the part of the screen in use, with fewer rows, and set its text at 40 px or more. Never shrink the wide layout to fit.
- A voice line of more than about 10 words covers more of a 9:16 frame, so keep lines short.
The first frame of a shot is its still picture, and the film's first frame is its poster. Leave the product, or the headline in an opening shot, without an entrance call, so it is already in place at 0 s; the rest may enter around it.`;

export const COMMON_KIT = `- look.tap(target, at): a cursor glides to the element and presses it at that second. Call it in the order things are pressed.
- look.type(target, at, seconds): the element's own text is typed letter by letter.
- look.swap(from, to, at): one state of the interface is replaced by another, both already in the markup.`;
