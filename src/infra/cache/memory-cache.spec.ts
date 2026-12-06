import { describe, expect, it } from 'vitest';
import { MemoryCache } from './memory-cache.js';

/** Manual clock: TTL is checked against `now()`, never against real time. */
const makeClock = () => {
  let current = 0;
  return {
    now: () => current,
    tick: (ms: number) => {
      current += ms;
    },
  };
};

type SutTypes = { sut: MemoryCache; clock: ReturnType<typeof makeClock> };

const makeSut = ({ maxEntries = 10 }: { maxEntries?: number } = {}): SutTypes => {
  const clock = makeClock();
  const sut = new MemoryCache({ maxEntries, now: clock.now });
  return { sut, clock };
};

describe('MemoryCache', () => {
  it('returns undefined for a missing key', async () => {
    // Arrange
    const { sut } = makeSut();

    // Act
    const value = await sut.get('missing');

    // Assert
    expect(value).toBeUndefined();
  });

  it('keeps an entry before its TTL and drops it after', async () => {
    // Arrange
    const { sut, clock } = makeSut();
    await sut.set('key', { n: 1 }, 1_000);

    // Act
    clock.tick(999);
    const beforeTtl = await sut.get('key');
    clock.tick(2);
    const afterTtl = await sut.get('key');

    // Assert
    expect(beforeTtl).toEqual({ n: 1 });
    expect(afterTtl).toBeUndefined();
  });

  it('returns a copy, so changing the value read does not change the cache', async () => {
    // Arrange
    const { sut } = makeSut();
    await sut.set('key', { items: [{ id: 'a' }] }, 1_000);
    const read = (await sut.get<{ items: Array<{ id: string }> }>('key')) as { items: Array<{ id: string }> };

    // Act
    read.items.push({ id: 'intrusa' });

    // Assert
    expect(await sut.get('key')).toEqual({ items: [{ id: 'a' }] });
  });

  it('evicts the least recently used entry past maxEntries', async () => {
    // Arrange
    const { sut } = makeSut({ maxEntries: 2 });
    await sut.set('a', 1, 1_000);
    await sut.set('b', 2, 1_000);
    await sut.get('a');

    // Act
    await sut.set('c', 3, 1_000);

    // Assert
    expect(await sut.get('b')).toBeUndefined();
    expect(await sut.get('a')).toBe(1);
    expect(await sut.get('c')).toBe(3);
  });

  it('stores a value and reads it back', async () => {
    // Arrange
    const { sut } = makeSut();
    const page = { items: [{ id: 'a', priceCents: 4990 }], totalItems: 1 };

    // Act
    await sut.set('products:catalog:page=1:limit=20', page, 1_000);

    // Assert
    expect(await sut.get('products:catalog:page=1:limit=20')).toEqual(page);
  });
});
