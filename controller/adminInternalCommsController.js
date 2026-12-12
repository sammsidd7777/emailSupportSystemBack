const mongoose = require("mongoose");
const CONVERSATION = require("../module/conversationSchema");
const CHAT_MESSAGE = require("../module/chatMessageSchema");
const CHAT_AUDIT_LOG = require("../module/chatAuditLogSchema");
const AppError = require("../utils/AppError");
const {
  canAdminMonitorConversation,
  recordChatAuditLog,
} = require("../utils/chatPermissions");
const { sanitizeText } = require("../middleware/chatMiddleware");

const USER_PUBLIC_FIELDS = "Name Email Role AgentRole Avatar Status";

// 1. Admin: List all Group Chats & Ticket Collaboration Groups (STRICTLY NEVER PRIVATE chats)
const listMonitoredGroups = async (req, res, next) => {
  try {
    const q = sanitizeText(req.query.q || "", 120);
    const typeFilter = sanitizeText(req.query.type || "", 30).toUpperCase();

    const allowedTypes = ["GROUP", "TICKET_COLLABORATION"];
    const query = {
      conversationType: allowedTypes.includes(typeFilter)
        ? typeFilter
        : { $in: allowedTypes },
    };

    if (q) {
      query.$or = [
        { name: { $regex: q, $options: "i" } },
        { description: { $regex: q, $options: "i" } },
      ];
    }

    const groups = await CONVERSATION.find(query)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo")
      .sort({ "lastMessage.createdAt": -1, updatedAt: -1 })
      .lean();

    const groupIds = groups.map((g) => g._id);
    const msgCounts = await CHAT_MESSAGE.aggregate([
      { $match: { conversationId: { $in: groupIds }, deletedAt: null } },
      { $group: { _id: "$conversationId", count: { $sum: 1 } } },
    ]);
    const countMap = new Map(msgCounts.map((r) => [String(r._id), r.count]));

    const enriched = groups.map((g) => ({
      ...g,
      messageCount: countMap.get(String(g._id)) || 0,
      acceptedCount: (g.participants || []).filter((p) => p.status === "ACCEPTED").length,
      pendingCount: (g.participants || []).filter((p) => p.status === "PENDING").length,
    }));

    if (q) {
      await recordChatAuditLog({
        actor: req.user,
        actionType: "ADMIN_GROUP_SEARCHED",
        details: { query: q, resultsCount: enriched.length },
      });
    }

    return res.status(200).json({
      success: true,
      groups: enriched,
    });
  } catch (error) {
    return next(error);
  }
};

// 2. Admin: Get single Group details, participants, shared files (blocks PRIVATE chats)
const getMonitoredGroupDetails = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo createdAt updatedAt")
      .lean();

    if (!conversation) {
      return next(new AppError("Group conversation not found.", 404));
    }

    if (conversation.conversationType === "PRIVATE") {
      await recordChatAuditLog({
        actor: req.user,
        actionType: "PRIVATE_ACCESS_DENIED",
        conversationId: conversation._id,
        conversationType: "PRIVATE",
        details: { endpoint: "getMonitoredGroupDetails" },
      });
      return next(
        new AppError(
          "Access denied. Private 1-on-1 agent chats are strictly confidential and cannot be monitored by Admin.",
          403
        )
      );
    }

    if (
      !canAdminMonitorConversation(
        req.user,
        conversation,
        Boolean(req.impersonation?.isImpersonating)
      )
    ) {
      return next(new AppError("Forbidden.", 403));
    }

    const attachmentMessages = await CHAT_MESSAGE.find({
      conversationId: conversation._id,
      deletedAt: null,
      "attachments.0": { $exists: true },
    })
      .select("attachments senderId createdAt")
      .populate("senderId", "Name Email")
      .sort({ createdAt: -1 })
      .lean();

    const sharedFiles = [];
    for (const msg of attachmentMessages) {
      for (const att of msg.attachments || []) {
        sharedFiles.push({
          ...att,
          messageId: msg._id,
          senderName: msg.senderId?.Name || "Agent",
          sharedAt: msg.createdAt,
        });
      }
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "ADMIN_GROUP_VIEWED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      ticketId: conversation.relatedTicket?._id || null,
      details: { groupName: conversation.name },
    });

    return res.status(200).json({
      success: true,
      group: conversation,
      sharedFiles,
      readOnlyMonitoring: true,
    });
  } catch (error) {
    return next(error);
  }
};

