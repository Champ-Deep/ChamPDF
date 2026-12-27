import { describe, expect, it } from 'vitest';
import {
  changesToCsv,
  diffWords,
  joinWords,
  matchWords,
  type Word,
} from '@/js/utils/text-diff';

const words = (text: string, page = 1): Word[] =>
  text
    .split(' ')
    .filter(Boolean)
    .map((t) => ({ text: t, page, box: { x: 0, y: 0, w: 1, h: 1 } }));

const summary = (a: string, b: string) =>
  diffWords(words(a), words(b)).map(
    (c) => `${c.kind}:${joinWords(c.before)}>${joinWords(c.after)}`
  );

describe('diffWords', () => {
  it('finds nothing in identical text', () => {
    expect(summary('rent is due monthly', 'rent is due monthly')).toEqual([]);
  });

  it('reports a changed word, an addition and a removal', () => {
    expect(
      summary(
        'The rent is $4,000 per month and the tenant pays power',
        'The rent is $4,500 per month and the tenant always pays'
      )
    ).toEqual(['changed:$4,000>$4,500', 'added:>always', 'removed:power>']);
  });

  it('handles an empty side', () => {
    expect(summary('', 'new words')).toEqual(['added:>new words']);
    expect(summary('old words', '')).toEqual(['removed:old words>']);
  });

  it('keeps the pages each side sits on', () => {
    const [c] = diffWords(
      [...words('a b', 1), ...words('c old', 2)],
      [...words('a b', 1), ...words('c new', 3)]
    );
    expect([c.pageBefore, c.pageAfter]).toEqual([2, 3]);
  });

  it('gives matches that increase and agree on both sides', () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 16807) % 2147483647) % n;
    for (let round = 0; round < 100; round++) {
      const a = Array.from({ length: rand(60) }, () => `w${rand(25)}`);
      const b = a.filter(() => rand(6)).concat(`x${rand(5)}`);
      const pairs = matchWords(a, b);
      pairs.forEach(([i, j], k) => {
        expect(a[i]).toBe(b[j]);
        if (k) {
          expect(i).toBeGreaterThan(pairs[k - 1][0]);
          expect(j).toBeGreaterThan(pairs[k - 1][1]);
        }
      });
    }
  });

  it('compares a long document quickly', () => {
    const a = Array.from({ length: 60000 }, (_, i) => `w${i % 900}`);
    const b = a.slice();
    b[30000] = 'edited';
    expect(matchWords(a, b)).toHaveLength(59999);
  });
});

describe('changesToCsv', () => {
  it('escapes quotes and disarms formulas', () => {
    const csv = changesToCsv(diffWords(words('say "x"'), words('say =1+1')));
    expect(csv.split('\r\n')[1]).toBe('"changed","1","1","""x""","\'=1+1"');
  });
});
