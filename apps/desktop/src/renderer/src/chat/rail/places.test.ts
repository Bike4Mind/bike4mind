// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLACES, isOptionalPlace, isSessionPlace, placeHasSidebar, readPlaceMemory, writePlaceMemory } from './places';

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('place memory', () => {
  it('restores the last place and the last item open in each one', () => {
    writePlaceMemory({ place: 'studio', chat: 'c1', code: 'k1', studio: 'productions' });
    expect(readPlaceMemory()).toEqual({ place: 'studio', chat: 'c1', code: 'k1', studio: 'productions' });
  });

  it('restores the Studio session Create last saved into', () => {
    writePlaceMemory({ place: 'library' });
    expect(readPlaceMemory()).toEqual({ place: 'library' });
    writePlaceMemory({ place: 'studio', studio: 'library' });
    expect(readPlaceMemory()).toEqual({ place: 'studio', studio: 'library' });
    writePlaceMemory({ place: 'studio', studio: 'create', studioSession: 's1' });
    expect(readPlaceMemory()).toEqual({ place: 'studio', studio: 'create', studioSession: 's1' });
  });

  it('starts fresh on nothing stored, a value it cannot read, or a place it does not know', () => {
    expect(readPlaceMemory()).toBeNull();
    window.localStorage.setItem('b4m.chat.places', '{not json');
    expect(readPlaceMemory()).toBeNull();
    window.localStorage.setItem('b4m.chat.places', JSON.stringify({ place: 'nowhere' }));
    expect(readPlaceMemory()).toBeNull();
  });

  it('restores the Agents place', () => {
    writePlaceMemory({ place: 'agents', chat: 'c1' });
    expect(readPlaceMemory()).toEqual({ place: 'agents', chat: 'c1' });
  });

  it('drops fields of the wrong shape rather than the whole memory', () => {
    window.localStorage.setItem('b4m.chat.places', JSON.stringify({ place: 'code', chat: 4, studio: 'timeline' }));
    expect(readPlaceMemory()).toEqual({ place: 'code' });
  });

  it('survives blocked storage both ways', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writePlaceMemory({ place: 'chat' })).not.toThrow();
    expect(readPlaceMemory()).toBeNull();
  });
});

describe('the Artifacts place', () => {
  it('sits right after Studio, with the digits following rail order', () => {
    expect(PLACES.map(entry => [entry.place, entry.digit])).toEqual([
      ['chat', 1],
      ['code', 2],
      ['studio', 3],
      ['artifacts', 4],
      ['agents', 5],
      ['library', 6],
      ['bob', 7],
      ['town', 8],
    ]);
  });

  it('marks Bob optional and sidebar-less, and remembers it as the last place', () => {
    expect(PLACES.filter(entry => entry.optional).map(entry => entry.place)).toEqual(['bob', 'town']);
    expect(placeHasSidebar('bob')).toBe(false);
    expect(isSessionPlace('bob')).toBe(false);
    writePlaceMemory({ place: 'bob' });
    expect(readPlaceMemory()).toEqual({ place: 'bob' });
  });

  it('keeps Town optional, without a sidebar, and remembers it as the last place', () => {
    expect(placeHasSidebar('town')).toBe(false);
    expect(isSessionPlace('town')).toBe(false);
    expect(isOptionalPlace('town')).toBe(true);
    expect(isOptionalPlace('agents')).toBe(false);
    writePlaceMemory({ place: 'town', chat: 'c1', code: 'k1' });
    expect(readPlaceMemory()).toEqual({ place: 'town', chat: 'c1', code: 'k1' });
  });

  it('has a sidebar, is not a session place, and is remembered as the last place', () => {
    expect(placeHasSidebar('artifacts')).toBe(true);
    expect(isSessionPlace('artifacts')).toBe(false);
    writePlaceMemory({ place: 'artifacts' });
    expect(readPlaceMemory()).toEqual({ place: 'artifacts' });
  });
});
