const mongoose = require("mongoose");
const USER = require("../module/userSchema");
const NOTIFICATION = require("../module/notificationSchema");
const TICKET_TRANSFER_HISTORY = require("../module/ticketTransferHistorySchema");
const { createNotification } = require("./impersonationHelpers");

const isModelReadyOrStubbed = (Model) =>
  mongoose.connection.readyState === 1 ||
  Model.create !== mongoose.Model.create ||
  Model.find !== mongoose.Model.find;

async function recordTicketHistoryEvent({
  ticketId,
  actionType,
  fromAgentId = null,
  toAgentId = null,
  fromRole = null,
  toRole = null,
  performedBy,
  reason = "",
  description = "",
  internalNote = "",
  priorityLevel = null,
  previousStatus = null,
  newStatus = null,
  timestamp = new Date(),
}) {
  try {
    if (!ticketId || !actionType || !performedBy) return null;
    if (!isModelReadyOrStubbed(TICKET_TRANSFER_HISTORY)) return null;

    return await TICKET_TRANSFER_HISTORY.create({
      ticketId,
      actionType,
      fromAgentId: fromAgentId || null,
      toAgentId: toAgentId || null,
      fromRole: fromRole || null,
      toRole: toRole || null,
      performedBy,
      reason: String(reason || "").trim().slice(0, 500),
      description: String(description || "").trim().slice(0, 1500),
      internalNote: String(internalNote || "").trim().slice(0, 1500),
      priorityLevel: priorityLevel || null,
      previousStatus: previousStatus || null,
      newStatus: newStatus || null,
      timestamp,
    });
  } catch (err) {
    console.error("Ticket history log error:", err.message);
    return null;
  }
}

function emitTicketSocketUpdate(io, { event = "ticket:ownership-changed", userIds = [], broadcastToAll = false, payload = {} }) {
  if (!io) return;
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean).map(String)));
  for (const uid of uniqueIds) {
    io.to(`user:${uid}`).emit(event, payload);
    io.to(`user:${uid}`).emit("notification:new", {
      type: event,
      ...payload,
    });
  }
  if (broadcastToAll) {
    io.emit(event, payload);
  }
}

async function notifyAdminsOfTicketEvent({
  type,
  title,
  message,
  actor = null,
  metadata = {},
  io = null,
}) {
  try {
    if (!isModelReadyOrStubbed(USER)) return [];
    const admins = await USER.find({ Role: "admin", Status: { $ne: false } })
      .select("_id")
      .lean();
    if (!admins.length) return [];

    const created = await Promise.all(
      admins.map((admin) =>
        createNotification({
          recipientId: admin._id,
          recipientRole: "admin",
          type,
          title,
          message,
          actorId: actor?._id || null,
          actorName: actor?.Name || actor?.Email || null,
          metadata,
        })
      )
    );

    if (io) {
      for (const admin of admins) {
        io.to(`user:${String(admin._id)}`).emit("notification:new", {
          type,
          title,
          message,
          metadata,
        });
      }
    }
    return created.filter(Boolean);
  } catch (err) {
    console.error("Notify admins error:", err.message);
    return [];
  }
}

async function safeNotifyTicketUser(payload) {
  if (!isModelReadyOrStubbed(NOTIFICATION)) return null;
  return createNotification(payload);
}

module.exports = {
  isModelReadyOrStubbed,
  recordTicketHistoryEvent,
  emitTicketSocketUpdate,
  notifyAdminsOfTicketEvent,
  safeNotifyTicketUser,
};
