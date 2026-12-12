const CHAT_AUDIT_LOG = require("../module/chatAuditLogSchema");
const NOTIFICATION = require("../module/notificationSchema");

const PERMISSIONS = {
  ADMIN_GROUP_READ: "ADMIN_GROUP_READ",
  ADMIN_GROUP_MESSAGE_READ: "ADMIN_GROUP_MESSAGE_READ",
  ADMIN_GROUP_ACTIVITY_READ: "ADMIN_GROUP_ACTIVITY_READ",
  PRIVATE_CHAT_PARTICIPANT_ACCESS: "PRIVATE_CHAT_PARTICIPANT_ACCESS",
};

const ROLE_PERMISSIONS = {
  admin: [
    PERMISSIONS.ADMIN_GROUP_READ,
    PERMISSIONS.ADMIN_GROUP_MESSAGE_READ,
    PERMISSIONS.ADMIN_GROUP_ACTIVITY_READ,
  ],
  supportAgent: [PERMISSIONS.PRIVATE_CHAT_PARTICIPANT_ACCESS],
};

function hasChatPermission(user, permission) {
  if (!user || !user.Role) return false;
  return (ROLE_PERMISSIONS[user.Role] || []).includes(permission);
}

function getParticipantRecord(conversation, userId) {
  if (!conversation || !Array.isArray(conversation.participants) || !userId) {
    return null;
  }
  const target = String(userId);
  return (
    conversation.participants.find((p) => {
      const pid = p.userId?._id || p.userId;
      return String(pid) === target;
    }) || null
  );
}

function canAgentAccessConversation(userId, conversation) {
  if (!userId || !conversation) return false;
  const participant = getParticipantRecord(conversation, userId);
  if (!participant || participant.status !== "ACCEPTED") {
    return false;
  }
  if (conversation.conversationType === "PRIVATE" && conversation.status !== "ACTIVE") {
    return false;
  }
  return true;
}

function canAdminMonitorConversation(adminUser, conversation, isImpersonating = false) {
  if (!adminUser || isImpersonating || adminUser.Role !== "admin") return false;
  if (!conversation) return false;
  // STRICT PRIVACY RULE: Admin has ZERO access to PRIVATE 1-on-1 agent conversations.
  if (conversation.conversationType === "PRIVATE") return false;
  return (
    hasChatPermission(adminUser, PERMISSIONS.ADMIN_GROUP_READ) &&
    ["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)
  );
}

function buildPrivateConversationKey(userIdA, userIdB) {
  return [String(userIdA), String(userIdB)].sort().join(":");
}

async function recordChatAuditLog({
  actor,
  actionType,
  conversationId = null,
  conversationType = null,
  targetUserId = null,
  ticketId = null,
  details = {},
}) {
  if (!actor || !actor._id) return null;
  try {
    return await CHAT_AUDIT_LOG.create({
      ActorId: actor._id,
      ActorName: actor.Name || actor.Email || "Unknown",
      ActorRole: actor.Role || "unknown",
      ActionType: actionType,
      ConversationId: conversationId,
      ConversationType: conversationType,
      TargetUserId: targetUserId,
      TicketId: ticketId,
      Details: details,
      CreatedAt: new Date(),
    });
  } catch (err) {
    console.error("Chat audit log error:", err.message);
    return null;
  }
}

async function createAndEmitChatNotification(
  io,
  {
    recipientId,
    recipientRole = "supportAgent",
    type,
    title,
    message,
    actorId = null,
    actorName = null,
    metadata = {},
  }
) {
  try {
    const doc = await NOTIFICATION.create({
      RecipientId: recipientId,
      RecipientRole: recipientRole,
      Type: type,
      Title: title,
      Message: message,
      ActorId: actorId,
      ActorName: actorName,
      Metadata: metadata,
    });
    if (io && recipientId) {
      io.to(`user:${String(recipientId)}`).emit("notification:new", {
        notification: doc.toObject ? doc.toObject() : doc,
      });
    }
    return doc;
  } catch (err) {
    console.error("Chat notification error:", err.message);
    return null;
  }
}

module.exports = {
  PERMISSIONS,
  hasChatPermission,
  getParticipantRecord,
  canAgentAccessConversation,
  canAdminMonitorConversation,
  buildPrivateConversationKey,
  recordChatAuditLog,
  createAndEmitChatNotification,
};
