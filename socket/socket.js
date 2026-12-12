const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const cookie = require("cookie");
const mongoose = require("mongoose");
const USER = require("../module/userSchema");
const CONVERSATION = require("../module/conversationSchema");
const CHAT_MESSAGE = require("../module/chatMessageSchema");
const CALL_SESSION = require("../module/callSessionSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const { sanitizeUser, hashToken, IMPERSONATION_COOKIE_NAME } = require("../utils/impersonationHelpers");
const {
  canAgentAccessConversation,
  canAdminMonitorConversation,
  recordChatAuditLog,
} = require("../utils/chatPermissions");
const {
  initRedisIfConfigured,
  markSocketConnected,
  markSocketDisconnected,
  getOnlineUserIds,
} = require("../utils/presenceStore");
const { createMessageRecord } = require("../controller/internalChatController");

function parseCookiesFromHeader(cookieHeader = "") {
  if (!cookieHeader) return {};
  if (typeof cookie?.parse === "function") {
    return cookie.parse(cookieHeader);
  }
  return Object.fromEntries(
    cookieHeader.split(";").map((part) => {
      const idx = part.indexOf("=");
      if (idx === -1) return ["", ""];
      return [part.slice(0, idx).trim(), decodeURIComponent(part.slice(idx + 1).trim())];
    })
  );
}

async function resolveSocketAuth(socket) {
  const cookies = parseCookiesFromHeader(socket.handshake.headers?.cookie || "");
  const token = cookies.token || cookies.jwt || socket.handshake.auth?.token;

  if (!token) {
    throw new Error("Authentication required");
  }

  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  const primaryUser = await USER.findById(decoded.id);
  if (!primaryUser || primaryUser.Status === false) {
    throw new Error("User not found or inactive");
  }

  let effectiveUser = sanitizeUser(primaryUser);
  let isImpersonating = false;

  const impToken = cookies[IMPERSONATION_COOKIE_NAME];
  if (impToken && primaryUser.Role === "admin") {
    try {
      const impDecoded = jwt.verify(impToken, process.env.JWT_SECRET);
      const session = await IMPERSONATION_SESSION.findById(impDecoded.sid);
      if (
        impDecoded.type === "impersonation" &&
        String(impDecoded.adminId) === String(primaryUser._id) &&
        session &&
        session.Status === "active" &&
        session.TokenHash === hashToken(impDecoded.jti) &&
        new Date(session.ExpiresAt).getTime() > Date.now()
      ) {
        const agent = await USER.findById(session.AgentId);
        if (agent && agent.Role === "supportAgent" && agent.Status !== false) {
          effectiveUser = sanitizeUser(agent);
          isImpersonating = true;
        }
      }
    } catch {
      // Ignore expired impersonation token in socket auth
    }
  }

  return { user: effectiveUser, isImpersonating };
}

async function initSocketServer(httpServer, allowedOrigins = new Set()) {
  const io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (
          !origin ||
          allowedOrigins.has(origin) ||
          /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
        ) {
          return callback(null, true);
        }
        return callback(new Error("Socket CORS blocked"));
      },
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  await initRedisIfConfigured(io);

  io.use(async (socket, next) => {
    try {
      const { user, isImpersonating } = await resolveSocketAuth(socket);
      socket.user = user;
      socket.isImpersonating = isImpersonating;
      return next();
    } catch (err) {
      return next(new Error(err.message || "Unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const userId = String(socket.user._id);
    const activeCallRooms = new Set();

    socket.join(`user:${userId}`);
    const roleLower = String(socket.user.Role || "").toLowerCase();
    const agentRoleLower = String(socket.user.AgentRole || "").toLowerCase();
    if (
      (roleLower === "admin" || roleLower === "tl" || agentRoleLower === "tl") &&
      !socket.isImpersonating
    ) {
      socket.join("admin:attendance");
    }

    // Join specific conversation room with strict access check
    socket.on("conversation:join", async ({ conversationId } = {}, cb) => {
      try {
        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
          return cb?.({ ok: false, error: "Invalid conversation ID" });
        }
        const conv = await CONVERSATION.findById(conversationId).lean();
        if (!conv) return cb?.({ ok: false, error: "Conversation not found" });

        if (socket.user.Role === "admin" && !socket.isImpersonating) {
          if (!canAdminMonitorConversation(socket.user, conv, false)) {
            await recordChatAuditLog({
              actor: socket.user,
              actionType: "PRIVATE_ACCESS_DENIED",
              conversationId: conv._id,
              conversationType: conv.conversationType,
              details: { socketEvent: "conversation:join" },
            });
            return cb?.({ ok: false, error: "Admin cannot join private conversations" });
          }
          socket.join(`conv:${String(conv._id)}`);
          return cb?.({ ok: true });
        }

        if (conv.conversationType === "PRIVATE" && socket.isImpersonating) {
          return cb?.({ ok: false, error: "Private conversations blocked during impersonation" });
        }

        if (!canAgentAccessConversation(socket.user._id, conv)) {
          return cb?.({ ok: false, error: "Access denied" });
        }

        socket.join(`conv:${String(conv._id)}`);
        return cb?.({ ok: true });
      } catch (err) {
        return cb?.({ ok: false, error: err.message });
      }
    });

    // Send chat message over Socket.IO (persisted to MongoDB)
    socket.on("chat:send-message", async (payload = {}, cb) => {
      try {
        if (socket.user.Role !== "supportAgent") {
          return cb?.({ ok: false, error: "Only support agents can send chat messages" });
        }

        const { conversationId, messageType, content, attachments, replyTo, clientMessageId } =
          payload;

        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
          return cb?.({ ok: false, error: "Invalid conversation ID" });
        }

        const existingConv = await CONVERSATION.findById(conversationId).lean();
        if (existingConv?.conversationType === "PRIVATE" && socket.isImpersonating) {
          return cb?.({ ok: false, error: "Private chats disabled during impersonation" });
        }

        socket.join(`conv:${String(conversationId)}`);

        const result = await createMessageRecord({
          conversationId,
          sender: socket.user,
          messageType,
          content,
          attachments,
          replyTo,
          clientMessageId,
          io,
        });

        return cb?.({ ok: true, message: result.message, isDuplicate: result.isDuplicate });
      } catch (err) {
        return cb?.({ ok: false, error: err.message || "Failed to send message" });
      }
    });

    // Mark message delivered
    socket.on("chat:message-delivered", async ({ conversationId, messageId } = {}) => {
      try {
        if (
          !conversationId ||
          !messageId ||
          !mongoose.Types.ObjectId.isValid(conversationId) ||
          !mongoose.Types.ObjectId.isValid(messageId)
        ) {
          return;
        }
        const conv = await CONVERSATION.findById(conversationId).lean();
        if (!canAgentAccessConversation(socket.user._id, conv)) return;

        const now = new Date();
        await CHAT_MESSAGE.updateOne(
          {
            _id: messageId,
            conversationId,
            "deliveredTo.userId": { $ne: socket.user._id },
          },
          { $push: { deliveredTo: { userId: socket.user._id, deliveredAt: now } } }
        );

        socket.to(`conv:${String(conversationId)}`).emit("chat:message-delivered", {
          conversationId,
          messageId,
          userId,
          deliveredAt: now.toISOString(),
        });
      } catch {
        /* ignore delivery ack errors */
      }
    });

    // Mark messages read via Socket.IO
    socket.on("chat:message-read", async ({ conversationId } = {}) => {
      try {
        if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) return;
        const conv = await CONVERSATION.findById(conversationId).lean();
        if (conv?.conversationType === "PRIVATE" && socket.isImpersonating) return;
        if (!canAgentAccessConversation(socket.user._id, conv)) return;

        const now = new Date();
        const unread = await CHAT_MESSAGE.find({
          conversationId,
          deletedAt: null,
          senderId: { $ne: socket.user._id },
          "readBy.userId": { $ne: socket.user._id },
        })
          .select("_id")
          .lean();

        if (!unread.length) return;
        const ids = unread.map((m) => m._id);

        await CHAT_MESSAGE.updateMany(
          { _id: { $in: ids } },
          { $push: { readBy: { userId: socket.user._id, readAt: now } } }
        );

        io.to(`conv:${String(conversationId)}`).emit("chat:message-read", {
          conversationId: String(conversationId),
          readerId: userId,
          readerName: socket.user.Name,
          messageIds: ids,
          readAt: now.toISOString(),
        });
      } catch {
        /* ignore read receipt errors */
      }
    });

    // Typing indicators
    socket.on("chat:typing", async ({ conversationId } = {}) => {
      if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) return;
      if (socket.user.Role !== "supportAgent") return;
      const conv = await CONVERSATION.findById(conversationId).lean();
      if (!canAgentAccessConversation(socket.user._id, conv)) return;
      socket.to(`conv:${String(conversationId)}`).emit("chat:typing", {
        conversationId: String(conversationId),
        userId,
        userName: socket.user.Name,
      });
    });

    socket.on("chat:stop-typing", async ({ conversationId } = {}) => {
      if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) return;
      if (socket.user.Role !== "supportAgent") return;
      const conv = await CONVERSATION.findById(conversationId).lean();
      if (!canAgentAccessConversation(socket.user._id, conv)) return;
      socket.to(`conv:${String(conversationId)}`).emit("chat:stop-typing", {
        conversationId: String(conversationId),
        userId,
      });
    });

    // ---------------- WebRTC Call Signaling ----------------

    socket.on("call:join", async ({ callId } = {}, cb) => {
      try {
        if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
          return cb?.({ ok: false, error: "Invalid call ID" });
        }
        const session = await CALL_SESSION.findById(callId);
        if (!session || ["ENDED", "REJECTED", "MISSED"].includes(session.status)) {
          return cb?.({ ok: false, error: "Call has already ended" });
        }

        const conv = await CONVERSATION.findById(session.conversationId).lean();
        if (conv?.conversationType === "PRIVATE" && socket.isImpersonating) {
          return cb?.({ ok: false, error: "Forbidden during impersonation" });
        }
        if (!canAgentAccessConversation(socket.user._id, conv)) {
          return cb?.({ ok: false, error: "Unauthorized to join this call" });
        }

        const now = new Date();
        let part = session.participants.find((p) => String(p.userId) === userId);
        if (!part) {
          session.participants.push({ userId: socket.user._id, status: "JOINED", joinedAt: now });
        } else {
          part.status = "JOINED";
          part.joinedAt = part.joinedAt || now;
        }
        session.status = "ACTIVE";
        session.startedAt = session.startedAt || now;
        await session.save();

        const room = `call:${String(session._id)}`;
        const socketsInRoom = await io.in(room).fetchSockets();
        const existingPeers = socketsInRoom
          .filter((s) => String(s.user?._id) !== userId)
          .map((s) => ({
            userId: String(s.user._id),
            Name: s.user.Name,
            Avatar: s.user.Avatar || null,
          }));

        socket.join(room);
        activeCallRooms.add(String(session._id));

        socket.to(room).emit("call:participant-joined", {
          callId: String(session._id),
          conversationId: String(session.conversationId),
          user: {
            _id: socket.user._id,
            userId,
            Name: socket.user.Name,
            Avatar: socket.user.Avatar || null,
          },
        });

        await recordChatAuditLog({
          actor: socket.user,
          actionType: "CALL_JOINED",
          conversationId: session.conversationId,
          conversationType: conv?.conversationType || null,
          details: { callId: session._id },
        });

        return cb?.({ ok: true, peers: existingPeers, callSession: session });
      } catch (err) {
        return cb?.({ ok: false, error: err.message });
      }
    });

    socket.on("call:offer", ({ callId, toUserId, offer, callType } = {}) => {
      if (!callId || !toUserId || !offer) return;
      if (!socket.rooms.has(`call:${String(callId)}`)) return;
      io.to(`user:${String(toUserId)}`).emit("call:offer", {
        callId: String(callId),
        fromUserId: userId,
        fromUser: {
          _id: socket.user._id,
          Name: socket.user.Name,
          Avatar: socket.user.Avatar || null,
        },
        offer,
        callType,
      });
    });

    socket.on("call:answer", ({ callId, toUserId, answer } = {}) => {
      if (!callId || !toUserId || !answer) return;
      if (!socket.rooms.has(`call:${String(callId)}`)) return;
      io.to(`user:${String(toUserId)}`).emit("call:answer", {
        callId: String(callId),
        fromUserId: userId,
        answer,
      });
    });

    socket.on("call:ice-candidate", ({ callId, toUserId, candidate } = {}) => {
      if (!callId || !toUserId || !candidate) return;
      if (!socket.rooms.has(`call:${String(callId)}`)) return;
      io.to(`user:${String(toUserId)}`).emit("call:ice-candidate", {
        callId: String(callId),
        fromUserId: userId,
        candidate,
      });
    });

    socket.on("call:media-state", ({ callId, audioEnabled, videoEnabled, screenSharing } = {}) => {
      if (!callId || !socket.rooms.has(`call:${String(callId)}`)) return;
      socket.to(`call:${String(callId)}`).emit("call:media-state", {
        callId: String(callId),
        userId,
        audioEnabled: Boolean(audioEnabled),
        videoEnabled: Boolean(videoEnabled),
        screenSharing: Boolean(screenSharing),
      });
    });

    socket.on("call:reject", async ({ callId } = {}) => {
      if (!callId || !mongoose.Types.ObjectId.isValid(callId)) return;
      try {
        const session = await CALL_SESSION.findById(callId);
        if (!session) return;
        const conv = await CONVERSATION.findById(session.conversationId).lean();
        if (!canAgentAccessConversation(socket.user._id, conv)) return;

        const now = new Date();
        const part = session.participants.find((p) => String(p.userId) === userId);
        if (part) {
          part.status = "DECLINED";
          part.leftAt = now;
        }

        if (!session.isGroupCall) {
          session.status = "REJECTED";
          session.endedAt = now;
          await session.save();
          io.to(`user:${String(session.initiatedBy)}`).emit("call:rejected", {
            callId: String(session._id),
            rejectedBy: { _id: userId, Name: socket.user.Name },
          });
          io.to(`conv:${String(session.conversationId)}`).emit("call:ended", {
            callId: String(session._id),
            status: "REJECTED",
            endedBy: userId,
          });
        } else {
          await session.save();
          io.to(`call:${String(session._id)}`).emit("call:participant-declined", {
            callId: String(session._id),
            userId,
          });
        }

        await recordChatAuditLog({
          actor: socket.user,
          actionType: "CALL_REJECTED",
          conversationId: session.conversationId,
          conversationType: conv?.conversationType || null,
          details: { callId: session._id },
        });
      } catch {
        /* ignore */
      }
    });

    socket.on("call:leave", async ({ callId } = {}) => {
      if (!callId) return;
      const room = `call:${String(callId)}`;
      socket.leave(room);
      activeCallRooms.delete(String(callId));
      socket.to(room).emit("call:participant-left", {
        callId: String(callId),
        userId,
      });
    });

    socket.on("disconnect", async () => {
      for (const callId of activeCallRooms) {
        socket.to(`call:${callId}`).emit("call:participant-left", {
          callId,
          userId,
          disconnected: true,
        });
      }
      activeCallRooms.clear();

      const { isNowOffline, lastSeenAt } = await markSocketDisconnected(userId, socket.id);
      if (isNowOffline) {
        const onlineAfter = await getOnlineUserIds();
        io.emit("user:offline", {
          userId,
          Name: socket.user.Name,
          isOnline: false,
          lastSeenAt,
        });
        io.emit("user:presence-update", {
          userId,
          isOnline: false,
          lastSeenAt,
          onlineUserIds: onlineAfter,
        });
      }
    });

    // Complete async room subscriptions & presence announcement after handlers are registered
    (async () => {
      try {
        const { isNewlyOnline } = await markSocketConnected(userId, socket.id);

        if (socket.user.Role === "supportAgent") {
          const query = {
            participants: {
              $elemMatch: { userId: socket.user._id, status: "ACCEPTED" },
            },
            $or: [
              { conversationType: { $ne: "PRIVATE" } },
              { conversationType: "PRIVATE", status: "ACTIVE" },
            ],
          };
          if (socket.isImpersonating) {
            query.conversationType = { $ne: "PRIVATE" };
          }
          const convs = await CONVERSATION.find(query).select("_id").lean();
          for (const c of convs) {
            socket.join(`conv:${String(c._id)}`);
          }
        }

        const onlineIds = await getOnlineUserIds();
        socket.emit("user:presence-update", { onlineUserIds: onlineIds });

        if (isNewlyOnline) {
          const payload = {
            userId,
            Name: socket.user.Name,
            Role: socket.user.Role,
            isOnline: true,
            timestamp: new Date().toISOString(),
          };
          socket.broadcast.emit("user:online", payload);
          socket.broadcast.emit("user:presence-update", {
            userId,
            isOnline: true,
            onlineUserIds: onlineIds,
          });
        }
      } catch (err) {
        console.error("Socket async init error:", err.message);
      }
    })();
  });

  return io;
}

module.exports = { initSocketServer };
