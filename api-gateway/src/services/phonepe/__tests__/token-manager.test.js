const { TokenManager } = require('../token-manager');
const { testConfig, fakeResponse } = require('./helpers');

describe('PhonePe TokenManager', () => {
  test('requests a token with client credentials and caches it (O-Bearer source)', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, { access_token: 'tok-1', expires_at: Math.floor(nowMs / 1000) + 900, token_type: 'O-Bearer' })
    );
    const manager = new TokenManager({ config: testConfig(), fetchImpl, now: () => nowMs });

    expect(await manager.getToken()).toBe('tok-1');
    expect(await manager.getToken()).toBe('tok-1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token');
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(options.body);
    expect(params.get('client_id')).toBe('test-client-id');
    expect(params.get('client_secret')).toBe('test-client-secret');
    expect(params.get('client_version')).toBe('1');
    expect(params.get('grant_type')).toBe('client_credentials');
  });

  test('refreshes early within the expiry buffer before the token expires', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse(200, { access_token: 'tok-1', expires_at: Math.floor(nowMs / 1000) + 900 }))
      .mockResolvedValueOnce(fakeResponse(200, { access_token: 'tok-2', expires_at: Math.floor(nowMs / 1000) + 2000 }));
    const manager = new TokenManager({ config: testConfig(), fetchImpl, now: () => nowMs });

    expect(await manager.getToken()).toBe('tok-1');
    // Move to 100 s before expiry: inside the 180 s buffer, so refresh now.
    nowMs += (900 - 100) * 1000;
    expect(await manager.getToken()).toBe('tok-2');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('single-flight: concurrent callers share one token request', async () => {
    const fetchImpl = jest.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve(fakeResponse(200, { access_token: 'tok-shared', expires_at: Math.floor(Date.now() / 1000) + 900 })),
            20
          )
        )
    );
    const manager = new TokenManager({ config: testConfig(), fetchImpl });
    const tokens = await Promise.all([manager.getToken(), manager.getToken(), manager.getToken()]);
    expect(tokens).toEqual(['tok-shared', 'tok-shared', 'tok-shared']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('retries transient failures (503) then succeeds', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse(503, { error: 'unavailable' }))
      .mockResolvedValueOnce(fakeResponse(200, { access_token: 'tok-after-retry', expires_at: Math.floor(Date.now() / 1000) + 900 }));
    const manager = new TokenManager({ config: testConfig(), fetchImpl });
    expect(await manager.getToken()).toBe('tok-after-retry');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('does not retry an auth rejection (401)', async () => {
    const fetchImpl = jest.fn(async () => fakeResponse(401, { error: 'invalid_client' }));
    const manager = new TokenManager({ config: testConfig(), fetchImpl });
    await expect(manager.getToken()).rejects.toMatchObject({ code: 'PHONEPE_VENDOR_AUTH_ERROR' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('fails cleanly when credentials are missing', async () => {
    const config = testConfig({ PHONEPE_CLIENT_ID: '', PHONEPE_CLIENT_SECRET: '' });
    const fetchImpl = jest.fn();
    const manager = new TokenManager({ config, fetchImpl });
    await expect(manager.getToken()).rejects.toMatchObject({ code: 'PHONEPE_NOT_CONFIGURED', httpStatus: 503 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('uses a shared KV cache when a fresh token is already stored', async () => {
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const kvStore = {
      get: jest.fn(async () => JSON.stringify({ token: 'tok-from-redis', expiresAt })),
      set: jest.fn(),
      del: jest.fn()
    };
    const fetchImpl = jest.fn();
    const manager = new TokenManager({ config: testConfig(), fetchImpl, kvStore });
    expect(await manager.getToken()).toBe('tok-from-redis');
    expect(fetchImpl).not.toHaveBeenCalled();

    manager.invalidate();
    expect(kvStore.del).toHaveBeenCalled();
  });

  test('stores a newly fetched token into the shared KV cache with a TTL', async () => {
    const nowMs = 1_700_000_000_000;
    const kvStore = { get: jest.fn(async () => null), set: jest.fn(async () => 'OK'), del: jest.fn() };
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, { access_token: 'tok-new', expires_at: Math.floor(nowMs / 1000) + 900 })
    );
    const manager = new TokenManager({ config: testConfig(), fetchImpl, kvStore, now: () => nowMs });
    expect(await manager.getToken()).toBe('tok-new');
    expect(kvStore.set).toHaveBeenCalledTimes(1);
    const [key, value, ttl] = kvStore.set.mock.calls[0];
    expect(key).toMatch(/^phonepe:oauth-token:sandbox:/);
    expect(JSON.parse(value).token).toBe('tok-new');
    expect(ttl).toBeGreaterThan(0);
  });
});
