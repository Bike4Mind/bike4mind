import { describe, it, expect } from 'vitest';
import { findNewOptionLines } from '../check-no-mongoose-new-option.mjs';

describe('findNewOptionLines', () => {
  it('flags new in findOneAndUpdate options', () => {
    const source = `Model.findOneAndUpdate({ a: 1 }, { $set: { b: 2 } }, { new: true, runValidators: true });`;
    expect(findNewOptionLines(source)).toEqual([1]);
  });

  it('flags new: false and multi-line options on findByIdAndUpdate and findOneAndReplace', () => {
    const source = [
      'await Model.findByIdAndUpdate(',
      '  id,',
      '  { $inc: { n: 1 } },',
      '  {',
      '    projection: { _id: 1 },',
      '    new: false,',
      '  },',
      ');',
      'await Model.findOneAndReplace<Doc>({ id }, doc, { new: true });',
    ].join('\n');
    expect(findNewOptionLines(source)).toEqual([6, 9]);
  });

  it('passes returnDocument options', () => {
    const source = `Model.findOneAndUpdate(filter, update, { returnDocument: 'after', upsert: true });`;
    expect(findNewOptionLines(source)).toEqual([]);
  });

  it('passes an unrelated object with a new key', () => {
    const source = `const hiddenByState = { new: false, done: true };\nconst x = renew({ new: true });`;
    expect(findNewOptionLines(source)).toEqual([]);
  });

  it('passes a new key inside the update payload or filter, not the options', () => {
    const source = `Model.findOneAndUpdate({ new: true }, { $set: { new: true } }, { upsert: true });`;
    expect(findNewOptionLines(source)).toEqual([]);
  });

  it('ignores calls with fewer than three arguments and tolerates strings and comments', () => {
    const source = [
      `Model.findOneAndUpdate(filter, update);`,
      `// Model.findOneAndUpdate(f, u, { new: true })`,
      `Model.findOneAndUpdate(f, { $set: { note: 'a, b)' } }, { returnDocument: 'after' });`,
    ].join('\n');
    expect(findNewOptionLines(source)).toEqual([]);
  });

  it('ignores example update calls inside strings and templates', () => {
    const source = [
      "const hint = 'Model.findOneAndUpdate(f, u, { new: true })';",
      'const doc = `use findByIdAndUpdate(id, u, { new: true }) instead`;',
      'const real = Model.findOneAndUpdate(f, u, { new: true });',
    ].join('\n');
    expect(findNewOptionLines(source)).toEqual([3]);
  });

  it('flags a call inside a template interpolation', () => {
    const source = 'const s = `${await M.findOneAndUpdate(a, b, { new: true })}`;';
    expect(findNewOptionLines(source)).toEqual([1]);
  });

  it('flags a call after a regex literal containing a quote', () => {
    const source = "const r = s.replace(/'/g, '');\nM.findOneAndUpdate(a, b, { new: true });\nconst t = 'x';";
    expect(findNewOptionLines(source)).toEqual([2]);
  });

  it('flags a call after JSX text with an apostrophe', () => {
    const source = "const C = () => <p>Don't</p>;\nM.findOneAndUpdate(a, b, { new: true });\nconst t = 'x';";
    expect(findNewOptionLines(source, 'C.tsx')).toEqual([2]);
  });

  it('flags a quoted new key', () => {
    const source = `M.findOneAndUpdate(a, b, { 'new': true });`;
    expect(findNewOptionLines(source)).toEqual([1]);
  });
});
