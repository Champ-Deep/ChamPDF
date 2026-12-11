import { describe, expect, it, vi } from 'vitest';
import { withTimeout } from '../js/utils/with-timeout';

describe('withTimeout', () => {
  it('passes the value through when the promise is fast', async () => {
    await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
  });

  it('rejects with a labelled message when the promise is too slow', async () => {
    vi.useFakeTimers();
    const slow = withTimeout(new Promise(() => {}), 2000, 'Reading page 1');
    vi.advanceTimersByTime(2000);
    await expect(slow).rejects.toThrow('Reading page 1 timed out after 2s');
    vi.useRealTimers();
  });
});
