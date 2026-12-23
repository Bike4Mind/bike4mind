import { describe, expect, it } from 'vitest';
import { selectLinks } from './bobLinks';

const onSite = (links: readonly string[]) =>
  links.filter(link => new URL(link).hostname === 'app.example.com').filter((l, i, all) => all.indexOf(l) === i);

describe('selectLinks', () => {
  it('puts primary navigation first, then page order, without repeats', () => {
    expect(
      selectLinks(
        ['https://app.example.com/projects', 'https://app.example.com/team'],
        ['https://app.example.com/blog', 'https://app.example.com/projects', 'https://app.example.com/team'],
        onSite,
        10
      )
    ).toEqual(['https://app.example.com/projects', 'https://app.example.com/team', 'https://app.example.com/blog']);
  });

  it('never returns another host or an account-changing path', () => {
    expect(
      selectLinks(
        ['https://other.example.org/', 'https://app.example.com/account/delete'],
        ['https://app.example.com/checkout', 'https://app.example.com/docs'],
        onSite,
        10
      )
    ).toEqual(['https://app.example.com/docs']);
  });

  it('stops at the bound', () => {
    const links = Array.from({ length: 20 }, (_, i) => `https://app.example.com/p${i}`);
    expect(selectLinks([], links, onSite, 3)).toEqual(links.slice(0, 3));
    expect(selectLinks([], links, onSite, 0)).toEqual([]);
  });
});
