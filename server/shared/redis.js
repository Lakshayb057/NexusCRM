const { createClient } = require('redis');
const { createAdapter } = require('@socket.io/redis-adapter');

let redisClient = null;
let pubClient = null;
let subClient = null;
let isConnected = false;

// Fallback in-memory cache if Redis is not configured or temporarily unavailable
const inMemoryCache = new Map();

function initRedis() {
  const redisUrl = process.env.REDIS_URL;

  if (!redisUrl) {
    console.warn('⚠️ [REDIS] No REDIS_URL provided. Operating in in-memory fallback mode.');
    return;
  }

  try {
    const isTls = redisUrl.startsWith('rediss://');
    const clientOptions = {
      url: redisUrl,
      socket: {
        ...(isTls ? { tls: true, rejectUnauthorized: false } : {}),
        reconnectStrategy: (retries) => {
          if (retries >= 3) {
            return false; // Stop retrying, use in-memory fallback
          }
          return 1000;
        }
      }
    };

    redisClient = createClient(clientOptions);

    redisClient.on('error', (err) => {
      console.warn('⚠️ [REDIS Client Error]:', err.message);
      isConnected = false;
    });

    redisClient.on('connect', () => {
      console.log('🔌 [REDIS] Connected successfully to Redis server');
      isConnected = true;
    });

    redisClient.connect().catch((err) => {
      console.warn('⚠️ [REDIS Connection Failure]: Running in in-memory fallback mode.', err.message);
      isConnected = false;
    });
  } catch (err) {
    console.error('❌ [REDIS Initialization Error]:', err.message);
    isConnected = false;
  }
}

async function initRedisSocketAdapter(io) {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.log('ℹ️ [Socket.io] Using standard in-memory adapter (Single instance mode)');
    return;
  }

  try {
    const isTls = redisUrl.startsWith('rediss://');
    const clientOptions = {
      url: redisUrl,
      socket: {
        ...(isTls ? { tls: true, rejectUnauthorized: false } : {}),
        reconnectStrategy: (retries) => {
          if (retries >= 3) {
            return false;
          }
          return 1000;
        }
      }
    };

    pubClient = createClient(clientOptions);
    subClient = pubClient.duplicate();

    pubClient.on('error', (err) => console.warn('⚠️ [Redis PubClient Error]:', err.message));
    subClient.on('error', (err) => console.warn('⚠️ [Redis SubClient Error]:', err.message));

    await Promise.all([pubClient.connect(), subClient.connect()]);
    io.adapter(createAdapter(pubClient, subClient));
    console.log('✅ [Socket.io] Redis cluster adapter attached successfully for real-time scale');
  } catch (err) {
    console.warn('⚠️ [Socket.io Redis Adapter Failed]: Falling back to standard in-memory adapter.', err.message);
  }
}

const REDIS_OP_TIMEOUT_MS = 200;

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Redis op timeout')), ms)),
  ]);
}

async function getCache(key) {
  // L1 in-memory cache (single-instance safe; avoids cross-region Redis RTT on repeated reads)
  const item = inMemoryCache.get(key);
  if (item) {
    if (Date.now() < item.expiry) {
      return item.data;
    }
    inMemoryCache.delete(key);
  }

  if (isConnected && redisClient) {
    try {
      const data = await withTimeout(redisClient.get(key), REDIS_OP_TIMEOUT_MS);
      if (data) {
        const parsed = JSON.parse(data);
        inMemoryCache.set(key, { data: parsed, expiry: Date.now() + 25 * 1000 });
        return parsed;
      }
      return null;
    } catch (err) {
      console.warn(`⚠️ [REDIS getCache Error for ${key}]:`, err.message);
    }
  }

  return null;
}

async function setCache(key, value, ttlSeconds = 60) {
  inMemoryCache.set(key, {
    data: value,
    expiry: Date.now() + (ttlSeconds * 1000)
  });

  if (isConnected && redisClient) {
    redisClient.set(key, JSON.stringify(value), { EX: ttlSeconds }).catch((err) => {
      console.warn(`⚠️ [REDIS setCache Error for ${key}]:`, err.message);
    });
  }
}

async function delCache(patternOrKey) {
  // Always purge L1 immediately
  if (patternOrKey.includes('*')) {
    const prefix = patternOrKey.replace('*', '');
    for (const key of inMemoryCache.keys()) {
      if (key.startsWith(prefix)) inMemoryCache.delete(key);
    }
  } else {
    inMemoryCache.delete(patternOrKey);
  }

  // Non-blocking L2 purge using SCAN (never KEYS *)
  if (isConnected && redisClient) {
    (async () => {
      try {
        if (patternOrKey.includes('*')) {
          let cursor = 0;
          do {
            const reply = await redisClient.scan(cursor, { MATCH: patternOrKey, COUNT: 100 });
            cursor = reply.cursor;
            if (reply.keys && reply.keys.length > 0) {
              await redisClient.del(reply.keys);
            }
          } while (cursor !== 0);
        } else {
          await redisClient.del(patternOrKey);
        }
      } catch (err) {
        console.warn(`⚠️ [REDIS delCache Error for ${patternOrKey}]:`, err.message);
      }
    })();
  }
}

function isRedisConnected() {
  return isConnected;
}

async function invalidateCrmCaches() {
  await Promise.allSettled([
    delCache('crm:stats:*'),
    delCache('crm:contacts_stats:*'),
    delCache('crm:admin_stats:*'),
    delCache('crm:batches:*'),
    delCache('crm:customer360:*'),
    delCache('crm:profile:*'),
  ]);
}

// Auto-initialize on module import
initRedis();

module.exports = {
  redisClient,
  initRedisSocketAdapter,
  getCache,
  setCache,
  delCache,
  isRedisConnected,
  invalidateCrmCaches
};
