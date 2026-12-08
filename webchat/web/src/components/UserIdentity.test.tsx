import { describe, expect, it } from 'vitest';
import {
  matchesUserQuery,
  normalizeLookupUsername,
  splitUsernameTag,
} from './UserIdentity';

describe('UserIdentity tag helpers', () => {
  it('splits 4-digit tagged usernames and leaves untagged handles unchanged', () => {
    expect(splitUsernameTag('tuan_4821')).toEqual({ name: 'tuan', tag: '4821' });
    expect(splitUsernameTag('user_a_7391')).toEqual({ name: 'user_a', tag: '7391' });
    expect(splitUsernameTag('tuan')).toEqual({ name: 'tuan', tag: null });
    expect(splitUsernameTag('test1')).toEqual({ name: 'test1', tag: null });
    expect(splitUsernameTag('a_1234')).toEqual({ name: 'a_1234', tag: null });
  });

  it('normalizes both @name#1234 and name_1234 lookup inputs', () => {
    expect(normalizeLookupUsername(' @tuan#4821 ')).toBe('tuan_4821');
    expect(normalizeLookupUsername('tuan_nguyen#1005')).toBe('tuan_nguyen_1005');
    expect(normalizeLookupUsername('@lam')).toBe('lam');
    expect(normalizeLookupUsername('tuan_4821')).toBe('tuan_4821');
  });

  it('matches friend filters by either name#tag or raw handle', () => {
    expect(matchesUserQuery('tuan_4821', 'tuan#48')).toBe(true);
    expect(matchesUserQuery('tuan_4821', '4821')).toBe(true);
    expect(matchesUserQuery('tuan_4821', 'tuan_4821')).toBe(true);
    expect(matchesUserQuery('tuan_4821', '@tuan#4821')).toBe(true);
    expect(matchesUserQuery('tuan_4821', 'nghia')).toBe(false);
  });
});
