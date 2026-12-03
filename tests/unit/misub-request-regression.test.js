import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'js-yaml';

const createAdapter = vi.fn();
const getStorageType = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        createAdapter: (...args) => createAdapter(...args),
        getStorageType: (...args) => getStorageType(...args),
        resolveKV: (env) => env?.MISUB_KV || null,
    },
    STORAGE_TYPES: { KV: 'kv', D1: 'd1' },
}));

function createStorageAdapter({ settings = {}, subscriptions = [], profiles = [] } = {}) {
    const store = new Map([
        ['worker_settings_v1', settings],
        ['misub_subscriptions_v1', subscriptions],
        ['misub_profiles_v1', profiles],
    ]);

    return {
        store,
        get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
        put: vi.fn(async (key, value) => {
            store.set(key, value);
            return true;
        }),
        getAllSubscriptions: vi.fn(async () => subscriptions),
        getAllProfiles: vi.fn(async () => profiles),
        getSubscriptionsByIds: vi.fn(async (ids) =>
            subscriptions.filter((item) => ids.includes(item.id))
        ),
    };
}

function silenceExpectedRequestLogs() {
    return vi.spyOn(console, 'log').mockImplementation(() => {});
}

describe('handleMisubRequest regression coverage', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        getStorageType.mockResolvedValue('kv');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('renders independently refreshable providers restricted to the profile sources', async () => {
        const names = ['US', 'US-LA', 'SG', 'JP', 'Private'];
        const subscriptions = names.map((name) => ({
            id: name.toLowerCase(),
            name,
            enabled: true,
            url: `https://airport.example/${name}?key=upstream-secret`,
        }));
        const templateUrl = 'https://templates.example/ho.yaml';
        const profile = {
            id: 'profile-ho',
            linkId: 'ho-link',
            name: 'Ho',
            enabled: true,
            subscriptions: ['us', 'us-la', 'sg', 'jp'],
            transformConfigMode: 'custom',
            transformConfig: templateUrl,
        };
        createAdapter.mockReturnValue(
            createStorageAdapter({
                settings: { profileToken: 'profile-token', enableFlagEmoji: false },
                subscriptions,
                profiles: [profile],
            })
        );
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input) => {
                const address = input instanceof Request ? input.url : String(input);
                if (address === templateUrl) {
                    return new Response(`
mixed-port: 7890
external-controller: "[::]:9090"
proxy-providers-general:
  interval: 259200
  override:
    client-fingerprint: chrome
proxies: []
proxy-groups:
  - name: Region
    type: select
    include-all-proxies: true
    filter: JP
rules:
  - MATCH,Region
`);
                }
                const name = new URL(address).pathname.slice(1);
                return new Response(`trojan://pass@node.example:443#${name}-test`);
            })
        );
        silenceExpectedRequestLogs();
        const { handleMisubRequest } =
            await import('../../functions/modules/subscription/main-handler.js');
        const request = (url) =>
            handleMisubRequest({
                request: new Request(url, { headers: { 'User-Agent': 'mihomo/1.19' } }),
                env: {},
                waitUntil: vi.fn(),
            });
        const base = 'https://misub.example/profile-token/ho-link';
        const main = await request(base + '?clash');
        const text = await main.text();
        const config = yaml.load(text);
        expect(main.status).toBe(200);
        expect(config.proxies).toEqual([]);
        expect(config.rules).toEqual(['MATCH,Region']);
        expect(config['external-controller']).toBe('[::]:9090');
        expect(config).not.toHaveProperty('x-misub-http-providers');
        expect(config['proxy-groups'][0]).toMatchObject({
            use: names.slice(0, 4),
            filter: 'JP',
        });
        expect(config['proxy-groups'][0]).not.toHaveProperty('include-all-proxies');
        expect(Object.keys(config['proxy-providers'])).toEqual(names.slice(0, 4));
        expect(text).not.toContain('upstream-secret');
        expect(text).not.toContain('profile-token');
        expect(fetch).toHaveBeenCalledTimes(1);

        for (const name of names.slice(0, 4)) {
            const provider = config['proxy-providers'][name];
            expect(provider).toMatchObject({
                type: 'http',
                interval: 259200,
                override: { 'client-fingerprint': 'chrome' },
            });
            const url = new URL(provider.url);
            expect(url.origin).toBe('https://misub.example');
            expect(url.pathname).toMatch(/^\/sub\/[^/]+\/ho-link$/);
            const response = await request(provider.url);
            expect(response.status).toBe(200);
            const payload = yaml.load(await response.text());
            expect(Object.keys(payload)).toEqual(['proxies']);
            expect(payload.proxies.map((proxy) => proxy.name)).toEqual([`${name}-test`]);
        }
        const jpUrl = config['proxy-providers'].JP.url;
        expect(
            (await request(jpUrl.replace('provider-source=jp', 'provider-source=private'))).status
        ).toBe(404);
        expect(
            (await request(jpUrl.replace('provider-source=jp', 'provider-source=us'))).status
        ).toBe(404);
        expect((await request(jpUrl.replace('provider-source=jp', 'providers=true'))).status).toBe(
            404
        );
        expect((await request(jpUrl.replace('/ho-link', '/other-profile'))).status).toBe(404);
        expect(fetch).toHaveBeenCalledTimes(5);

        const automatic = await request(base);
        expect(await automatic.text()).toBe(text);
        const explicit = await request(base + '?clash&providers=true');
        expect(await explicit.text()).toBe(text);
        const flat = yaml.load(await (await request(base + '?clash&providers=false')).text());
        expect(flat.proxies).toHaveLength(4);
        expect(flat).not.toHaveProperty('proxy-providers');
        expect(flat).not.toHaveProperty('x-misub-http-providers');
        const nodes = await (await request(base + '?target=nodes')).text();
        expect(nodes).toContain('trojan://pass@node.example:443#JP-test');

        profile.subscriptions = ['us', 'us-la', 'sg'];
        expect((await request(jpUrl)).status).toBe(404);
    });

    it.each(['builtin', 'ini'])('defaults %s Clash output to HTTP providers', async (kind) => {
        const templateUrl = 'https://templates.example/rules.ini';
        const subscriptions = ['JP', 'US'].map((name) => ({
            id: name,
            name,
            enabled: true,
            url: `https://airport.example/${name}`,
        }));
        createAdapter.mockReturnValue(
            createStorageAdapter({
                settings: { profileToken: 'profile-token', enableFlagEmoji: false },
                subscriptions,
                profiles: [
                    {
                        id: 'ho',
                        linkId: 'ho-link',
                        name: 'Ho',
                        enabled: true,
                        subscriptions: ['JP', 'US'],
                        ...(kind === 'ini'
                            ? { transformConfigMode: 'custom', transformConfig: templateUrl }
                            : { transformConfigMode: 'builtin' }),
                    },
                ],
            })
        );
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input) => {
                const url = input instanceof Request ? input.url : String(input);
                if (url === templateUrl) {
                    return new Response(
                        '[custom]\ncustom_proxy_group=Tokyo\x60select\x60(JP)\n' +
                            'ruleset=Tokyo,[]FINAL\n'
                    );
                }
                const name = new URL(url).pathname.slice(1);
                return new Response(`trojan://pass@${name}.example:443#${name}-01`);
            })
        );
        silenceExpectedRequestLogs();
        const { handleMisubRequest } =
            await import('../../functions/modules/subscription/main-handler.js');
        const response = await handleMisubRequest({
            request: new Request('https://misub.example/profile-token/ho-link?clash', {
                headers: { 'User-Agent': 'mihomo/1.19' },
            }),
            env: {},
            waitUntil: vi.fn(),
        });
        const result = yaml.load(await response.text());
        expect(response.status).toBe(200);
        expect(Object.keys(result['proxy-providers'])).toEqual(['JP', 'US']);
        expect(result.proxies).toEqual([]);
        const group = result['proxy-groups'].find((item) =>
            kind === 'ini' ? item.name === 'Tokyo' : item.name.includes('日本节点')
        );
        expect(group.use).toEqual(['JP', 'US']);
        expect(new RegExp(group.filter).test('JP-01')).toBe(true);
        expect(new RegExp(group.filter).test('US-01')).toBe(false);
    });

    it('uses the real storage adapter for per-subscription protective node cache', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: '鏈哄満A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: true,
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text).toContain('trojan://pass@example.com:443#');
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub UA] ClashMeta');
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 68');
            expect(adapter.put).toHaveBeenCalledWith(
                'node_cache_subscription_sub-a',
                expect.objectContaining({
                    nodes: ['trojan://pass@example.com:443#HK'],
                    nodeCount: 1,
                })
            );
        } finally {
            logSpy.mockRestore();
        }
    });

    it('normalizes external converter hosts and uses the current base64 subscription as its data source', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: '鏈哄満A',
                url: 'https://airport.example/sub',
                enabled: true,
            },
        ];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                subconverter: { engineMode: 'external', defaultBackend: 'sub.example' },
            },
            subscriptions,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const initialResponse = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const redirectUrl = new URL(initialResponse.headers.get('Location'));
            const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

            expect(initialResponse.status).toBe(302);
            expect(redirectUrl.origin + redirectUrl.pathname).toBe('https://sub.example/sub');
            expect(redirectUrl.searchParams.get('target')).toBe('clash');
            expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe(
                'https://misub.example/stable-token'
            );
            expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
            expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
            expect(dataSourceUrl.searchParams.has('target')).toBe(false);
            expect(dataSourceUrl.searchParams.has('refresh')).toBe(false);
            expect(redirectUrl.searchParams.get('url')).not.toContain('trojan://pass@example.com');
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 68');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('uses the current base64 subscription for large external redirects without callback secrets or temporary writes', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
            },
        ];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                subconverter: { engineMode: 'external', defaultBackend: 'sub.example' },
            },
            subscriptions,
        });
        const kvWrites = new Map();
        const env = {
            MISUB_KV: {
                get: vi.fn(async (key) => kvWrites.get(key) || null),
                put: vi.fn(async (key, value) => {
                    kvWrites.set(key, value);
                }),
                delete: vi.fn(async (key) => {
                    kvWrites.delete(key);
                }),
            },
        };
        createAdapter.mockReturnValue(adapter);
        const bigNodeList = Array.from(
            { length: 90 },
            (_, index) => `trojan://pass${index}@example.com:443#HK-${index}`
        ).join('\n');
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(bigNodeList, { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env,
                waitUntil: vi.fn(),
            });
            const redirectUrl = new URL(response.headers.get('Location'));
            const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

            expect(response.status).toBe(302);
            expect(redirectUrl.origin + redirectUrl.pathname).toBe('https://sub.example/sub');
            expect(redirectUrl.searchParams.get('target')).toBe('clash');
            expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe(
                'https://misub.example/stable-token'
            );
            expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
            expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
            expect(dataSourceUrl.searchParams.has('target')).toBe(false);
            expect(dataSourceUrl.searchParams.has('refresh')).toBe(false);
            expect(redirectUrl.searchParams.get('url')).not.toContain('trojan://pass0@example.com');
            const externalNodeCacheWrites = [...kvWrites.entries()].filter(([key]) =>
                key.startsWith('tmp_external_nodes:')
            );
            expect(externalNodeCacheWrites).toHaveLength(0);
            expect(response.headers.get('X-MiSub-Mode')).toBe('external-redirect-v2');
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each([
        ['bare default backend', 'subapi.cmliussss.net', 'https://subapi.cmliussss.net/sub'],
        [
            'legacy default backend URL',
            'https://subapi.cmliussss.net/sub?',
            'https://subapi.cmliussss.net/sub',
        ],
        ['FatSheep backend host', 'api.v1.mk', 'https://api.v1.mk/sub'],
        ['FatSheep legacy URL', 'https://api.v1.mk/sub?', 'https://api.v1.mk/sub'],
    ])(
        'normalizes %s for external converter redirects',
        async (_label, backend, expectedEndpoint) => {
            const subscriptions = [
                {
                    id: 'sub-a',
                    name: 'Airport A',
                    url: 'https://airport.example/sub',
                    enabled: true,
                },
            ];
            const adapter = createStorageAdapter({
                settings: {
                    mytoken: 'stable-token',
                    enableFlagEmoji: false,
                    enableTrafficNode: false,
                    subconverter: { engineMode: 'external', defaultBackend: backend },
                },
                subscriptions,
            });
            createAdapter.mockReturnValue(adapter);
            vi.stubGlobal(
                'fetch',
                vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
            );

            const logSpy = silenceExpectedRequestLogs();
            try {
                const { handleMisubRequest } =
                    await import('../../functions/modules/subscription/main-handler.js');
                const response = await handleMisubRequest({
                    request: new Request(
                        'https://misub.example/stable-token?target=clash&refresh=1',
                        {
                            headers: { 'User-Agent': 'ClashMeta' },
                        }
                    ),
                    env: {},
                    waitUntil: vi.fn(),
                });
                const redirectUrl = new URL(response.headers.get('Location'));
                const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

                expect(response.status).toBe(302);
                expect(redirectUrl.origin + redirectUrl.pathname).toBe(expectedEndpoint);
                expect(redirectUrl.searchParams.get('target')).toBe('clash');
                expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe(
                    'https://misub.example/stable-token'
                );
                expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
                expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
                expect(dataSourceUrl.searchParams.has('target')).toBe(false);
                expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
                expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 51');
            } finally {
                logSpy.mockRestore();
            }
        }
    );

    it('returns current fetch traffic header on the first builtin response', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                userInfo: null,
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response('trojan://pass@example.com:443#HK', {
                        status: 200,
                        headers: {
                            'subscription-userinfo':
                                'upload=10; download=20; total=1000; expire=2000',
                        },
                    })
            )
        );

        const waitUntilPromises = [];
        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(
                    'https://misub.example/stable-token?target=clash&refresh=1&builtin=true',
                    {
                        headers: { 'User-Agent': 'ClashMeta' },
                    }
                ),
                env: {},
                waitUntil: (promise) => waitUntilPromises.push(promise),
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text).toContain('proxies:');
            expect(response.headers.get('Subscription-Userinfo')).toBe(
                'upload=10; download=20; total=1000; expire=2000'
            );
            expect(waitUntilPromises.length).toBeGreaterThan(0);
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 51');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('uses the subscription group expiration time in the output traffic header', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                userInfo: null,
            },
        ];
        const profileExpiresAt = '2030-01-02T03:04:05.000Z';
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                profileToken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
            },
            subscriptions,
            profiles: [
                {
                    id: 'profile-a',
                    name: 'Profile A',
                    enabled: true,
                    expiresAt: profileExpiresAt,
                    subscriptions: ['sub-a'],
                    manualNodes: [],
                },
            ],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response('trojan://pass@example.com:443#HK', {
                        status: 200,
                        headers: {
                            'subscription-userinfo':
                                'upload=10; download=20; total=1000; expire=2000',
                        },
                    })
            )
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(
                    'https://misub.example/stable-token/profile-a?target=nodes&refresh=1',
                    {
                        headers: { 'User-Agent': 'ClashMeta' },
                    }
                ),
                env: {},
                waitUntil: vi.fn(),
            });

            expect(response.status).toBe(200);
            expect(response.headers.get('Subscription-Userinfo')).toBe(
                `upload=10; download=20; total=1000; expire=${Math.floor(new Date(profileExpiresAt).getTime() / 1000)}`
            );
        } finally {
            logSpy.mockRestore();
        }
    });

    it('falls back to the merged subscription expiration when the group expiration is not set', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                userInfo: null,
            },
        ];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                profileToken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
            },
            subscriptions,
            profiles: [
                {
                    id: 'profile-a',
                    name: 'Profile A',
                    enabled: true,
                    expiresAt: '',
                    subscriptions: ['sub-a'],
                    manualNodes: [],
                },
            ],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response('trojan://pass@example.com:443#HK', {
                        status: 200,
                        headers: {
                            'subscription-userinfo':
                                'upload=10; download=20; total=1000; expire=2000',
                        },
                    })
            )
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(
                    'https://misub.example/stable-token/profile-a?target=nodes&refresh=1',
                    {
                        headers: { 'User-Agent': 'ClashMeta' },
                    }
                ),
                env: {},
                waitUntil: vi.fn(),
            });

            expect(response.status).toBe(200);
            expect(response.headers.get('Subscription-Userinfo')).toBe(
                'upload=10; download=20; total=1000; expire=2000'
            );
        } finally {
            logSpy.mockRestore();
        }
    });

    it('shows the subscription group expiration in the virtual node list', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                userInfo: { upload: 10, download: 20, total: 1000, expire: 2000 },
            },
        ];
        const profileExpiresAt = '2030-01-02T03:04:05.000Z';
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                profileToken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: true,
            },
            subscriptions,
            profiles: [
                {
                    id: 'profile-a',
                    name: 'Profile A',
                    enabled: true,
                    expiresAt: profileExpiresAt,
                    subscriptions: ['sub-a'],
                    manualNodes: [],
                },
            ],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response('trojan://pass@example.com:443#HK', {
                        status: 200,
                        headers: {
                            'subscription-userinfo':
                                'upload=10; download=20; total=1000; expire=2000',
                        },
                    })
            )
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(
                    'https://misub.example/stable-token/profile-a?target=nodes&refresh=1',
                    {
                        headers: { 'User-Agent': 'ClashMeta' },
                    }
                ),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = decodeURIComponent(await response.text());

            expect(response.status).toBe(200);
            expect(text).toContain('流量剩余 ≫ 970 B');
            expect(text).toContain('到期时间 ≫ 2030-01-02');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('shows the merged source expiration when the subscription group expiration is not set', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://a.example/sub',
                enabled: true,
                userInfo: { upload: 0, download: 0, total: 1000, expire: 1893456000 },
            },
            {
                id: 'sub-b',
                name: 'Airport B',
                url: 'https://b.example/sub',
                enabled: true,
                userInfo: { upload: 0, download: 0, total: 1000, expire: 1924992000 },
            },
        ];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                profileToken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: true,
                mergeExpireStrategy: 'min',
            },
            subscriptions,
            profiles: [
                {
                    id: 'profile-a',
                    name: 'Profile A',
                    enabled: true,
                    expiresAt: '',
                    subscriptions: ['sub-a', 'sub-b'],
                    manualNodes: [],
                },
            ],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async (request) => {
                const requestUrl = typeof request === 'string' ? request : request.url;
                const expire = requestUrl.includes('a.example') ? 1893456000 : 1924992000;
                return new Response(`trojan://pass@${new URL(requestUrl).hostname}:443#HK`, {
                    status: 200,
                    headers: {
                        'subscription-userinfo': `upload=0; download=0; total=1000; expire=${expire}`,
                    },
                });
            })
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(
                    'https://misub.example/stable-token/profile-a?target=nodes&refresh=1',
                    {
                        headers: { 'User-Agent': 'ClashMeta' },
                    }
                ),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = decodeURIComponent(await response.text());

            expect(response.status).toBe(200);
            expect(text).toContain('到期时间 ≫ 2030-01-01');
            expect(text).not.toContain('2031-01-01');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('does not return stale traffic header when current external pull has zero nodes with protective cache disabled', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: false,
                nodeCount: 86,
                userInfo: { upload: 10, download: 20, total: 1000, expire: 2000 },
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('Forbidden', { status: 403 }))
        );

        const waitUntilPromises = [];
        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: (promise) => waitUntilPromises.push(promise),
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text.trim()).toBe('');
            expect(response.headers.get('Subscription-Userinfo')).toBeNull();
            // 订阅组访问是只读链路：不再产生写回任务。
            expect(waitUntilPromises.length).toBe(0);
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 0');

            await Promise.all(waitUntilPromises);

            // 订阅组访问是只读的：失败不会把已存储的节点数/流量清零。
            const [updatedSub] = adapter.store.get('misub_subscriptions_v1');
            expect(updatedSub.nodeCount).toBe(86);
            expect(updatedSub.userInfo).toEqual({
                upload: 10,
                download: 20,
                total: 1000,
                expire: 2000,
            });
        } finally {
            logSpy.mockRestore();
        }
    });

    it('serves disguise content before token validation for unauthenticated browser subscription visits', async () => {
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                disguise: { enabled: true, type: 'notfound' },
            },
            subscriptions: [
                {
                    id: 'sub-a',
                    name: 'Airport A',
                    url: 'https://airport.example/sub',
                    enabled: true,
                },
            ],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/wrong-token?target=nodes', {
                    headers: {
                        'User-Agent':
                            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0 Safari/537.36',
                        Accept: 'text/html',
                    },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();

            expect(response.status).toBe(404);
            expect(response.headers.get('Content-Type')).toContain('text/html');
            expect(text).not.toContain('Invalid Token');
            expect(text).not.toContain('trojan://pass@example.com');
            expect(globalThis.fetch).not.toHaveBeenCalled();
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each(['refresh', 'nocache', 'debug'])(
        'bypasses fresh aggregate cache when %s is present',
        async (paramName) => {
            const subscriptions = [
                {
                    id: 'sub-a',
                    name: 'Airport A',
                    url: 'https://airport.example/sub',
                    enabled: true,
                },
            ];
            const adapter = createStorageAdapter({
                settings: {
                    mytoken: 'stable-token',
                    enableFlagEmoji: false,
                    enableTrafficNode: false,
                },
                subscriptions,
            });
            adapter.store.set('node_cache_token_stable-token', {
                nodes: 'trojan://cached@example.com:443#Cached\n',
                timestamp: Date.now(),
                nodeCount: 1,
                sources: ['Airport A'],
            });
            createAdapter.mockReturnValue(adapter);
            vi.stubGlobal(
                'fetch',
                vi.fn(
                    async () =>
                        new Response('trojan://fresh@example.com:443#Fresh', { status: 200 })
                )
            );

            const logSpy = silenceExpectedRequestLogs();
            try {
                const { handleMisubRequest } =
                    await import('../../functions/modules/subscription/main-handler.js');
                const response = await handleMisubRequest({
                    request: new Request(
                        `https://misub.example/stable-token?target=nodes&${paramName}=1`,
                        {
                            headers: { 'User-Agent': 'ClashMeta' },
                        }
                    ),
                    env: {},
                    waitUntil: vi.fn(),
                });
                const text = await response.text();

                expect(response.status).toBe(200);
                expect(text).toContain('trojan://fresh@example.com:443#');
                expect(text).not.toContain('trojan://cached@example.com:443#');
                expect(globalThis.fetch).toHaveBeenCalledTimes(1);
            } finally {
                logSpy.mockRestore();
            }
        }
    );

    it('serves the preserved aggregate cache when a forced refresh collapses from many nodes to one', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: false,
                userInfo: { upload: 1, download: 2, total: 1000, expire: 2000 },
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: true },
            subscriptions,
        });
        const healthyNodes =
            Array.from(
                { length: 156 },
                (_, index) => `trojan://cached${index}@node${index}.example.com:443#Cached-${index}`
            ).join('\n') + '\n';
        adapter.store.set('node_cache_token_stable-token', {
            nodes: healthyNodes,
            timestamp: Date.now(),
            nodeCount: 156,
            sources: ['Airport A'],
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        'vless://11111111-1111-1111-1111-111111111111@example.com:443#11111111-1111-1111-1111-111111111111',
                        { status: 200 }
                    )
            )
        );

        const logSpy = silenceExpectedRequestLogs();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { handleMisubRequest } =
                await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text.split('\n').filter(Boolean)).toHaveLength(156);
            expect(text).toContain('trojan://cached0@node0.example.com:443#Cached-0');
            expect(text).not.toContain('11111111-1111-1111-1111-111111111111');
            expect(adapter.store.get('node_cache_token_stable-token').nodeCount).toBe(156);
            expect(warnSpy).toHaveBeenCalledWith(
                '[Cache] Refusing to overwrite cache node_cache_token_stable-token after suspicious node-count drop (156 -> 3)'
            );
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('关闭「流量与到期时间节点」时不注入伪节点（即使有流量与到期信息）', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: false,
                userInfo: { upload: 10, download: 20, total: 1000, expire: 1893456000 },
            },
        ];
        const profiles = [
            {
                id: 'p1',
                name: 'Profile',
                enabled: true,
                subscriptions: ['sub-a'],
                expiresAt: '2030-01-01',
                customId: 'p1',
                linkId: 'p1',
            },
        ];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                profileToken: 'profiles',
            },
            subscriptions,
            profiles,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import(
                '../../functions/modules/subscription/main-handler.js'
            );
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();

            expect(text).not.toContain('流量剩余');
            expect(text).not.toContain('到期时间 ≫');
            expect(text).toContain('trojan://pass@example.com:443');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('设置为缺省（undefined）时也按关闭处理，不注入伪节点', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: false,
                userInfo: { upload: 10, download: 20, total: 1000, expire: 1893456000 },
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false },
            subscriptions,
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import(
                '../../functions/modules/subscription/main-handler.js'
            );
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();
            expect(text).not.toContain('流量剩余');
            expect(text).not.toContain('到期时间 ≫');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('开关变化后，旧聚合缓存（含伪节点）不会被继续使用', async () => {
        const subscriptions = [
            {
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true,
                enableNodeCache: false,
            },
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions,
        });
        adapter.store.set('node_cache_token_stable-token', {
            nodes: [
                'trojan://00000000-0000-0000-0000-000000000000@127.0.0.1:443#%E6%B5%81%E9%87%8F%E5%89%A9%E4%BD%99%20%E2%89%AB%20970%20B',
                'trojan://pass@example.com:443#HK',
            ].join('\n'),
            timestamp: Date.now(),
            nodeCount: 2,
            sources: ['Airport A'],
            flags: { trafficNodes: true },
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 }))
        );

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import(
                '../../functions/modules/subscription/main-handler.js'
            );
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes', {
                    headers: { 'User-Agent': 'ClashMeta' },
                }),
                env: {},
                waitUntil: vi.fn(),
            });
            const text = await response.text();

            expect(text).not.toContain('流量剩余');
            // 旧缓存被判定失效后必须重新拉取
            expect(fetch).toHaveBeenCalled();
        } finally {
            logSpy.mockRestore();
        }
    });
});