// 3. Admin: Read full message history & search messages inside Group / Ticket Collaboration
const getMonitoredGroupMessages = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    const q = sanitizeText(req.query.q || "", 120);

    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId).lean();
    if (!conversation) {
      return next(new AppError("Group conversation not found.", 404));
    }

    if (conversation.conversationType === "PRIVATE") {
      await recordChatAuditLog({
        actor: req.user,
        actionType: "PRIVATE_ACCESS_DENIED",
        conversationId: conversation._id,
        conversationType: "PRIVATE",
        details: { endpoint: "getMonitoredGroupMessages" },
      });
      return next(
        new AppError(
          "Access denied. Private 1-on-1 agent messages cannot be viewed by Admin.",
          403
        )
      );
    }

    if (
      !canAdminMonitorConversation(
        req.user,
        conversation,
        Boolean(req.impersonation?.isImpersonating)
      )
    ) {
      return next(new AppError("Forbidden.", 403));
    }

    const filter = { conversationId: conversation._id };
    if (q) {
      filter.content = { $regex: q, $options: "i" };
      filter.deletedAt = null;
    }

    const messages = await CHAT_MESSAGE.find(filter)
      .populate("senderId", USER_PUBLIC_FIELDS)
      .populate({
        path: "replyTo",
        select: "content messageType senderId deletedAt",
        populate: { path: "senderId", select: "Name" },
      })
      .sort({ createdAt: 1 })
      .limit(250)
      .lean();

    await recordChatAuditLog({
      actor: req.user,
      actionType: "ADMIN_GROUP_MESSAGES_READ",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      details: { query: q || null, count: messages.length },
    });

    return res.status(200).json({
      success: true,
      messages,
      readOnlyMonitoring: true,
    });
  } catch (error) {
    return next(error);
  }
};

// 4. Admin: Search across Group messages (NEVER returns PRIVATE chat messages)
const searchMonitoredGroupMessages = async (req, res, next) => {
  try {
    const q = sanitizeText(req.query.q || "", 120);
    if (!q) {
      return res.status(200).json({ success: true, results: [] });
    }

    const groupConvs = await CONVERSATION.find({
      conversationType: { $in: ["GROUP", "TICKET_COLLABORATION"] },
    })
      .select("_id name conversationType")
      .lean();

    const groupIds = groupConvs.map((g) => g._id);
    const messages = await CHAT_MESSAGE.find({
      conversationId: { $in: groupIds },
      deletedAt: null,
      content: { $regex: q, $options: "i" },
    })
      .populate("senderId", USER_PUBLIC_FIELDS)
      .populate("conversationId", "name conversationType")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    await recordChatAuditLog({
      actor: req.user,
      actionType: "ADMIN_GROUP_SEARCHED",
      details: { messageQuery: q, resultsCount: messages.length },
    });

    return res.status(200).json({
      success: true,
      results: messages,
    });
  } catch (error) {
    return next(error);
  }
};

// 5. Admin: View Group Activity & Monitoring Audit Logs (never exposes PRIVATE metadata)
const getGroupActivityLogs = async (req, res, next) => {
  try {
    const { conversationId, actionType } = req.query;
    const filter = {
      $or: [
        { ConversationType: { $in: ["GROUP", "TICKET_COLLABORATION", null] } },
        { ActionType: "PRIVATE_ACCESS_DENIED" },
      ],
      ActionType: {
        $in: [
          "GROUP_CREATED",
          "GROUP_UPDATED",
          "GROUP_MEMBER_ADDED",
          "GROUP_MEMBER_REMOVED",
          "GROUP_MEMBER_JOINED",
          "GROUP_MEMBER_LEFT",
          "INVITATION_ACCEPTED",
          "INVITATION_REJECTED",
          "TICKET_COLLAB_STARTED",
          "ADMIN_GROUP_VIEWED",
          "ADMIN_GROUP_MESSAGES_READ",
          "ADMIN_GROUP_SEARCHED",
          "ADMIN_GROUP_ACTIVITY_VIEWED",
          "PRIVATE_ACCESS_DENIED",
          "CALL_STARTED",
          "CALL_ENDED",
        ],
      },
    };

    if (conversationId && mongoose.Types.ObjectId.isValid(conversationId)) {
      const conv = await CONVERSATION.findById(conversationId).select("conversationType").lean();
      if (conv?.conversationType === "PRIVATE") {
        await recordChatAuditLog({
          actor: req.user,
          actionType: "PRIVATE_ACCESS_DENIED",
          conversationId,
          conversationType: "PRIVATE",
          details: { endpoint: "getGroupActivityLogs" },
        });
        return next(
          new AppError("Private conversation logs cannot be accessed by Admin.", 403)
        );
      }
      filter.ConversationId = new mongoose.Types.ObjectId(conversationId);
    }

    if (actionType) {
      filter.ActionType = sanitizeText(actionType, 60);
    }

    const logs = await CHAT_AUDIT_LOG.find(filter)
      .populate("TargetUserId", "Name Email")
      .populate("TicketId", "TicketNumber Subject")
      .sort({ CreatedAt: -1 })
      .limit(100)
      .lean();

    await recordChatAuditLog({
      actor: req.user,
      actionType: "ADMIN_GROUP_ACTIVITY_VIEWED",
      conversationId:
        conversationId && mongoose.Types.ObjectId.isValid(conversationId)
          ? conversationId
          : null,
      details: { count: logs.length },
    });

    return res.status(200).json({
      success: true,
      logs,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  listMonitoredGroups,
  getMonitoredGroupDetails,
  getMonitoredGroupMessages,
  searchMonitoredGroupMessages,
  getGroupActivityLogs,
};
