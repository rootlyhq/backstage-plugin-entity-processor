import { Entity } from '@backstage/catalog-model';
import {
  createLogger,
  createProcessor,
  FakeEntityCache,
  FakeRootly,
} from '../testUtils/fakes';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const targets = [
  { type: 'service', kind: 'Component', path: 'services' },
  { type: 'functionality', kind: 'Component', path: 'functionalities' },
  { type: 'team', kind: 'Group', path: 'teams' },
  { type: 'catalog-entity', kind: 'Component', path: 'catalog_entities' },
];

describe('RootlyEntityProcessor', () => {
  const originalFetch = global.fetch;
  let rootly: FakeRootly;
  let cache: FakeEntityCache;
  let logger: ReturnType<typeof createLogger>;
  let processor: ReturnType<typeof createProcessor>;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    rootly = new FakeRootly();
    rootly.add('id-1', { slug: 'checkout' });
    global.fetch = rootly.fetch as unknown as typeof fetch;
    cache = new FakeEntityCache();
    logger = createLogger();
    processor = createProcessor({ logger });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  type Changes = {
    kind?: string;
    metadata?: Partial<Entity['metadata']>;
    annotations?: Record<string, string>;
    owner?: string;
  };

  const entity = (changes: Changes = {}): Entity => ({
    apiVersion: 'backstage.io/v1alpha1',
    kind: changes.kind ?? 'Component',
    metadata: {
      name: 'checkout',
      namespace: 'default',
      description: 'Takes payments',
      annotations: changes.annotations ?? {
        'rootly.com/service-slug': 'checkout',
      },
      ...changes.metadata,
    },
    spec: { owner: changes.owner ?? 'group:default/payments' },
  });

  const pass = async (
    input: Entity,
    { entityCache = cache, using = processor } = {},
  ) => {
    rootly.calls = [];
    const { cache: passCache, finish } = entityCache.startPass();
    const output = await using.postProcessEntity(
      structuredClone(input),
      { type: 'url', target: 'x' },
      () => {},
      passCache,
    );
    finish();
    return { output, calls: rootly.calls };
  };

  const annotated = (annotations: Record<string, string>) =>
    entity({
      annotations: { 'rootly.com/service-slug': 'checkout', ...annotations },
    });

  describe.each(targets)('$type', ({ type, kind, path }) => {
    const input = (annotations: Record<string, string> = {}) =>
      entity({
        kind,
        annotations: {
          [`rootly.com/${type}-slug`]: 'checkout',
          'rootly.com/catalog-slug': 'tiers',
          ...annotations,
        },
      });

    it('sends once, then skips with the same annotations', async () => {
      const first = await pass(input());
      const second = await pass(input());

      expect(first.calls).toContainEqual(
        expect.objectContaining({
          method: 'PUT',
          path: `/main/api/v1/${path}/id-1`,
        }),
      );
      expect(second.calls).toEqual([]);
      expect(second.output).toEqual(first.output);
      expect(
        second.output.metadata.annotations?.[`rootly.com/${type}-id`],
      ).toBe('id-1');
    });

    it('sends again when a passthrough annotation changes', async () => {
      await pass(input());
      const { calls } = await pass(
        input({ [`rootly.com/${type}-attr-color`]: '#fff' }),
      );

      expect(calls.at(-1)?.attributes).toMatchObject({ color: '#fff' });
    });

    it('tries a rejected import again on every pass', async () => {
      rootly.records.clear();
      rootly.failWith = ({ method }) => (method === 'POST' ? 422 : undefined);
      const importing = input({ [`rootly.com/${type}-auto-import`]: 'enabled' });

      await pass(importing);
      expect((await pass(importing)).calls.at(-1)?.method).toBe('POST');
    });

    it('syncs right after a successful import', async () => {
      rootly.records.clear();
      const importing = input({ [`rootly.com/${type}-auto-import`]: 'enabled' });

      await pass(importing);
      const second = await pass(importing);
      const third = await pass(importing);

      expect(second.calls.at(-1)?.method).toBe('PUT');
      expect(third.calls).toEqual([]);
    });
  });

  describe('changes that must be sent', () => {
    const property = { 'rootly.com/service-property-tier': 'gold' };

    it.each<[string, Entity, Entity]>([
      ['name', entity(), entity({ metadata: { name: 'checkout-v2' } })],
      ['namespace', entity(), entity({ metadata: { namespace: 'shop' } })],
      ['description', entity(), entity({ metadata: { description: 'New' } })],
      ['no description', entity(), entity({ metadata: { description: undefined } })],
      ['owner', entity(), entity({ owner: 'group:default/platform' })],
      ['display name', entity(), annotated({ 'rootly.com/service-name': 'Pay' })],
      ['property', annotated(property), annotated({ 'rootly.com/service-property-tier': 'silver' })],
      ['removed property', annotated(property), entity()],
      ['PagerDuty id', entity(), annotated({ 'pagerduty.com/service-id': 'P1' })],
      ['organization', entity(), annotated({ 'rootly.com/organization-id': 'sandbox' })],
    ])('%s', async (_, before, after) => {
      await pass(before);

      expect((await pass(after)).calls.map(c => c.method)).toContain('PUT');
      expect((await pass(after)).calls).toEqual([]);
    });

    it('ignores annotations Rootly never receives', async () => {
      await pass(entity());

      expect((await pass(annotated({ 'example.com/seen': '2' }))).calls).toEqual([]);
    });

    it('does not depend on annotation order', async () => {
      const color = { 'rootly.com/service-attr-color': '#fff' };
      const slug = { 'rootly.com/service-slug': 'checkout' };
      await pass(entity({ annotations: { ...color, ...slug } }));

      expect((await pass(entity({ annotations: { ...slug, ...color } }))).calls).toEqual([]);
    });
  });

  it('keeps two organizations apart', async () => {
    const sandbox = annotated({ 'rootly.com/organization-id': 'sandbox' });
    const sandboxCache = new FakeEntityCache();

    const main = await pass(entity());
    const other = await pass(sandbox, { entityCache: sandboxCache });

    expect(main.calls.every(c => c.path.startsWith('/main/'))).toBe(true);
    expect(other.calls.every(c => c.path.startsWith('/sandbox/'))).toBe(true);
    expect(other.calls).toHaveLength(main.calls.length);
    const skipped = await pass(sandbox, { entityCache: sandboxCache });
    expect(skipped.calls).toEqual([]);
    expect(
      skipped.output.metadata.annotations?.['rootly.com/organization-id'],
    ).toBe('sandbox');
  });

  it('sends again when the default organization changes', async () => {
    await pass(entity());
    const moved = createProcessor({
      config: { rootly: { sandbox: { proxyPath: '/sandbox/api' } } },
    });

    expect((await pass(entity(), { using: moved })).calls).not.toEqual([]);
  });

  describe('failures', () => {
    it.each([422, 429, 500, 503])('retries a %s on the next pass', async status => {
      rootly.failWith = ({ method }) => (method === 'PUT' ? status : undefined);
      await pass(entity());
      rootly.failWith = undefined;

      expect((await pass(entity())).calls.at(-1)?.method).toBe('PUT');
      expect((await pass(entity())).calls).toEqual([]);
    });

    it('logs a network error without a status and retries', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('socket closed'));
      await expect(pass(entity())).resolves.toBeDefined();
      expect(logger.error).toHaveBeenCalledTimes(1);
      global.fetch = rootly.fetch as unknown as typeof fetch;

      expect((await pass(entity())).calls.at(-1)?.method).toBe('PUT');
    });

    it('does not remember a sync whose owner lookup failed', async () => {
      rootly.teams = { payments: 'team-1' };
      rootly.failWith = ({ path }) => (path.includes('filter[name]') ? 500 : undefined);
      await pass(entity());
      rootly.failWith = undefined;

      expect((await pass(entity())).calls.at(-1)?.attributes).toMatchObject({
        owner_group_ids: ['team-1'],
      });
      expect((await pass(entity())).calls).toEqual([]);
    });

    it('sends the original data again after a failed change', async () => {
      await pass(entity());
      rootly.failWith = ({ method }) => (method === 'PUT' ? 500 : undefined);
      await pass(entity({ metadata: { description: 'New' } }));
      rootly.failWith = undefined;

      expect((await pass(entity())).calls.at(-1)?.method).toBe('PUT');
    });
  });

  describe('refresh', () => {
    it('sends everything again after an hour', async () => {
      await pass(entity());
      jest.advanceTimersByTime(HOUR - 1);
      expect((await pass(entity())).calls).toEqual([]);
      jest.advanceTimersByTime(1);
      expect((await pass(entity())).calls.at(-1)?.method).toBe('PUT');
    });

    it('spreads refreshes over the last fifth of the interval', async () => {
      jest.mocked(Math.random).mockReturnValue(0.999999);
      await pass(entity());
      jest.advanceTimersByTime(0.8 * HOUR - 1);
      expect((await pass(entity())).calls).toEqual([]);
      jest.advanceTimersByTime(MINUTE);
      expect((await pass(entity())).calls).not.toEqual([]);
    });

    it('uses the configured interval', async () => {
      const using = createProcessor({
        config: { rootlyEntityProcessor: { refreshInterval: '10m' } },
      });
      await pass(entity(), { using });
      jest.advanceTimersByTime(9 * MINUTE);
      expect((await pass(entity(), { using })).calls).toEqual([]);
      jest.advanceTimersByTime(MINUTE);
      expect((await pass(entity(), { using })).calls).not.toEqual([]);
    });

    it('sends on every pass when the interval is zero', async () => {
      const using = createProcessor({
        config: { rootlyEntityProcessor: { refreshInterval: { seconds: 0 } } },
      });
      await pass(entity(), { using });
      expect((await pass(entity(), { using })).calls).not.toEqual([]);
    });

    it('does not trust a state from the future', async () => {
      await pass(entity());
      jest.setSystemTime(new Date('2025-06-01T00:00:00Z'));
      expect((await pass(entity())).calls).not.toEqual([]);
    });
  });

  describe('cache', () => {
    it('sends again when the cache is lost', async () => {
      await pass(entity());
      cache.clear();
      expect((await pass(entity())).calls).not.toEqual([]);
    });

    it('sends on every pass when Backstage passes no cache', async () => {
      const run = () =>
        processor.postProcessEntity(entity(), { type: 'url', target: 'x' }, () => {});
      const first = await run();
      rootly.calls = [];
      const second = await run();

      expect(rootly.calls.at(-1)?.method).toBe('PUT');
      expect(second).toEqual(first);
    });
  });

  it('imports again at the next refresh when deleted in Rootly', async () => {
    const importing = annotated({ 'rootly.com/service-auto-import': 'enabled' });
    await pass(importing);
    rootly.records.clear();
    expect((await pass(importing)).calls).toEqual([]);
    jest.advanceTimersByTime(HOUR);
    expect((await pass(importing)).calls.map(c => c.method)).toEqual(['GET', 'GET', 'POST']);
  });

  it('follows a service that moves to another entity and back', async () => {
    const other = entity({ metadata: { name: 'billing' } });
    const otherCache = new FakeEntityCache();
    const unlinked = entity({ annotations: {} });

    await pass(entity());
    expect((await pass(unlinked)).calls).toEqual([]);
    await pass(other, { entityCache: otherCache });
    expect(rootly.records.get('id-1')?.attributes.backstage_id).toBe('component:default/billing');

    await pass(entity());
    expect(rootly.records.get('id-1')?.attributes.backstage_id).toBe('component:default/checkout');
  });

  it('leaves entities without Rootly annotations alone', async () => {
    const plain = entity({ annotations: {} });
    const { output, calls } = await pass(plain);
    expect(output).toEqual(plain);
    expect(calls).toEqual([]);
  });
});
