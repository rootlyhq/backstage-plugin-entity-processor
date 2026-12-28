import { ConfigReader } from '@backstage/config';
import { JsonObject, JsonValue } from '@backstage/types';
import { CatalogProcessorCache } from '@backstage/plugin-catalog-node';
import { RootlyEntityProcessor } from '../processor';

/** Same rules as Backstage: a value set in one pass can be read from the next pass on. */
export class FakeEntityCache {
  private stored?: JsonObject;

  startPass(): { cache: CatalogProcessorCache; finish: () => void } {
    let next: JsonObject | undefined;
    const stored = this.stored;
    const cache = {
      get: async (key: string) => stored?.[key],
      set: async (key: string, value: JsonValue) => {
        next = { ...next, [key]: value };
      },
    } as CatalogProcessorCache;
    return {
      cache,
      finish: () => {
        if (next) this.stored = JSON.parse(JSON.stringify(next));
      },
    };
  }

  clear() {
    this.stored = undefined;
  }
}

type Attributes = Record<string, unknown>;
export type Call = { method: string; path: string; attributes?: Attributes };

/** Minimal Rootly API behind `fetch`. Records are found by id or slug. */
export class FakeRootly {
  calls: Call[] = [];
  records = new Map<string, { id: string; attributes: Attributes }>();
  teams: Record<string, string> = {};
  failWith?: (call: Call) => number | undefined;

  add(id: string, attributes: Attributes = {}) {
    this.records.set(id, { id, attributes });
  }

  fetch = async (input: string, init: { method?: string; body?: string }) => {
    const url = new URL(input);
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.pathname.replace('/api/proxy', '') + url.search,
      attributes: init.body
        ? JSON.parse(init.body).data.attributes
        : undefined,
    };
    this.calls.push(call);

    const failure = this.failWith?.(call);
    if (failure) return this.respond(failure, {});

    if (call.method === 'POST') return this.respond(201, this.create(call));
    const [collection, id] = url.pathname.split('/v1/')[1].split('/');
    if (!id) return this.respond(200, this.list(collection, url));

    const record = this.find(decodeURIComponent(id));
    if (!record) return this.respond(404, {});
    if (call.method === 'PUT') Object.assign(record.attributes, call.attributes);
    return this.respond(200, { data: record });
  };

  private create(call: Call) {
    const id = `new-${this.records.size + 1}`;
    this.add(id, { ...call.attributes, slug: call.attributes?.name });
    return { data: this.records.get(id) };
  }

  private list(collection: string, url: URL) {
    if (collection === 'catalogs') return { data: [{ id: 'cat-1' }] };

    const name = url.searchParams.get('filter[name]');
    if (name) {
      const teamId = this.teams[name];
      return { data: teamId ? [{ id: teamId }] : [] };
    }
    const backstageId = url.searchParams.get('filter[backstage_id]');
    return {
      data: [...this.records.values()].filter(
        r => r.attributes.backstage_id === backstageId,
      ),
    };
  }

  private find(idOrSlug: string) {
    return (
      this.records.get(idOrSlug) ??
      [...this.records.values()].find(r => r.attributes.slug === idOrSlug)
    );
  }

  private respond(status: number, body: unknown) {
    return {
      ok: status < 400,
      status,
      statusText: `status ${status}`,
      json: async () => JSON.parse(JSON.stringify(body)),
    };
  }
}

export function createLogger() {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

export function createProcessor(
  options: {
    config?: JsonObject;
    logger?: ReturnType<typeof createLogger>;
    Processor?: typeof RootlyEntityProcessor;
  } = {},
) {
  const Processor = options.Processor ?? RootlyEntityProcessor;
  return new Processor({
    logger: options.logger ?? createLogger(),
    config: new ConfigReader({
      rootly: {
        main: { proxyPath: '/main/api', isDefault: true },
        sandbox: { proxyPath: '/sandbox/api' },
      },
      ...options.config,
    }),
    auth: {
      getOwnServiceCredentials: async () => ({}),
      getPluginRequestToken: async () => ({ token: 'token' }),
    } as any,
    discovery: { getBaseUrl: async () => 'http://backstage/api/proxy' } as any,
  });
}
