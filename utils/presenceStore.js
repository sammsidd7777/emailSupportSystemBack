/**
 * Presence store with optional Redis adapter & key backing.
 * Falls back cleanly to local in-memory presence when REDIS_URL is not configured.
 */

const userSockets = new Map(); // userId -> Set<socketId>
const lastSeenMap = new Map(); // userId -> ISO timestamp
let redisClient = null;
let redisEnabled = false;

async function initRedisIfConfigured(io) {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    return { enabled: false, reason: "REDIS_URL not configured" };
  }

  try {
    const { createClient } = require("redis");
    const { createAdapter } = require("@socket.io/redis-adapter");

    const pubClient = createClient({ url: redisUrl });
    const subClient = pubClient.duplicate();

    pubClient.on("error", (err) => console.error("Redis pub error:", err.message));
    subClient.on("error", (err) => console.error("Redis sub error:", err.message));

    await Promise.all([pubClient.connect(), subClient.connect()]);

    if (io && typeof io.adapter === "function") {
      io.adapter(createAdapter(pubClient, subClient));
    }

    redisClient = pubClient;
    redisEnabled = true;
    console.log("Socket.IO Redis adapter and presence connected.");
    return { enabled: true };
  } catch (err) {
    console.warn("Redis unavailable, using in-memory presence store:", err.message);
    return { enabled: false, reason: err.message };
  }
}

async function markSocketConnected(userId, socketId) {
  const id = String(userId);
  let set = userSockets.get(id);
  const wasOffline = !set || set.size === 0;
  if (!set) {
    set = new Set();
    userSockets.set(id, set);
  }
  set.add(socketId);
  lastSeenMap.set(id, new Date().toISOString());

  if (redisEnabled && redisClient) {
    try {
      await redisClient.sAdd("crm:online_users", id);
      await redisClient.hSet("crm:user_last_seen", id, lastSeenMap.get(id));
    } catch (err) {
      console.error("Redis presence write error:", err.message);
    }
  }

  return { isNewlyOnline: wasOffline, socketCount: set.size };
}

async function markSocketDisconnected(userId, socketId) {
  const id = String(userId);
  const set = userSockets.get(id);
  if (!set) {
    return { isNowOffline: false, socketCount: 0 };
  }
  set.delete(socketId);
  const nowIso = new Date().toISOString();
  lastSeenMap.set(id, nowIso);

  if (set.size === 0) {
    userSockets.delete(id);
    if (redisEnabled && redisClient) {
      try {
        await redisClient.sRem("crm:online_users", id);
        await redisClient.hSet("crm:user_last_seen", id, nowIso);
      } catch (err) {
        console.error("Redis presence remove error:", err.message);
      }
    }
    return { isNowOffline: true, socketCount: 0, lastSeenAt: nowIso };
  }

  return { isNowOffline: false, socketCount: set.size, lastSeenAt: nowIso };
}

function isUserOnline(userId) {
  const set = userSockets.get(String(userId));
  return Boolean(set && set.size > 0);
}

async function getOnlineUserIds() {
  if (redisEnabled && redisClient) {
    try {
      return await redisClient.sMembers("crm:online_users");
    } catch {
      return Array.from(userSockets.keys());
    }
  }
  return Array.from(userSockets.keys());
}

function getLastSeen(userId) {
  return lastSeenMap.get(String(userId)) || null;
}

module.exports = {
  initRedisIfConfigured,
  markSocketConnected,
  markSocketDisconnected,
  isUserOnline,
  getOnlineUserIds,
  getLastSeen,
};
