/**
 * PhonePe OAuth token manager (client credentials).
 *
 * - Caches the access token in memory and, optionally, in a shared KV store
 *   (for example Redis) so several gateway instances share one token.
 * - Refreshes early: PHONEPE_TOKEN_EXPIRY_BUFFER_SECONDS (default 180 s).
 * - Single-flight: concurrent callers wait for the same refresh request.
 * - Retries only transient failures (network, timeout, 408/429/5xx).
 * - Never logs the token or client secret.
 *
 * Token endpoint contract (Standard Checkout V2):
 *   POST <tokenUrl>  Content-Type: application/x-www-form-urlencoded
 *   client_id, client_version, client_secret, grant_type=client_credentials
 *   Response: { access_token, expires_at } (expires_at is epoch seconds)
 */

const crypto = require('crypto');
const { PhonePeError, CODES } = require('./errors');
const { oauthTokenResponseSchema } = require('./schemas');

const KV_PREFIX = 'phonepe:oauth-token:';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

function parseExpirySeconds(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  // PhonePe returns epoch seconds. Accept milliseconds defensively.
  return parsed > 1e12 ? Math.floor(parsed / 1000) : Math.floor(parsed);
}

class TokenManager {
  /**
   * @param {object} options
   * @param {object} options.config PhonePe config from loadPhonePeConfig
   * @param {Function} [options.fetchImpl] fetch implementation (tests inject a mock)
   * @param {{get: Function, set: Function}} [options.kvStore] optional shared cache
   * @param {Function} [options.now] clock in ms
   * @param {Function} [options.sleep]
   */
  constructor({ config, fetchImpl, kvStore = null, now = () => Date.now(), sleep = defaultSleep }) {
    this.config = config;
    this.fetchImpl = fetchImpl || global.fetch;
    this.kvStore = kvStore;
    this.now = now;
    this.sleep = sleep;
    this.cached = null;
    this.inFlight = null;
  }

  get cacheKey() {
    const idHash = crypto.createHash('sha256').update(`${this.config.clientId}`).digest('hex').slice(0, 12);
    return `${KV_PREFIX}${this.config.environment}:${idHash}`;
  }

  isFresh(entry) {
    if (!entry || !entry.token || !entry.expiresAt) return false;
    const bufferMs = this.config.tokenExpiryBufferSeconds * 1000;
    return entry.expiresAt - bufferMs > this.now();
  }

  invalidate() {
    this.cached = null;
    if (this.kvStore && typeof this.kvStore.del === 'function') {
      Promise.resolve(this.kvStore.del(this.cacheKey)).catch(() => {});
    }
  }

  async _readShared() {
    if (!this.kvStore) return null;
    try {
      const raw = await this.kvStore.get(this.cacheKey);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      return this.isFresh(entry) ? entry : null;
    } catch (error) {
      return null;
    }
  }

  async _writeShared(entry) {
    if (!this.kvStore) return;
    try {
      const ttlSeconds = Math.max(1, Math.floor((entry.expiresAt - this.config.tokenExpiryBufferSeconds * 1000 - this.now()) / 1000));
      await this.kvStore.set(this.cacheKey, JSON.stringify(entry), ttlSeconds);
    } catch (error) {
      // Shared cache is an optimisation only.
    }
  }

  async getToken() {
    if (this.isFresh(this.cached)) return this.cached.token;
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      const shared = await this._readShared();
      if (shared) {
        this.cached = shared;
        return shared.token;
      }
      const entry = await this._fetchToken();
      this.cached = entry;
      await this._writeShared(entry);
      return entry.token;
    })();

    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  async _fetchToken() {
    if (!this.config.tokenUrl) {
      throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe token URL is not configured', { httpStatus: 503 });
    }
    if (!this.config.clientId || !this.config.clientSecret) {
      throw new PhonePeError(CODES.NOT_CONFIGURED, 'PhonePe client credentials are not configured', { httpStatus: 503 });
    }

    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_version: this.config.clientVersion,
      client_secret: this.config.clientSecret,
      grant_type: 'client_credentials'
    }).toString();

    const maxAttempts = this.config.maxRetries + 1;
    let lastError = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
      try {
        const response = await this.fetchImpl(this.config.tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body,
          signal: controller.signal
        });
        clearTimeout(timer);

        const text = await response.text();
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch (error) {
          json = null;
        }

        if (!response.ok) {
          const transient = isTransientStatus(response.status);
          lastError = new PhonePeError(
            response.status === 401 ? CODES.VENDOR_AUTH_ERROR : CODES.HTTP_ERROR,
            `PhonePe OAuth token request failed with status ${response.status}`,
            {
              httpStatus: response.status === 401 ? 502 : 503,
              retryable: transient,
              vendorStatus: response.status,
              vendorCode: json && (json.code || json.error)
            }
          );
          if (transient && attempt < maxAttempts - 1) {
            await this.sleep(this.config.retryBaseDelayMs * 2 ** attempt);
            continue;
          }
          throw lastError;
        }

        const parsed = oauthTokenResponseSchema.safeParse(json);
        if (!parsed.success) {
          throw new PhonePeError(CODES.BAD_RESPONSE, 'PhonePe OAuth response is missing access_token', {
            httpStatus: 502
          });
        }

        const data = parsed.data;
        let expiresAtSeconds = parseExpirySeconds(data.expires_at);
        if (!expiresAtSeconds) {
          const expiresIn = parseExpirySeconds(data.expires_in);
          expiresAtSeconds = expiresIn
            ? Math.floor(this.now() / 1000) + expiresIn
            : Math.floor(this.now() / 1000) + 300;
        }

        return {
          token: data.access_token,
          expiresAt: expiresAtSeconds * 1000,
          environment: this.config.environment
        };
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof PhonePeError) {
          if (error.retryable && attempt < maxAttempts - 1) {
            await this.sleep(this.config.retryBaseDelayMs * 2 ** attempt);
            continue;
          }
          throw error;
        }
        const aborted = error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
        lastError = new PhonePeError(
          aborted ? CODES.TIMEOUT : CODES.NETWORK_ERROR,
          aborted ? 'PhonePe OAuth token request timed out' : 'PhonePe OAuth token request failed (network)',
          { httpStatus: aborted ? 504 : 503, retryable: true }
        );
        if (attempt < maxAttempts - 1) {
          await this.sleep(this.config.retryBaseDelayMs * 2 ** attempt);
          continue;
        }
        throw lastError;
      }
    }

    throw lastError || new PhonePeError(CODES.NETWORK_ERROR, 'PhonePe OAuth token request failed', { httpStatus: 503 });
  }
}

module.exports = { TokenManager, parseExpirySeconds, isTransientStatus };
