import { BUSY_RETRY_SECONDS, toErrorEnvelope } from '../common/errors/error-envelope.js';
import type { AppConfig } from '../config/config.schema.js';
import { CardGate, CardLostError } from './card-gate.js';

describe('CardGate', () => {
  const gate = (o: { each?: number; all?: number; wait?: number; waiting?: number; pool?: number } = {}) =>
    new CardGate({
      CARD_RUNS_PER_PERSON: o.each ?? 2,
      CARD_RUNS_MAX: o.all ?? 3,
      CARD_WAIT_MS: o.wait ?? 1000,
      CARD_WAITING_PER_PERSON: o.waiting ?? 10,
      DB_POOL_MAX: o.pool ?? 20,
    } as AppConfig);
  /** Runs that end when they are told to; `started` has their names in the order in which they began. */
  const runs = (g: CardGate, person = (name: string) => name[0]!) => {
    const started: string[] = [];
    const ends = new Map<string, () => void>();
    const run = (name: string) =>
      g.run(person(name), () => {
        started.push(name);
        return new Promise<string>((r) => ends.set(name, () => r(name)));
      });
    const end = async (name: string) => {
      ends.get(name)!();
      await settle();
    };
    return { started, run, end };
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const refused = (scope: string, max: number) => ({
    code: 'RATE_LIMITED',
    details: { reason: 'TOO_MANY_RUNNING', scope, max, retryAfterSeconds: 5 },
  });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('one person has only their share at once; the rest waits and comes in order', async () => {
    const { started, run, end } = runs(gate());
    const all = ['a1', 'a2', 'a3', 'a4'].map(run);
    await settle();
    expect(started).toEqual(['a1', 'a2']);
    for (const name of ['a1', 'a2', 'a3', 'a4']) await end(name);
    expect(started).toEqual(['a1', 'a2', 'a3', 'a4']);
    await expect(Promise.all(all)).resolves.toEqual(['a1', 'a2', 'a3', 'a4']);
  });

  it('a free place goes to whoever has the fewest running, not to whoever has the most waiting', async () => {
    const { started, run, end } = runs(gate());
    for (const name of ['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'c1', 'c2']) void run(name);
    await settle();
    expect(started).toEqual(['a1', 'a2', 'b1']);
    await end('a1');
    expect(started.at(-1)).toBe('c1');
    await end('a2'); // a has none, b and c one each
    expect(started.at(-1)).toBe('a3');
    await end('b1');
    expect(started.at(-1)).toBe('b2');
  });

  it('people with equally many running take turns', async () => {
    const { started, run, end } = runs(gate({ each: 1, all: 2 }));
    for (const name of ['a1', 'b1', 'c1', 'c2', 'd1', 'd2', 'a2']) void run(name);
    await settle();
    for (const name of ['a1', 'c1', 'b1', 'd1', 'a2']) await end(name);
    expect(started).toEqual(['a1', 'b1', 'c1', 'd1', 'a2', 'c2', 'd2']);
  });

  it('who waits too long is refused and never starts; the reason names the limit that held them', async () => {
    const { started, run, end } = runs(gate({ wait: 1000 }));
    void run('a1');
    void run('a2');
    const mine = expect(run('a3')).rejects.toMatchObject(refused('PERSON', 2));
    void run('b1');
    const server = expect(run('c1')).rejects.toMatchObject(refused('SERVER', 3));
    await vi.advanceTimersByTimeAsync(999);
    expect(started).toEqual(['a1', 'a2', 'b1']);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([mine, server]);
    for (const name of ['a1', 'a2', 'b1']) await end(name);
    expect(started).toEqual(['a1', 'a2', 'b1']);
  });

  it('the cards of one page share their waiting time, and one that finds a free place needs none', async () => {
    const g = gate({ each: 1, wait: 1000 });
    const { started, run, end } = runs(g);
    const until = g.until();
    void run('a1');
    const later = (name: string) => g.run('a', () => Promise.resolve(name), until);
    await vi.advanceTimersByTimeAsync(700);
    const second = expect(later('a2')).rejects.toMatchObject(refused('PERSON', 1));
    await vi.advanceTimersByTimeAsync(300);
    await second;
    await end('a1');
    await vi.advanceTimersByTimeAsync(500);
    await expect(later('a3')).resolves.toBe('a3');
    expect(started).toEqual(['a1']);
  });

  it('too many waiting: the oldest of the same person is refused, nobody else', async () => {
    const { started, run, end } = runs(gate({ each: 1, waiting: 2 }));
    void run('a1');
    const oldest = expect(run('a2')).rejects.toMatchObject(refused('PERSON', 1));
    void run('a3');
    void run('b1');
    void run('b2');
    void run('a4');
    await oldest;
    for (const name of ['a1', 'b1', 'a3', 'b2']) await end(name);
    expect(started).toEqual(['a1', 'b1', 'a3', 'b2', 'a4']);
  });

  it('a card that fails frees its place', async () => {
    const g = gate({ each: 1, all: 2 });
    await expect(g.run('a', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(g.run('a', () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('a card that is given up answers 503 "busy, try again", as every lost connection', async () => {
    const lost = gate()
      .run('a', () => new Promise<void>(() => undefined))
      .catch((e: unknown) => toErrorEnvelope(e, 'r'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await lost).toMatchObject({
      status: 503,
      retryAfterSeconds: BUSY_RETRY_SECONDS,
      body: { error: { code: 'INTERNAL_ERROR', retryable: true, details: { reason: 'SERVER_BUSY' } } },
    });
  });

  it('a card that never ends is given up, and its place is free once', async () => {
    const g = gate({ each: 1, all: 2 });
    let late!: () => void;
    const lost = expect(g.run('a', () => new Promise<void>((r) => (late = r)))).rejects.toThrow(CardLostError);
    await vi.advanceTimersByTimeAsync(60_000);
    await lost;
    const { started, run } = runs(g);
    void run('a1');
    late();
    await settle();
    const second = expect(run('a2')).rejects.toMatchObject(refused('PERSON', 1));
    await vi.advanceTimersByTimeAsync(1000);
    await second;
    expect(started).toEqual(['a1']);
  });

  describe('several organizations', () => {
    /** Cards of `ms` each, of person `name`; what became of them, in seconds from now. */
    const ask = (g: CardGate, name: string, n: number, ms: number) => {
      const t0 = performance.now();
      const began: number[] = [];
      const refused: string[] = [];
      for (let i = 0; i < n; i++)
        g.run(name, () => {
          began.push(Math.round((performance.now() - t0) / 100) / 10);
          return new Promise<void>((r) => setTimeout(r, ms));
        }).catch((e: { details: { scope: string } }) => refused.push(e.details.scope));
      return { began, refused };
    };
    /** As the server is set: 8 places, 4 of one person, 8 seconds of waiting. */
    const server = () => gate({ each: 4, all: 8, wait: 8000, waiting: 40 });
    const people = (g: CardGate, organization: string, n: number, cards: number, ms: number) =>
      Array.from({ length: n }, (_, i) => ask(g, `${organization}|${i}`, cards, ms));

    it('30 people of one with 12 slow cards each do not keep out one person of another', async () => {
      const g = server();
      const many = people(g, 'A', 30, 12, 5000);
      await vi.advanceTimersByTimeAsync(1000);
      const quick = ask(g, 'B|1', 8, 300);
      await vi.advanceTimersByTimeAsync(4000);
      expect(quick).toEqual({ began: [0, 0.3, 0.6, 0.9, 1.2, 1.5, 1.8, 2.1], refused: [] });
      // cards as slow as those of the others: the kept place at once, the next free ones when the others end theirs
      const slow = ask(g, 'C|1', 8, 5000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(slow.began[0]).toBe(0);
      expect(slow.began.length).toBeGreaterThanOrEqual(5);
      expect(many.flatMap((x) => x.began).length).toBeGreaterThan(7);
    });

    it('one alone has all places but one', async () => {
      const g = server();
      const many = people(g, 'A', 3, 4, 5000);
      await vi.advanceTimersByTimeAsync(100);
      // a place that is free is given at once: the first have theirs before the third asks
      expect(many.map((x) => x.began.length)).toEqual([4, 3, 0]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(many.flatMap((x) => x.refused)).toEqual([]);
    });

    it('with more organizations than places each has its turn, whatever the number of its people', async () => {
      const { started, run, end } = runs(gate({ each: 1, all: 2 }), (name) => `${name[0]}|${name}`);
      for (const name of ['a1', 'a2', 'a3', 'b1', 'b2', 'c1', 'd1']) void run(name);
      await settle();
      for (const name of ['a1', 'b1', 'c1', 'd1', 'a2', 'b2']) await end(name);
      expect(started).toEqual(['a1', 'b1', 'c1', 'd1', 'a2', 'b2', 'a3']);
    });

    it('nothing is kept of an organization that neither runs nor waits', async () => {
      const g = server();
      people(g, 'A', 5, 12, 5000);
      ask(g, 'B|1', 1, 100);
      await vi.advanceTimersByTimeAsync(120_000);
      const kept = g as unknown as {
        organizations: Map<string, unknown>;
        people: Map<string, unknown>;
        running: number;
      };
      expect([kept.organizations.size, kept.people.size, kept.running]).toEqual([0, 0, 0]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('half of the connections stay free whatever is configured, and one place for somebody else', async () => {
    const { started, run } = runs(gate({ each: 50, all: 100, pool: 6 }));
    for (const name of ['a1', 'a2', 'a3', 'b1', 'b2']) void run(name);
    await settle();
    expect(started).toEqual(['a1', 'a2', 'b1']);
  });
});
