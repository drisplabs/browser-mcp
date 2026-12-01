import { describe, it, expect } from 'vitest';
import { mapConcurrent } from '../../../src/lib/map-concurrent.js';

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('mapConcurrent', () => {
  it('maps every item and keeps input order', async () => {
    const result = await mapConcurrent([3, 1, 2], 2, async (n) => {
      await tick();
      return n * 10;
    });
    expect(result).toEqual([30, 10, 20]);
  });

  it('returns an empty array for no items', async () => {
    expect(await mapConcurrent([], 4, () => Promise.resolve(1))).toEqual([]);
  });

  it('never exceeds the limit', async () => {
    let inFlight = 0;
    let max = 0;
    await mapConcurrent(
      Array.from({ length: 50 }, (_, i) => i),
      4,
      async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await tick();
        inFlight--;
      }
    );
    expect(max).toBe(4);
  });

  it.each([NaN, Infinity, -Infinity, 0, -3, 0.5])(
    'treats limit %s as 1 and still maps every item',
    async (limit) => {
      let inFlight = 0;
      let max = 0;
      const result = await mapConcurrent([1, 2, 3], limit, async (n) => {
        inFlight++;
        max = Math.max(max, inFlight);
        await tick();
        inFlight--;
        return n;
      });
      expect(result).toEqual([1, 2, 3]);
      expect(max).toBe(1);
    }
  );

  it('floors a fractional limit', async () => {
    let inFlight = 0;
    let max = 0;
    await mapConcurrent([1, 2, 3, 4, 5, 6], 2.9, async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await tick();
      inFlight--;
    });
    expect(max).toBe(2);
  });

  it('rejects and stops starting new items once fn rejects', async () => {
    const started: number[] = [];
    await expect(
      mapConcurrent(
        Array.from({ length: 20 }, (_, i) => i),
        2,
        async (n) => {
          started.push(n);
          await tick();
          if (n === 1) throw new Error('boom');
          return n;
        }
      )
    ).rejects.toThrow('boom');
    await tick();
    await tick();
    expect(started.length).toBeLessThan(20);
    expect(started.length).toBeLessThanOrEqual(3);
  });
});
