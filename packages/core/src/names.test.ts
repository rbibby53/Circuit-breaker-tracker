import { describe, expect, it } from 'vitest';
import { matchesWords } from './names';

describe('matchesWords', () => {
  const bobby = ['Bobby', 'Robert Bibby', 'robert.b', null];
  it('finds someone by nickname, full name or a mix', () => {
    for (const q of ['bobby', 'ROBERT', 'robert bibby', 'Bobby Bibby', ' bibby  robert ', 'robert.b', ''])
      expect(matchesWords(q, bobby), q).toBe(true);
  });
  it('needs every word', () => {
    expect(matchesWords('robert wood', bobby)).toBe(false);
  });
});
