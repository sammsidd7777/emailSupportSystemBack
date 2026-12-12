const mongoose = require("mongoose");
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const CONVERSATION = require("../module/conversationSchema");
const CHAT_MESSAGE = require("../module/chatMessageSchema");
const CHAT_INVITATION = require("../module/chatInvitationSchema");
const CALL_SESSION = require("../module/callSessionSchema");
const AppError = require("../utils/AppError");
const {
  getParticipantRecord,
  canAgentAccessConversation,
  buildPrivateConversationKey,
  recordChatAuditLog,
  createAndEmitChatNotification,
} = require("../utils/chatPermissions");
const { sanitizeText, validateAttachments } = require("../middleware/chatMiddleware");
const { isUserOnline, getLastSeen } = require("../utils/presenceStore");

const USER_PUBLIC_FIELDS = "Name Email Role AgentRole Avatar Status";

function getIo(req) {
  return req.app?.get("io") || null;
}

function assertDirectAccessForPrivate(req, conversation) {
  if (
    conversation?.conversationType === "PRIVATE" &&
    req.impersonation?.isImpersonating
  ) {
    return false;
  }
  return true;
}

function formatUserWithPresence(user) {
  if (!user) return null;
  const plain = typeof user.toObject === "function" ? user.toObject() : user;
  const id = String(plain._id);
  return {
    _id: plain._id,
    agentId: `AGT-${id.slice(-6).toUpperCase()}`,
    Name: plain.Name,
    Email: plain.Email,
    Role: plain.Role,
    AgentRole: plain.AgentRole,
    Avatar: plain.Avatar || null,
    Status: plain.Status,
    isOnline: isUserOnline(id),
    lastSeenAt: getLastSeen(id),
  };
}

async function computeUnreadCount(conversation, userId) {
  const participant = getParticipantRecord(conversation, userId);
  if (!participant || participant.status !== "ACCEPTED") return 0;

  const filter = {
    conversationId: conversation._id,
    deletedAt: null,
    senderId: { $ne: userId },
    "readBy.userId": { $ne: userId },
  };
  if (participant.historyVisibleFrom) {
    filter.createdAt = { $gte: participant.historyVisibleFrom };
  }

  return CHAT_MESSAGE.countDocuments(filter);
}

async function serializeConversationForAgent(convDoc, currentUserId) {
  const plain =
    typeof convDoc.toObject === "function" ? convDoc.toObject() : { ...convDoc };
  const unreadCount = await computeUnreadCount(plain, currentUserId);

  const participants = (plain.participants || []).map((p) => {
    const u = p.userId && typeof p.userId === "object" ? formatUserWithPresence(p.userId) : null;
    return {
      ...p,
      user: u,
      userId: u ? u._id : p.userId,
    };
  });

  return {
    ...plain,
    participants,
    unreadCount,
  };
}

// 1. Search / List full directory of registered active support agents (by Name, Email, or Agent ID)
const searchAgents = async (req, res, next) => {
  try {
    const q = sanitizeText(req.query.q || "", 100);
    const currentId = req.user._id;

    const filter = {
      _id: { $ne: currentId },
      Role: "supportAgent",
      Status: { $ne: false },
    };

    const agents = await USER.find(filter)
      .select(USER_PUBLIC_FIELDS)
      .sort({ Name: 1 })
      .limit(200)
      .lean();

    let formatted = agents.map((agent) => formatUserWithPresence(agent));
    if (q) {
      const needle = q.toLowerCase();
      formatted = formatted.filter(
        (agent) =>
          String(agent.Name || "").toLowerCase().includes(needle) ||
          String(agent.Email || "").toLowerCase().includes(needle) ||
          String(agent._id || "").toLowerCase().includes(needle) ||
          String(agent.agentId || "").toLowerCase().includes(needle)
      );
    }

    return res.status(200).json({
      success: true,
      agents: formatted,
    });
  } catch (error) {
    return next(error);
  }
};

// 2. Get online agents
const getOnlineAgents = async (req, res, next) => {
  try {
    const agents = await USER.find({
      _id: { $ne: req.user._id },
      Role: "supportAgent",
      Status: { $ne: false },
    })
      .select(USER_PUBLIC_FIELDS)
      .sort({ Name: 1 })
      .lean();

    const formatted = agents
      .map((a) => formatUserWithPresence(a))
      .filter((a) => a.isOnline);

    return res.status(200).json({
      success: true,
      agents: formatted,
    });
  } catch (error) {
    return next(error);
  }
};

// 3. Get accepted conversations for logged-in agent
const getMyConversations = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const typeFilter = sanitizeText(req.query.type || "", 30).toUpperCase();

    const query = {
      participants: {
        $elemMatch: { userId, status: "ACCEPTED" },
      },
      $or: [
        { conversationType: { $ne: "PRIVATE" } },
        { conversationType: "PRIVATE", status: "ACTIVE" },
      ],
    };

    if (req.impersonation?.isImpersonating) {
      query.conversationType = { $in: ["GROUP", "TICKET_COLLABORATION"] };
    } else if (["PRIVATE", "GROUP", "TICKET_COLLABORATION"].includes(typeFilter)) {
      query.conversationType = typeFilter;
    }

    const conversations = await CONVERSATION.find(query)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo")
      .sort({ "lastMessage.createdAt": -1, updatedAt: -1 })
      .lean();

    const serialized = await Promise.all(
      conversations.map((conv) => serializeConversationForAgent(conv, userId))
    );

    return res.status(200).json({
      success: true,
      conversations: serialized,
    });
  } catch (error) {
    return next(error);
  }
};

// 4. Get single accepted conversation details + shared files
const getConversationDetails = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo createdAt updatedAt");

    if (!conversation) {
      return next(new AppError("Conversation not found.", 404));
    }

    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(
        new AppError(
          "Private agent conversations cannot be accessed during impersonation.",
          403
        )
      );
    }

    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(
        new AppError("Access denied. Accept the invitation to view this conversation.", 403)
      );
    }

    const participant = getParticipantRecord(conversation, req.user._id);
    const attachmentFilter = {
      conversationId: conversation._id,
      deletedAt: null,
      "attachments.0": { $exists: true },
    };
    if (participant?.historyVisibleFrom) {
      attachmentFilter.createdAt = { $gte: participant.historyVisibleFrom };
    }

    const attachmentMessages = await CHAT_MESSAGE.find(attachmentFilter)
      .select("attachments senderId createdAt")
      .populate("senderId", "Name")
      .sort({ createdAt: -1 })
      .limit(50)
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

    const serialized = await serializeConversationForAgent(conversation, req.user._id);

    return res.status(200).json({
      success: true,
      conversation: serialized,
      sharedFiles,
    });
  } catch (error) {
    return next(error);
  }
};

// 5. Create 1-on-1 private chat invitation
const createPrivateInvitation = async (req, res, next) => {
  try {
    if (req.impersonation?.isImpersonating) {
      return next(
        new AppError("Private agent chats cannot be initiated during impersonation.", 403)
      );
    }

    const senderId = req.user._id;
    const { receiverId, message = "" } = req.body;

    if (!receiverId || !mongoose.Types.ObjectId.isValid(receiverId)) {
      return next(new AppError("Valid recipient agent ID is required.", 400));
    }

    if (String(receiverId) === String(senderId)) {
      return next(new AppError("You cannot start a private chat with yourself.", 400));
    }

    const receiver = await USER.findById(receiverId);
    if (!receiver || receiver.Role !== "supportAgent" || receiver.Status === false) {
      return next(new AppError("Recipient support agent not found or inactive.", 404));
    }

    const privateKey = buildPrivateConversationKey(senderId, receiverId);
    const existingConv = await CONVERSATION.findOne({
      conversationType: "PRIVATE",
      privateKey,
    });

    if (existingConv) {
      if (existingConv.status === "ACTIVE") {
        return res.status(409).json({
          success: false,
          message: "A private conversation with this agent already exists.",
          conversationId: existingConv._id,
        });
      }

      const pendingInv = await CHAT_INVITATION.findOne({
        conversationId: existingConv._id,
        status: "PENDING",
      });

      if (pendingInv) {
        return next(
          new AppError(
            "A pending chat invitation already exists between you and this agent.",
            409
          )
        );
      }

      // Reuse previously rejected/cancelled container cleanly
      existingConv.createdBy = senderId;
      existingConv.status = "PENDING";
      existingConv.participants = [
        { userId: senderId, role: "admin", status: "ACCEPTED", joinedAt: new Date() },
        { userId: receiverId, role: "member", status: "PENDING" },
      ];
      await existingConv.save();
    }

    const conversation =
      existingConv ||
      (await CONVERSATION.create({
        conversationType: "PRIVATE",
        privateKey,
        createdBy: senderId,
        status: "PENDING",
        participants: [
          { userId: senderId, role: "admin", status: "ACCEPTED", joinedAt: new Date() },
          { userId: receiverId, role: "member", status: "PENDING" },
        ],
      }));

    const cleanMsg = sanitizeText(message, 500);
    const invitation = await CHAT_INVITATION.create({
      conversationId: conversation._id,
      senderId,
      receiverId,
      invitationType: "PRIVATE_CHAT",
      status: "PENDING",
      message: cleanMsg,
    });

    const populatedInvitation = await CHAT_INVITATION.findById(invitation._id)
      .populate("senderId", USER_PUBLIC_FIELDS)
      .populate("receiverId", USER_PUBLIC_FIELDS)
      .populate("conversationId", "conversationType name description status");

    const io = getIo(req);
    if (io) {
      io.to(`user:${String(receiverId)}`).emit("chat:invitation", {
        invitation: populatedInvitation,
      });
    }

    await createAndEmitChatNotification(io, {
      recipientId: receiverId,
      recipientRole: "supportAgent",
      type: "CHAT_INVITATION_RECEIVED",
      title: "New Private Chat Invitation",
      message: `${req.user.Name} invited you to a private chat.`,
      actorId: senderId,
      actorName: req.user.Name,
      metadata: {
        invitationId: invitation._id,
        conversationId: conversation._id,
        invitationType: "PRIVATE_CHAT",
      },
    });

    await recordChatAuditLog({
      actor: req.user,
      actionType: "INVITATION_SENT",
      conversationId: conversation._id,
      conversationType: "PRIVATE",
      targetUserId: receiverId,
      details: { invitationId: invitation._id, invitationType: "PRIVATE_CHAT" },
    });

    return res.status(201).json({
      success: true,
      message: "Private chat invitation sent.",
      invitation: populatedInvitation,
      conversationId: conversation._id,
    });
  } catch (error) {
    return next(error);
  }
};

// 5b. Start or open deduplicated 1-on-1 private chat directly from Agent Directory
const startOrGetPrivateConversation = async (req, res, next) => {
  try {
    if (req.impersonation?.isImpersonating) {
      return next(
        new AppError("Private agent chats cannot be accessed during impersonation.", 403)
      );
    }

    const senderId = req.user._id;
    const { receiverId } = req.body || {};

    if (!receiverId || !mongoose.Types.ObjectId.isValid(receiverId)) {
      return next(new AppError("Valid target support agent ID is required.", 400));
    }

    if (String(receiverId) === String(senderId)) {
      return next(new AppError("You cannot start a private chat with yourself.", 400));
    }

    const receiver = await USER.findById(receiverId);
    if (!receiver || receiver.Role !== "supportAgent" || receiver.Status === false) {
      return next(new AppError("Target support agent not found or inactive.", 404));
    }

    const privateKey = buildPrivateConversationKey(senderId, receiverId);
    const now = new Date();
    const io = getIo(req);

    let conversation = await CONVERSATION.findOne({
      conversationType: "PRIVATE",
      privateKey,
    });

    const alreadyActive =
      conversation &&
      conversation.status === "ACTIVE" &&
      (conversation.participants || []).every((p) => p.status === "ACCEPTED");

    if (!conversation) {
      conversation = await CONVERSATION.create({
        conversationType: "PRIVATE",
        privateKey,
        createdBy: senderId,
        status: "ACTIVE",
        participants: [
          { userId: senderId, role: "admin", status: "ACCEPTED", joinedAt: now },
          { userId: receiver._id, role: "member", status: "ACCEPTED", joinedAt: now },
        ],
      });
    } else if (!alreadyActive) {
      conversation.status = "ACTIVE";
      conversation.participants = [
        { userId: senderId, role: "admin", status: "ACCEPTED", joinedAt: now },
        { userId: receiver._id, role: "member", status: "ACCEPTED", joinedAt: now },
      ];
      await conversation.save();

      await CHAT_INVITATION.updateMany(
        { conversationId: conversation._id, status: "PENDING" },
        { $set: { status: "ACCEPTED", respondedAt: now } }
      );
    }

    const populated = await CONVERSATION.findById(conversation._id)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS);

    const serialized = await serializeConversationForAgent(populated, senderId);

    if (io) {
      io.in(`user:${String(senderId)}`).socketsJoin(`conv:${String(conversation._id)}`);
      io.in(`user:${String(receiver._id)}`).socketsJoin(`conv:${String(conversation._id)}`);
      if (!alreadyActive) {
        io.to(`user:${String(receiver._id)}`).emit("chat:conversation-updated", {
          conversationId: String(conversation._id),
          conversation: serialized,
        });
      }
    }

    if (!alreadyActive) {
      await createAndEmitChatNotification(io, {
        recipientId: receiver._id,
        recipientRole: "supportAgent",
        type: "CHAT_INVITATION_ACCEPTED",
        title: "New Private Conversation",
        message: `${req.user.Name} started a private chat with you.`,
        actorId: senderId,
        actorName: req.user.Name,
        metadata: { conversationId: conversation._id },
      });

      await recordChatAuditLog({
        actor: req.user,
        actionType: "INVITATION_ACCEPTED",
        conversationId: conversation._id,
        conversationType: "PRIVATE",
        targetUserId: receiver._id,
        details: { directStart: true },
      });
    }

    return res.status(alreadyActive ? 200 : 201).json({
      success: true,
      existing: Boolean(alreadyActive),
      conversation: serialized,
    });
  } catch (error) {
    return next(error);
  }
};

// 6. Create Group Chat (supports direct addition via directAdd: true, or invitation acceptance flow)
const createGroupConversation = async (req, res, next) => {
  try {
    const creatorId = req.user._id;
    const {
      name,
      description = "",
      avatar = null,
      memberIds = [],
      shareHistoryWithNewMembers = false,
      invitationMessage = "",
      directAdd = false,
    } = req.body;

    const cleanName = sanitizeText(name, 120);
    if (!cleanName) {
      return next(new AppError("Group name is required.", 400));
    }

    const uniqueMemberIds = Array.from(
      new Set(
        (Array.isArray(memberIds) ? memberIds : [])
          .map((id) => String(id))
          .filter(
            (id) => mongoose.Types.ObjectId.isValid(id) && id !== String(creatorId)
          )
      )
    );

    const validAgents = uniqueMemberIds.length
      ? await USER.find({
          _id: { $in: uniqueMemberIds },
          Role: "supportAgent",
          Status: { $ne: false },
        })
          .select(USER_PUBLIC_FIELDS)
          .lean()
      : [];

    const now = new Date();
    const isDirectAdd = Boolean(directAdd);
    const participants = [
      {
        userId: creatorId,
        role: "admin",
        status: "ACCEPTED",
        joinedAt: now,
        historyVisibleFrom: null,
      },
      ...validAgents.map((agent) => ({
        userId: agent._id,
        role: "member",
        status: isDirectAdd ? "ACCEPTED" : "PENDING",
        joinedAt: isDirectAdd ? now : null,
        historyVisibleFrom: null,
      })),
    ];

    const cleanDescription = sanitizeText(description, 500);
    const cleanAvatar =
      avatar && typeof avatar === "string" && (avatar.startsWith("http") || avatar.startsWith("data:image/"))
        ? avatar
        : null;

    const conversation = await CONVERSATION.create({
      conversationType: "GROUP",
      name: cleanName,
      description: cleanDescription,
      avatar: cleanAvatar,
      createdBy: creatorId,
      participants,
      shareHistoryWithNewMembers: Boolean(shareHistoryWithNewMembers),
      status: "ACTIVE",
    });

    await CHAT_MESSAGE.create({
      conversationId: conversation._id,
      senderId: creatorId,
      messageType: "SYSTEM",
      content: `${req.user.Name} created group "${cleanName}"`,
      readBy: [{ userId: creatorId, readAt: now }],
    });

    const io = getIo(req);
    const cleanInviteMsg = sanitizeText(invitationMessage, 500);
    const invitations = [];

    if (isDirectAdd) {
      for (const agent of validAgents) {
        if (io) {
          io.in(`user:${String(agent._id)}`).socketsJoin(`conv:${String(conversation._id)}`);
          io.to(`user:${String(agent._id)}`).emit("group:created", {
            conversationId: String(conversation._id),
          });
        }
        await createAndEmitChatNotification(io, {
          recipientId: agent._id,
          recipientRole: "supportAgent",
          type: "GROUP_MEMBER_ADDED",
          title: `Added to Group: ${cleanName}`,
          message: `${req.user.Name} added you to group "${cleanName}".`,
          actorId: creatorId,
          actorName: req.user.Name,
          metadata: {
            conversationId: conversation._id,
            groupName: cleanName,
          },
        });
      }
    } else {
      for (const agent of validAgents) {
        const inv = await CHAT_INVITATION.create({
          conversationId: conversation._id,
          senderId: creatorId,
          receiverId: agent._id,
          invitationType: "GROUP_CHAT",
          status: "PENDING",
          message: cleanInviteMsg,
        });

        const populatedInv = await CHAT_INVITATION.findById(inv._id)
          .populate("senderId", USER_PUBLIC_FIELDS)
          .populate("receiverId", USER_PUBLIC_FIELDS)
          .populate("conversationId", "conversationType name description avatar");

        invitations.push(populatedInv);

        if (io) {
          io.to(`user:${String(agent._id)}`).emit("chat:invitation", {
            invitation: populatedInv,
          });
        }

        await createAndEmitChatNotification(io, {
          recipientId: agent._id,
          recipientRole: "supportAgent",
          type: "GROUP_INVITATION_RECEIVED",
          title: `Group Invitation: ${cleanName}`,
          message: `${req.user.Name} invited you to join group "${cleanName}".`,
          actorId: creatorId,
          actorName: req.user.Name,
          metadata: {
            invitationId: inv._id,
            conversationId: conversation._id,
            invitationType: "GROUP_CHAT",
            groupName: cleanName,
          },
        });
      }
    }

    const populatedConv = await CONVERSATION.findById(conversation._id)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS);

    const serialized = await serializeConversationForAgent(populatedConv, creatorId);

    if (io) {
      io.in(`user:${String(creatorId)}`).socketsJoin(`conv:${String(conversation._id)}`);
      io.to(`user:${String(creatorId)}`).emit("group:created", {
        conversation: serialized,
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "GROUP_CREATED",
      conversationId: conversation._id,
      conversationType: "GROUP",
      details: {
        groupName: cleanName,
        invitedCount: validAgents.length,
        invitedUserIds: validAgents.map((a) => String(a._id)),
      },
    });

    return res.status(201).json({
      success: true,
      message: "Group conversation created.",
      conversation: serialized,
      invitations,
    });
  } catch (error) {
    return next(error);
  }
};

// 7. Update Group name, description, avatar, history policy
const updateGroupDetails = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation || !["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
      return next(new AppError("Group conversation not found.", 404));
    }

    const actorPart = getParticipantRecord(conversation, req.user._id);
    if (!actorPart || actorPart.status !== "ACCEPTED" || actorPart.role !== "admin") {
      return next(new AppError("Only the group admin can edit group settings.", 403));
    }

    if (req.body.name !== undefined) {
      const cleanName = sanitizeText(req.body.name, 120);
      if (!cleanName) return next(new AppError("Group name cannot be empty.", 400));
      conversation.name = cleanName;
    }
    if (req.body.description !== undefined) {
      conversation.description = sanitizeText(req.body.description, 500);
    }
    if (req.body.avatar !== undefined) {
      const av = req.body.avatar;
      conversation.avatar =
        av && typeof av === "string" && (av.startsWith("http") || av.startsWith("data:image/"))
          ? av
          : null;
    }
    if (req.body.shareHistoryWithNewMembers !== undefined) {
      conversation.shareHistoryWithNewMembers = Boolean(req.body.shareHistoryWithNewMembers);
    }

    await conversation.save();

    const populated = await CONVERSATION.findById(conversation._id)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS);

    const serialized = await serializeConversationForAgent(populated, req.user._id);
    const io = getIo(req);
    if (io) {
      io.to(`conv:${String(conversation._id)}`).emit("group:updated", {
        conversation: serialized,
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "GROUP_UPDATED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      details: { name: conversation.name, description: conversation.description },
    });

    return res.status(200).json({
      success: true,
      conversation: serialized,
    });
  } catch (error) {
    return next(error);
  }
};

// 8. Add / Invite members to a Group (requires group admin)
const addGroupMembers = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    const { memberIds = [], message = "" } = req.body;

    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation || !["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
      return next(new AppError("Group conversation not found.", 404));
    }

    const actorPart = getParticipantRecord(conversation, req.user._id);
    if (!actorPart || actorPart.status !== "ACCEPTED" || actorPart.role !== "admin") {
      return next(new AppError("Only group admins can invite new members.", 403));
    }

    const validIds = Array.from(
      new Set(
        (Array.isArray(memberIds) ? memberIds : [])
          .map((id) => String(id))
          .filter((id) => mongoose.Types.ObjectId.isValid(id))
      )
    );

    if (!validIds.length) {
      return next(new AppError("Please select at least one agent to invite.", 400));
    }

    const agents = await USER.find({
      _id: { $in: validIds },
      Role: "supportAgent",
      Status: { $ne: false },
    })
      .select(USER_PUBLIC_FIELDS)
      .lean();

    const io = getIo(req);
    const cleanMsg = sanitizeText(message, 500);
    const createdInvitations = [];

    for (const agent of agents) {
      const existing = getParticipantRecord(conversation, agent._id);
      if (existing && ["ACCEPTED", "PENDING"].includes(existing.status)) {
        continue;
      }

      if (existing) {
        existing.status = "PENDING";
        existing.role = "member";
        existing.joinedAt = null;
      } else {
        conversation.participants.push({
          userId: agent._id,
          role: "member",
          status: "PENDING",
        });
      }

      const existingPending = await CHAT_INVITATION.findOne({
        conversationId: conversation._id,
        receiverId: agent._id,
        status: "PENDING",
      });

      if (!existingPending) {
        const inv = await CHAT_INVITATION.create({
          conversationId: conversation._id,
          senderId: req.user._id,
          receiverId: agent._id,
          invitationType:
            conversation.conversationType === "TICKET_COLLABORATION"
              ? "TICKET_COLLABORATION"
              : "GROUP_CHAT",
          status: "PENDING",
          relatedTicket: conversation.relatedTicket || null,
          message: cleanMsg,
        });

        const populatedInv = await CHAT_INVITATION.findById(inv._id)
          .populate("senderId", USER_PUBLIC_FIELDS)
          .populate("receiverId", USER_PUBLIC_FIELDS)
          .populate("conversationId", "conversationType name description")
          .populate("relatedTicket", "TicketNumber Subject Priority Status");

        createdInvitations.push(populatedInv);

        if (io) {
          io.to(`user:${String(agent._id)}`).emit("chat:invitation", {
            invitation: populatedInv,
          });
        }

        await createAndEmitChatNotification(io, {
          recipientId: agent._id,
          recipientRole: "supportAgent",
          type:
            conversation.conversationType === "TICKET_COLLABORATION"
              ? "TICKET_COLLAB_REQUEST"
              : "GROUP_INVITATION_RECEIVED",
          title: `Invitation: ${conversation.name || "Group Chat"}`,
          message: `${req.user.Name} invited you to join "${conversation.name || "Group"}".`,
          actorId: req.user._id,
          actorName: req.user.Name,
          metadata: {
            invitationId: inv._id,
            conversationId: conversation._id,
          },
        });
      }
    }

    await conversation.save();

    if (io && createdInvitations.length) {
      io.to(`conv:${String(conversation._id)}`).emit("group:member-added", {
        conversationId: conversation._id,
        invitedUserIds: createdInvitations.map((i) => i.receiverId?._id || i.receiverId),
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "GROUP_MEMBER_ADDED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      details: {
        invitedCount: createdInvitations.length,
        invitedUserIds: createdInvitations.map((i) => String(i.receiverId?._id || i.receiverId)),
      },
    });

    return res.status(200).json({
      success: true,
      message: `Sent ${createdInvitations.length} invitation(s).`,
      invitations: createdInvitations,
    });
  } catch (error) {
    return next(error);
  }
};

// 9. Remove a member from a group
const removeGroupMember = async (req, res, next) => {
  try {
    const { conversationId, memberId } = req.params;
    if (
      !mongoose.Types.ObjectId.isValid(conversationId) ||
      !mongoose.Types.ObjectId.isValid(memberId)
    ) {
      return next(new AppError("Invalid conversation or member ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation || !["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
      return next(new AppError("Group conversation not found.", 404));
    }

    const actorPart = getParticipantRecord(conversation, req.user._id);
    if (!actorPart || actorPart.status !== "ACCEPTED" || actorPart.role !== "admin") {
      return next(new AppError("Only the group admin can remove members.", 403));
    }

    if (String(memberId) === String(conversation.createdBy)) {
      return next(new AppError("The group creator cannot be removed.", 400));
    }

    const targetPart = getParticipantRecord(conversation, memberId);
    if (!targetPart || !["ACCEPTED", "PENDING"].includes(targetPart.status)) {
      return next(new AppError("Target member is not active in this group.", 404));
    }

    targetPart.status = "REMOVED";
    await conversation.save();

    await CHAT_INVITATION.updateMany(
      { conversationId: conversation._id, receiverId: memberId, status: "PENDING" },
      { $set: { status: "CANCELLED", respondedAt: new Date() } }
    );

    const targetUser = await USER.findById(memberId).select("Name").lean();
    const sysMsg = await CHAT_MESSAGE.create({
      conversationId: conversation._id,
      senderId: req.user._id,
      messageType: "SYSTEM",
      content: `${req.user.Name} removed ${targetUser?.Name || "an agent"} from the group`,
    });

    const io = getIo(req);
    if (io) {
      io.to(`conv:${String(conversation._id)}`).emit("group:member-removed", {
        conversationId: conversation._id,
        memberId,
        systemMessage: sysMsg,
      });
      io.to(`user:${String(memberId)}`).emit("group:member-removed", {
        conversationId: conversation._id,
        memberId,
      });
      // Kick target user's sockets from the conversation room immediately
      io.in(`user:${String(memberId)}`).socketsLeave(`conv:${String(conversation._id)}`);
    }

    await createAndEmitChatNotification(io, {
      recipientId: memberId,
      recipientRole: "supportAgent",
      type: "GROUP_MEMBER_REMOVED",
      title: `Removed from ${conversation.name || "Group"}`,
      message: `${req.user.Name} removed you from "${conversation.name || "Group"}".`,
      actorId: req.user._id,
      actorName: req.user.Name,
      metadata: { conversationId: conversation._id },
    });

    await recordChatAuditLog({
      actor: req.user,
      actionType: "GROUP_MEMBER_REMOVED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      targetUserId: memberId,
      details: { targetName: targetUser?.Name || "" },
    });

    return res.status(200).json({
      success: true,
      message: "Member removed from group.",
    });
  } catch (error) {
    return next(error);
  }
};

// 10. Leave group
const leaveGroup = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation || !["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
      return next(new AppError("Group conversation not found.", 404));
    }

    const actorPart = getParticipantRecord(conversation, req.user._id);
    if (!actorPart || actorPart.status !== "ACCEPTED") {
      return next(new AppError("You are not an active member of this group.", 403));
    }

    actorPart.status = "LEFT";

    // Transfer admin role if leaving user was admin and others remain
    if (actorPart.role === "admin") {
      const replacement = conversation.participants.find(
        (p) =>
          p.status === "ACCEPTED" &&
          String(p.userId) !== String(req.user._id)
      );
      if (replacement) {
        replacement.role = "admin";
      }
    }

    await conversation.save();

    const sysMsg = await CHAT_MESSAGE.create({
      conversationId: conversation._id,
      senderId: req.user._id,
      messageType: "SYSTEM",
      content: `${req.user.Name} left the group`,
    });

    const io = getIo(req);
    if (io) {
      io.in(`user:${String(req.user._id)}`).socketsLeave(`conv:${String(conversation._id)}`);
      io.to(`conv:${String(conversation._id)}`).emit("group:member-left", {
        conversationId: conversation._id,
        memberId: req.user._id,
        systemMessage: sysMsg,
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "GROUP_MEMBER_LEFT",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      details: { userName: req.user.Name },
    });

    return res.status(200).json({
      success: true,
      message: "You have left the group.",
    });
  } catch (error) {
    return next(error);
  }
};

// 11. Get pending invitations (received & sent)
const getPendingInvitations = async (req, res, next) => {
  try {
    const userId = req.user._id;

    const incomingFilter = {
      receiverId: userId,
      status: "PENDING",
    };
    const sentFilter = {
      senderId: userId,
      status: { $in: ["PENDING", "ACCEPTED", "REJECTED", "CANCELLED"] },
    };

    if (req.impersonation?.isImpersonating) {
      incomingFilter.invitationType = { $ne: "PRIVATE_CHAT" };
      sentFilter.invitationType = { $ne: "PRIVATE_CHAT" };
    }

    const [incoming, sent] = await Promise.all([
      CHAT_INVITATION.find(incomingFilter)
        .populate("senderId", USER_PUBLIC_FIELDS)
        .populate("receiverId", USER_PUBLIC_FIELDS)
        .populate("conversationId", "conversationType name description avatar")
        .populate("relatedTicket", "TicketNumber Subject Priority Status")
        .sort({ createdAt: -1 })
        .lean(),
      CHAT_INVITATION.find(sentFilter)
        .populate("senderId", USER_PUBLIC_FIELDS)
        .populate("receiverId", USER_PUBLIC_FIELDS)
        .populate("conversationId", "conversationType name description avatar")
        .populate("relatedTicket", "TicketNumber Subject Priority Status")
        .sort({ createdAt: -1 })
        .limit(30)
        .lean(),
    ]);

    return res.status(200).json({
      success: true,
      incoming,
      sent,
    });
  } catch (error) {
    return next(error);
  }
};

// 12. Accept invitation (ONLY intended receiver can accept)
const acceptInvitation = async (req, res, next) => {
  try {
    const { invitationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(invitationId)) {
      return next(new AppError("Invalid invitation ID.", 400));
    }

    const invitation = await CHAT_INVITATION.findById(invitationId);
    if (!invitation) {
      return next(new AppError("Invitation not found.", 404));
    }

    if (
      invitation.invitationType === "PRIVATE_CHAT" &&
      req.impersonation?.isImpersonating
    ) {
      return next(
        new AppError("Private chat invitations cannot be accepted during impersonation.", 403)
      );
    }

    if (String(invitation.receiverId) !== String(req.user._id)) {
      return next(new AppError("Only the invited agent can accept this invitation.", 403));
    }

    if (invitation.status !== "PENDING") {
      return next(new AppError(`Invitation is already ${invitation.status}.`, 400));
    }

    const conversation = await CONVERSATION.findById(invitation.conversationId);
    if (!conversation) {
      return next(new AppError("Related conversation not found.", 404));
    }

    const now = new Date();
    invitation.status = "ACCEPTED";
    invitation.respondedAt = now;
    await invitation.save();

    let participant = getParticipantRecord(conversation, req.user._id);
    if (!participant) {
      conversation.participants.push({
        userId: req.user._id,
        role: "member",
        status: "ACCEPTED",
        joinedAt: now,
        historyVisibleFrom:
          conversation.conversationType === "GROUP" && !conversation.shareHistoryWithNewMembers
            ? now
            : null,
      });
    } else {
      participant.status = "ACCEPTED";
      participant.joinedAt = now;
      if (
        conversation.conversationType === "GROUP" &&
        !conversation.shareHistoryWithNewMembers
      ) {
        participant.historyVisibleFrom = now;
      } else {
        participant.historyVisibleFrom = null;
      }
    }

    if (conversation.conversationType === "PRIVATE") {
      conversation.status = "ACTIVE";
    }

    await conversation.save();

    let systemMessage = null;
    if (["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
      systemMessage = await CHAT_MESSAGE.create({
        conversationId: conversation._id,
        senderId: req.user._id,
        messageType: "SYSTEM",
        content: `${req.user.Name} joined the conversation`,
        readBy: [{ userId: req.user._id, readAt: now }],
      });
    }

    const populatedConv = await CONVERSATION.findById(conversation._id)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo");

    const serializedForReceiver = await serializeConversationForAgent(
      populatedConv,
      req.user._id
    );

    const io = getIo(req);
    if (io) {
      io.in(`user:${String(req.user._id)}`).socketsJoin(`conv:${String(conversation._id)}`);
      io.to(`user:${String(invitation.senderId)}`).emit("chat:invitation:accepted", {
        invitationId: invitation._id,
        conversation: serializedForReceiver,
        acceptedBy: formatUserWithPresence(req.user),
      });
      if (["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType)) {
        io.to(`conv:${String(conversation._id)}`).emit("group:member-joined", {
          conversationId: conversation._id,
          member: formatUserWithPresence(req.user),
          systemMessage,
        });
      }
    }

    await createAndEmitChatNotification(io, {
      recipientId: invitation.senderId,
      recipientRole: "supportAgent",
      type: "CHAT_INVITATION_ACCEPTED",
      title: "Chat Invitation Accepted",
      message: `${req.user.Name} accepted your ${
        conversation.conversationType === "GROUP"
          ? `group invitation (${conversation.name})`
          : conversation.conversationType === "TICKET_COLLABORATION"
            ? "ticket collaboration request"
            : "private chat invitation"
      }.`,
      actorId: req.user._id,
      actorName: req.user.Name,
      metadata: {
        invitationId: invitation._id,
        conversationId: conversation._id,
      },
    });

    await recordChatAuditLog({
      actor: req.user,
      actionType: "INVITATION_ACCEPTED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      targetUserId: invitation.senderId,
      ticketId: invitation.relatedTicket || null,
      details: { invitationId: invitation._id },
    });

    return res.status(200).json({
      success: true,
      message: "Invitation accepted.",
      invitation,
      conversation: serializedForReceiver,
    });
  } catch (error) {
    return next(error);
  }
};

// 13. Reject invitation
const rejectInvitation = async (req, res, next) => {
  try {
    const { invitationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(invitationId)) {
      return next(new AppError("Invalid invitation ID.", 400));
    }

    const invitation = await CHAT_INVITATION.findById(invitationId);
    if (!invitation) {
      return next(new AppError("Invitation not found.", 404));
    }

    if (String(invitation.receiverId) !== String(req.user._id)) {
      return next(new AppError("Only the invited agent can reject this invitation.", 403));
    }

    if (invitation.status !== "PENDING") {
      return next(new AppError(`Invitation is already ${invitation.status}.`, 400));
    }

    const now = new Date();
    invitation.status = "REJECTED";
    invitation.respondedAt = now;
    await invitation.save();

    const conversation = await CONVERSATION.findById(invitation.conversationId);
    if (conversation) {
      const part = getParticipantRecord(conversation, req.user._id);
      if (part) {
        part.status = "REJECTED";
      }
      await conversation.save();
    }

    const io = getIo(req);
    if (io) {
      io.to(`user:${String(invitation.senderId)}`).emit("chat:invitation:rejected", {
        invitationId: invitation._id,
        conversationId: invitation.conversationId,
        rejectedBy: formatUserWithPresence(req.user),
      });
    }

    await createAndEmitChatNotification(io, {
      recipientId: invitation.senderId,
      recipientRole: "supportAgent",
      type: "CHAT_INVITATION_REJECTED",
      title: "Chat Invitation Declined",
      message: `${req.user.Name} declined your chat invitation.`,
      actorId: req.user._id,
      actorName: req.user.Name,
      metadata: {
        invitationId: invitation._id,
        conversationId: invitation.conversationId,
      },
    });

    await recordChatAuditLog({
      actor: req.user,
      actionType: "INVITATION_REJECTED",
      conversationId: invitation.conversationId,
      conversationType: conversation?.conversationType || null,
      targetUserId: invitation.senderId,
      details: { invitationId: invitation._id },
    });

    return res.status(200).json({
      success: true,
      message: "Invitation rejected.",
      invitation,
    });
  } catch (error) {
    return next(error);
  }
};

// 14. Cancel sent pending invitation
const cancelInvitation = async (req, res, next) => {
  try {
    const { invitationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(invitationId)) {
      return next(new AppError("Invalid invitation ID.", 400));
    }

    const invitation = await CHAT_INVITATION.findById(invitationId);
    if (!invitation) {
      return next(new AppError("Invitation not found.", 404));
    }

    if (String(invitation.senderId) !== String(req.user._id)) {
      return next(new AppError("Only the invitation sender can cancel it.", 403));
    }

    if (invitation.status !== "PENDING") {
      return next(new AppError(`Invitation is already ${invitation.status}.`, 400));
    }

    invitation.status = "CANCELLED";
    invitation.respondedAt = new Date();
    await invitation.save();

    const conversation = await CONVERSATION.findById(invitation.conversationId);
    if (conversation) {
      conversation.participants = conversation.participants.filter(
        (p) => !(String(p.userId) === String(invitation.receiverId) && p.status === "PENDING")
      );
      await conversation.save();
    }

    const io = getIo(req);
    if (io) {
      io.to(`user:${String(invitation.receiverId)}`).emit("chat:invitation:cancelled", {
        invitationId: invitation._id,
        conversationId: invitation.conversationId,
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "INVITATION_CANCELLED",
      conversationId: invitation.conversationId,
      conversationType: conversation?.conversationType || null,
      targetUserId: invitation.receiverId,
      details: { invitationId: invitation._id },
    });

    return res.status(200).json({
      success: true,
      message: "Invitation cancelled.",
      invitation,
    });
  } catch (error) {
    return next(error);
  }
};

// 15. Get messages for an accepted conversation
const getMessages = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation) {
      return next(new AppError("Conversation not found.", 404));
    }

    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(
        new AppError("Private conversations are unavailable during impersonation.", 403)
      );
    }

    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(
        new AppError("Access denied. Only accepted participants can read messages.", 403)
      );
    }

    const participant = getParticipantRecord(conversation, req.user._id);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const filter = { conversationId: conversation._id };

    if (participant?.historyVisibleFrom) {
      filter.createdAt = { $gte: participant.historyVisibleFrom };
    }
    if (req.query.before) {
      const beforeDate = new Date(req.query.before);
      if (!Number.isNaN(beforeDate.getTime())) {
        filter.createdAt = { ...(filter.createdAt || {}), $lt: beforeDate };
      }
    }

    const messagesDesc = await CHAT_MESSAGE.find(filter)
      .populate("senderId", USER_PUBLIC_FIELDS)
      .populate({
        path: "replyTo",
        select: "content messageType senderId deletedAt",
        populate: { path: "senderId", select: "Name" },
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const messages = messagesDesc.reverse();

    // Mark fetched messages delivered for current user
    const undeliveredIds = messages
      .filter(
        (m) =>
          String(m.senderId?._id || m.senderId) !== String(req.user._id) &&
          !(m.deliveredTo || []).some((d) => String(d.userId) === String(req.user._id))
      )
      .map((m) => m._id);

    if (undeliveredIds.length) {
      await CHAT_MESSAGE.updateMany(
        { _id: { $in: undeliveredIds } },
        { $push: { deliveredTo: { userId: req.user._id, deliveredAt: new Date() } } }
      );
    }

    return res.status(200).json({
      success: true,
      messages,
    });
  } catch (error) {
    return next(error);
  }
};

// Shared message creation logic for both REST API & Socket.IO
async function createMessageRecord({
  conversationId,
  sender,
  messageType = "TEXT",
  content = "",
  attachments = [],
  replyTo = null,
  clientMessageId = undefined,
  io = null,
}) {
  const conversation = await CONVERSATION.findById(conversationId);
  if (!conversation) {
    throw new AppError("Conversation not found.", 404);
  }
  if (!canAgentAccessConversation(sender._id, conversation)) {
    throw new AppError("Only accepted participants can send messages.", 403);
  }

  const cleanContent = sanitizeText(content, 4000);
  const attResult = validateAttachments(attachments);
  if (!attResult.valid) {
    throw new AppError(attResult.message, 400);
  }

  if (!cleanContent && attResult.normalized.length === 0) {
    throw new AppError("Message content or attachment is required.", 400);
  }

  const allowedTypes = ["TEXT", "FILE", "IMAGE", "AUDIO", "SYSTEM"];
  let resolvedType = allowedTypes.includes(messageType) ? messageType : "TEXT";
  if (resolvedType === "TEXT" && attResult.normalized.length > 0 && !cleanContent) {
    const firstMime = attResult.normalized[0].mimeType;
    resolvedType = firstMime.startsWith("image/")
      ? "IMAGE"
      : firstMime.startsWith("audio/")
        ? "AUDIO"
        : "FILE";
  }

  if (clientMessageId) {
    const duplicate = await CHAT_MESSAGE.findOne({
      conversationId: conversation._id,
      senderId: sender._id,
      clientMessageId: String(clientMessageId),
    })
      .populate("senderId", USER_PUBLIC_FIELDS)
      .populate({
        path: "replyTo",
        select: "content messageType senderId deletedAt",
        populate: { path: "senderId", select: "Name" },
      });

    if (duplicate) {
      return { message: duplicate, conversation, isDuplicate: true };
    }
  }

  const now = new Date();
  const acceptedPeers = conversation.participants
    .filter((p) => p.status === "ACCEPTED" && String(p.userId) !== String(sender._id))
    .map((p) => String(p.userId));

  const deliveredTo = acceptedPeers
    .filter((pid) => isUserOnline(pid))
    .map((pid) => ({ userId: pid, deliveredAt: now }));

  const validReplyTo =
    replyTo && mongoose.Types.ObjectId.isValid(replyTo) ? replyTo : null;

  const msg = await CHAT_MESSAGE.create({
    conversationId: conversation._id,
    senderId: sender._id,
    messageType: resolvedType,
    content: cleanContent,
    attachments: attResult.normalized,
    replyTo: validReplyTo,
    deliveredTo,
    readBy: [{ userId: sender._id, readAt: now }],
    clientMessageId: clientMessageId ? String(clientMessageId).slice(0, 120) : undefined,
  });

  const previewText =
    cleanContent ||
    (resolvedType === "IMAGE"
      ? "Sent an image"
      : resolvedType === "AUDIO"
        ? "Sent a voice message"
        : `Sent ${attResult.normalized.length} attachment(s)`);

  conversation.lastMessage = {
    messageId: msg._id,
    senderId: sender._id,
    senderName: sender.Name,
    content: previewText.slice(0, 140),
    messageType: resolvedType,
    createdAt: msg.createdAt,
  };
  await conversation.save();

  const populatedMsg = await CHAT_MESSAGE.findById(msg._id)
    .populate("senderId", USER_PUBLIC_FIELDS)
    .populate({
      path: "replyTo",
      select: "content messageType senderId deletedAt",
      populate: { path: "senderId", select: "Name" },
    })
    .lean();

  if (io) {
    io.to(`conv:${String(conversation._id)}`).emit("chat:new-message", {
      conversationId: String(conversation._id),
      message: populatedMsg,
    });
    for (const pid of acceptedPeers) {
      io.to(`user:${pid}`).emit("chat:conversation-updated", {
        conversationId: String(conversation._id),
        lastMessage: conversation.lastMessage,
      });
    }
    if (deliveredTo.length) {
      io.to(`user:${String(sender._id)}`).emit("chat:message-delivered", {
        conversationId: String(conversation._id),
        messageId: msg._id,
        deliveredTo,
      });
    }
  }

  return { message: populatedMsg, conversation, isDuplicate: false };
}

// 16. Send message via REST
const sendMessage = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const existingConv = await CONVERSATION.findById(conversationId).lean();
    if (!existingConv) {
      return next(new AppError("Conversation not found.", 404));
    }
    if (!assertDirectAccessForPrivate(req, existingConv)) {
      return next(
        new AppError("Private conversations cannot be accessed during impersonation.", 403)
      );
    }

    const result = await createMessageRecord({
      conversationId,
      sender: req.user,
      messageType: req.body.messageType,
      content: req.body.content,
      attachments: req.body.attachments,
      replyTo: req.body.replyTo,
      clientMessageId: req.body.clientMessageId,
      io: getIo(req),
    });

    return res.status(result.isDuplicate ? 200 : 201).json({
      success: true,
      message: result.message,
      isDuplicate: result.isDuplicate,
    });
  } catch (error) {
    return next(error);
  }
};

// 17. Edit own message
const editMessage = async (req, res, next) => {
  try {
    const { messageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(messageId)) {
      return next(new AppError("Invalid message ID.", 400));
    }

    const msg = await CHAT_MESSAGE.findById(messageId);
    if (!msg || msg.deletedAt) {
      return next(new AppError("Message not found.", 404));
    }

    const conversation = await CONVERSATION.findById(msg.conversationId);
    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(new AppError("Forbidden during impersonation.", 403));
    }
    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(new AppError("Access denied.", 403));
    }

    if (String(msg.senderId) !== String(req.user._id)) {
      return next(new AppError("You can only edit your own messages.", 403));
    }

    const cleanContent = sanitizeText(req.body.content, 4000);
    if (!cleanContent) {
      return next(new AppError("Message content cannot be empty.", 400));
    }

    msg.content = cleanContent;
    msg.editedAt = new Date();
    await msg.save();

    if (
      conversation.lastMessage?.messageId &&
      String(conversation.lastMessage.messageId) === String(msg._id)
    ) {
      conversation.lastMessage.content = cleanContent.slice(0, 140);
      await conversation.save();
    }

    const io = getIo(req);
    if (io) {
      io.to(`conv:${String(msg.conversationId)}`).emit("chat:message-edited", {
        conversationId: String(msg.conversationId),
        messageId: msg._id,
        content: msg.content,
        editedAt: msg.editedAt,
      });
    }

    return res.status(200).json({
      success: true,
      message: msg,
    });
  } catch (error) {
    return next(error);
  }
};

// 18. Delete message (sender or group admin)
const deleteMessage = async (req, res, next) => {
  try {
    const { messageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(messageId)) {
      return next(new AppError("Invalid message ID.", 400));
    }

    const msg = await CHAT_MESSAGE.findById(messageId);
    if (!msg || msg.deletedAt) {
      return next(new AppError("Message not found.", 404));
    }

    const conversation = await CONVERSATION.findById(msg.conversationId);
    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(new AppError("Forbidden during impersonation.", 403));
    }
    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(new AppError("Access denied.", 403));
    }

    const participant = getParticipantRecord(conversation, req.user._id);
    const isSender = String(msg.senderId) === String(req.user._id);
    const isGroupAdmin =
      ["GROUP", "TICKET_COLLABORATION"].includes(conversation.conversationType) &&
      participant?.role === "admin";

    if (!isSender && !isGroupAdmin) {
      return next(new AppError("You do not have permission to delete this message.", 403));
    }

    msg.deletedAt = new Date();
    msg.content = "This message was deleted.";
    msg.attachments = [];
    await msg.save();

    if (
      conversation.lastMessage?.messageId &&
      String(conversation.lastMessage.messageId) === String(msg._id)
    ) {
      conversation.lastMessage.content = "Message deleted";
      await conversation.save();
    }

    const io = getIo(req);
    if (io) {
      io.to(`conv:${String(msg.conversationId)}`).emit("chat:message-deleted", {
        conversationId: String(msg.conversationId),
        messageId: msg._id,
        deletedAt: msg.deletedAt,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Message deleted.",
    });
  } catch (error) {
    return next(error);
  }
};

// 19. Mark conversation messages as read
const markConversationRead = async (req, res, next) => {
  try {
    const { conversationId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Invalid conversation ID.", 400));
    }

    const conversation = await CONVERSATION.findById(conversationId);
    if (!conversation) {
      return next(new AppError("Conversation not found.", 404));
    }

    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(new AppError("Forbidden during impersonation.", 403));
    }

    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(new AppError("Access denied.", 403));
    }

    const now = new Date();
    const part = getParticipantRecord(conversation, req.user._id);
    if (part) {
      part.lastReadAt = now;
      await conversation.save();
    }

    const updateFilter = {
      conversationId: conversation._id,
      deletedAt: null,
      senderId: { $ne: req.user._id },
      "readBy.userId": { $ne: req.user._id },
    };
    if (part?.historyVisibleFrom) {
      updateFilter.createdAt = { $gte: part.historyVisibleFrom };
    }

    const unreadMsgs = await CHAT_MESSAGE.find(updateFilter).select("_id").lean();
    if (unreadMsgs.length) {
      const ids = unreadMsgs.map((m) => m._id);
      await CHAT_MESSAGE.updateMany(
        { _id: { $in: ids } },
        { $push: { readBy: { userId: req.user._id, readAt: now } } }
      );

      const io = getIo(req);
      if (io) {
        io.to(`conv:${String(conversation._id)}`).emit("chat:message-read", {
          conversationId: String(conversation._id),
          readerId: String(req.user._id),
          readerName: req.user.Name,
          messageIds: ids,
          readAt: now.toISOString(),
        });
      }
    }

    return res.status(200).json({
      success: true,
      readCount: unreadMsgs.length,
    });
  } catch (error) {
    return next(error);
  }
};

// 20. Ticket Collaboration Request (STRICTLY separate from ticket assignment/ownership/status)
const createTicketCollaboration = async (req, res, next) => {
  try {
    const senderId = req.user._id;
    const { ticketId, targetAgentIds = [], message = "" } = req.body;

    if (!ticketId || !mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Valid ticket ID is required.", 400));
    }

    const ticket = await TICKET.findById(ticketId)
      .select("TicketNumber Subject Priority Status AssignedTo")
      .lean();
    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const cleanTargetIds = Array.from(
      new Set(
        (Array.isArray(targetAgentIds) ? targetAgentIds : [targetAgentIds])
          .map((id) => String(id))
          .filter((id) => mongoose.Types.ObjectId.isValid(id) && id !== String(senderId))
      )
    );

    if (!cleanTargetIds.length) {
      return next(new AppError("Please select at least one support agent to collaborate.", 400));
    }

    const agents = await USER.find({
      _id: { $in: cleanTargetIds },
      Role: "supportAgent",
      Status: { $ne: false },
    })
      .select(USER_PUBLIC_FIELDS)
      .lean();

    if (!agents.length) {
      return next(new AppError("No active target support agents found.", 404));
    }

    let conversation = await CONVERSATION.findOne({
      conversationType: "TICKET_COLLABORATION",
      relatedTicket: ticket._id,
    });

    const now = new Date();
    if (!conversation) {
      conversation = await CONVERSATION.create({
        conversationType: "TICKET_COLLABORATION",
        name: `Ticket #${ticket.TicketNumber} Discussion`,
        description: sanitizeText(ticket.Subject || "", 300),
        createdBy: senderId,
        relatedTicket: ticket._id,
        shareHistoryWithNewMembers: true,
        status: "ACTIVE",
        participants: [
          {
            userId: senderId,
            role: "admin",
            status: "ACCEPTED",
            joinedAt: now,
          },
        ],
      });

      await CHAT_MESSAGE.create({
        conversationId: conversation._id,
        senderId,
        messageType: "SYSTEM",
        content: `${req.user.Name} started ticket collaboration for #${ticket.TicketNumber} (${ticket.Subject})`,
        readBy: [{ userId: senderId, readAt: now }],
      });
    } else {
      // Ensure initiating agent is accepted if they didn't create it
      const existingSelf = getParticipantRecord(conversation, senderId);
      if (!existingSelf) {
        conversation.participants.push({
          userId: senderId,
          role: "member",
          status: "ACCEPTED",
          joinedAt: now,
        });
      } else if (existingSelf.status !== "ACCEPTED") {
        existingSelf.status = "ACCEPTED";
        existingSelf.joinedAt = now;
      }
    }

    const cleanExplanation = sanitizeText(message, 500);
    if (cleanExplanation) {
      const explainMsg = await CHAT_MESSAGE.create({
        conversationId: conversation._id,
        senderId,
        messageType: "TEXT",
        content: cleanExplanation,
        readBy: [{ userId: senderId, readAt: now }],
      });
      conversation.lastMessage = {
        messageId: explainMsg._id,
        senderId,
        senderName: req.user.Name,
        content: cleanExplanation.slice(0, 140),
        messageType: "TEXT",
        createdAt: explainMsg.createdAt,
      };
    }

    const io = getIo(req);
    const createdInvitations = [];

    for (const agent of agents) {
      const part = getParticipantRecord(conversation, agent._id);
      if (part && part.status === "ACCEPTED") {
        continue;
      }
      if (part) {
        part.status = "PENDING";
      } else {
        conversation.participants.push({
          userId: agent._id,
          role: "member",
          status: "PENDING",
        });
      }

      const existingPending = await CHAT_INVITATION.findOne({
        conversationId: conversation._id,
        receiverId: agent._id,
        status: "PENDING",
      });

      if (!existingPending) {
        const inv = await CHAT_INVITATION.create({
          conversationId: conversation._id,
          senderId,
          receiverId: agent._id,
          invitationType: "TICKET_COLLABORATION",
          status: "PENDING",
          relatedTicket: ticket._id,
          message:
            cleanExplanation ||
            `Need help reviewing Ticket #${ticket.TicketNumber}: ${ticket.Subject}`,
        });

        const populatedInv = await CHAT_INVITATION.findById(inv._id)
          .populate("senderId", USER_PUBLIC_FIELDS)
          .populate("receiverId", USER_PUBLIC_FIELDS)
          .populate("conversationId", "conversationType name description")
          .populate("relatedTicket", "TicketNumber Subject Priority Status");

        createdInvitations.push(populatedInv);

        if (io) {
          io.to(`user:${String(agent._id)}`).emit("chat:invitation", {
            invitation: populatedInv,
          });
        }

        await createAndEmitChatNotification(io, {
          recipientId: agent._id,
          recipientRole: "supportAgent",
          type: "TICKET_COLLAB_REQUEST",
          title: `Ticket #${ticket.TicketNumber} Discussion`,
          message: `${req.user.Name} invited you to discuss Ticket #${ticket.TicketNumber}.`,
          actorId: senderId,
          actorName: req.user.Name,
          metadata: {
            invitationId: inv._id,
            conversationId: conversation._id,
            ticketId: ticket._id,
            ticketNumber: ticket.TicketNumber,
          },
        });
      }
    }

    await conversation.save();

    if (io) {
      io.in(`user:${String(senderId)}`).socketsJoin(`conv:${String(conversation._id)}`);
    }

    const populatedConv = await CONVERSATION.findById(conversation._id)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo");

    const serialized = await serializeConversationForAgent(populatedConv, senderId);

    await recordChatAuditLog({
      actor: req.user,
      actionType: "TICKET_COLLAB_STARTED",
      conversationId: conversation._id,
      conversationType: "TICKET_COLLABORATION",
      ticketId: ticket._id,
      details: {
        ticketNumber: ticket.TicketNumber,
        invitedUserIds: agents.map((a) => String(a._id)),
      },
    });

    return res.status(201).json({
      success: true,
      message: "Ticket collaboration request sent without changing ticket assignment.",
      conversation: serialized,
      invitations: createdInvitations,
    });
  } catch (error) {
    return next(error);
  }
};

// 21. Get ticket collaboration conversation & status for a ticket
const getTicketCollaboration = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const conversation = await CONVERSATION.findOne({
      conversationType: "TICKET_COLLABORATION",
      relatedTicket: ticketId,
    })
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("createdBy", USER_PUBLIC_FIELDS)
      .populate("relatedTicket", "TicketNumber Subject Priority Status AssignedTo")
      .lean();

    if (!conversation) {
      return res.status(200).json({
        success: true,
        hasAccess: false,
        conversation: null,
        pendingInvitation: null,
      });
    }

    const hasAccess = canAgentAccessConversation(req.user._id, conversation);
    const pendingInvitation = !hasAccess
      ? await CHAT_INVITATION.findOne({
          conversationId: conversation._id,
          receiverId: req.user._id,
          status: "PENDING",
        })
          .populate("senderId", USER_PUBLIC_FIELDS)
          .lean()
      : null;

    return res.status(200).json({
      success: true,
      hasAccess,
      conversation: hasAccess
        ? await serializeConversationForAgent(conversation, req.user._id)
        : null,
      pendingInvitation,
    });
  } catch (error) {
    return next(error);
  }
};

// 22. Initiate Audio / Video / Group Call
const initiateCall = async (req, res, next) => {
  try {
    const callerId = req.user._id;
    const { conversationId, callType = "VIDEO" } = req.body;

    if (!conversationId || !mongoose.Types.ObjectId.isValid(conversationId)) {
      return next(new AppError("Valid conversation ID is required.", 400));
    }

    const normalizedCallType = String(callType).toUpperCase() === "AUDIO" ? "AUDIO" : "VIDEO";
    const conversation = await CONVERSATION.findById(conversationId).populate(
      "participants.userId",
      USER_PUBLIC_FIELDS
    );

    if (!conversation) {
      return next(new AppError("Conversation not found.", 404));
    }
    if (!assertDirectAccessForPrivate(req, conversation)) {
      return next(new AppError("Forbidden during impersonation.", 403));
    }
    if (!canAgentAccessConversation(callerId, conversation)) {
      return next(new AppError("Only accepted participants can start a call.", 403));
    }

    // Reuse an already ringing/active group call if user joins
    const existingActive = await CALL_SESSION.findOne({
      conversationId: conversation._id,
      status: { $in: ["RINGING", "ACTIVE"] },
    });

    if (existingActive) {
      const part = existingActive.participants.find(
        (p) => String(p.userId) === String(callerId)
      );
      if (part) {
        part.status = "JOINED";
        part.joinedAt = part.joinedAt || new Date();
      } else {
        existingActive.participants.push({
          userId: callerId,
          status: "JOINED",
          joinedAt: new Date(),
        });
      }
      await existingActive.save();
      const populatedExisting = await CALL_SESSION.findById(existingActive._id)
        .populate("initiatedBy", USER_PUBLIC_FIELDS)
        .populate("participants.userId", USER_PUBLIC_FIELDS)
        .populate("conversationId", "conversationType name");

      return res.status(200).json({
        success: true,
        callSession: populatedExisting,
        rejoined: true,
      });
    }

    const acceptedPeers = conversation.participants.filter(
      (p) =>
        p.status === "ACCEPTED" &&
        String(p.userId?._id || p.userId) !== String(callerId)
    );

    if (!acceptedPeers.length) {
      return next(
        new AppError("No other accepted participants are available to call yet.", 400)
      );
    }

    const isGroupCall = conversation.conversationType !== "PRIVATE";
    const now = new Date();
    const callSession = await CALL_SESSION.create({
      conversationId: conversation._id,
      initiatedBy: callerId,
      callType: normalizedCallType,
      isGroupCall,
      status: "RINGING",
      startedAt: now,
      participants: [
        { userId: callerId, status: "JOINED", joinedAt: now },
        ...acceptedPeers.map((p) => ({
          userId: p.userId?._id || p.userId,
          status: "RINGING",
        })),
      ],
    });

    const populatedSession = await CALL_SESSION.findById(callSession._id)
      .populate("initiatedBy", USER_PUBLIC_FIELDS)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("conversationId", "conversationType name");

    const io = getIo(req);
    for (const peer of acceptedPeers) {
      const peerId = String(peer.userId?._id || peer.userId);
      if (io) {
        io.to(`user:${peerId}`).emit("call:incoming", {
          callSession: populatedSession,
          conversationId: String(conversation._id),
          conversationName:
            conversation.name || req.user.Name || "Agent Call",
          caller: formatUserWithPresence(req.user),
          callType: normalizedCallType,
          isGroupCall,
        });
      }

      await createAndEmitChatNotification(io, {
        recipientId: peerId,
        recipientRole: "supportAgent",
        type: "CALL_INCOMING",
        title: `Incoming ${normalizedCallType === "VIDEO" ? "Video" : "Audio"} Call`,
        message: `${req.user.Name} is calling you${
          isGroupCall && conversation.name ? ` in "${conversation.name}"` : ""
        }.`,
        actorId: callerId,
        actorName: req.user.Name,
        metadata: {
          callId: callSession._id,
          conversationId: conversation._id,
          callType: normalizedCallType,
          isGroupCall,
        },
      });
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "CALL_STARTED",
      conversationId: conversation._id,
      conversationType: conversation.conversationType,
      details: { callId: callSession._id, callType: normalizedCallType, isGroupCall },
    });

    return res.status(201).json({
      success: true,
      callSession: populatedSession,
    });
  } catch (error) {
    return next(error);
  }
};

// 23. Get call session details
const getCallSession = async (req, res, next) => {
  try {
    const { callId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(callId)) {
      return next(new AppError("Invalid call ID.", 400));
    }

    const callSession = await CALL_SESSION.findById(callId)
      .populate("initiatedBy", USER_PUBLIC_FIELDS)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("conversationId", "conversationType name participants status");

    if (!callSession) {
      return next(new AppError("Call session not found.", 404));
    }

    if (!assertDirectAccessForPrivate(req, callSession.conversationId)) {
      return next(new AppError("Forbidden during impersonation.", 403));
    }

    if (!canAgentAccessConversation(req.user._id, callSession.conversationId)) {
      return next(new AppError("Access denied for this call session.", 403));
    }

    return res.status(200).json({
      success: true,
      callSession,
    });
  } catch (error) {
    return next(error);
  }
};

// 24. End or Leave call
const endCall = async (req, res, next) => {
  try {
    const { callId } = req.params;
    const { reason = "ended" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(callId)) {
      return next(new AppError("Invalid call ID.", 400));
    }

    const callSession = await CALL_SESSION.findById(callId);
    if (!callSession) {
      return next(new AppError("Call session not found.", 404));
    }

    const conversation = await CONVERSATION.findById(callSession.conversationId);
    if (!canAgentAccessConversation(req.user._id, conversation)) {
      return next(new AppError("Access denied.", 403));
    }

    const now = new Date();
    const userPart = callSession.participants.find(
      (p) => String(p.userId) === String(req.user._id)
    );
    if (userPart) {
      userPart.status = reason === "declined" ? "DECLINED" : "LEFT";
      userPart.leftAt = now;
    }

    const remainingJoined = callSession.participants.filter((p) => p.status === "JOINED");
    const shouldEndWholeCall =
      !callSession.isGroupCall ||
      reason === "end_all" ||
      remainingJoined.length === 0 ||
      (callSession.status === "RINGING" && String(callSession.initiatedBy) === String(req.user._id));

    const io = getIo(req);

    if (shouldEndWholeCall && !["ENDED", "REJECTED", "MISSED"].includes(callSession.status)) {
      callSession.status =
        reason === "declined" && remainingJoined.length === 0
          ? "REJECTED"
          : reason === "missed"
            ? "MISSED"
            : "ENDED";
      callSession.endedAt = now;

      for (const p of callSession.participants) {
        if (p.status === "RINGING") {
          p.status = "MISSED";
          p.leftAt = now;
        }
      }

      await callSession.save();

      if (io) {
        io.to(`conv:${String(callSession.conversationId)}`).emit("call:ended", {
          callId: callSession._id,
          conversationId: String(callSession.conversationId),
          endedBy: String(req.user._id),
          status: callSession.status,
          endedAt: now.toISOString(),
        });
        for (const p of callSession.participants) {
          io.to(`user:${String(p.userId)}`).emit("call:ended", {
            callId: callSession._id,
            conversationId: String(callSession.conversationId),
            endedBy: String(req.user._id),
            status: callSession.status,
          });
        }
      }
    } else {
      await callSession.save();
      if (io) {
        io.to(`call:${String(callSession._id)}`).emit("call:participant-left", {
          callId: callSession._id,
          userId: String(req.user._id),
          reason,
        });
      }
    }

    await recordChatAuditLog({
      actor: req.user,
      actionType: "CALL_ENDED",
      conversationId: callSession.conversationId,
      conversationType: conversation?.conversationType || null,
      details: { callId: callSession._id, status: callSession.status, reason },
    });

    return res.status(200).json({
      success: true,
      callSession,
    });
  } catch (error) {
    return next(error);
  }
};

// 25. Call History for agent's accepted conversations
const getCallHistory = async (req, res, next) => {
  try {
    const userId = req.user._id;
    const convQuery = {
      participants: { $elemMatch: { userId, status: "ACCEPTED" } },
    };
    if (req.impersonation?.isImpersonating) {
      convQuery.conversationType = { $ne: "PRIVATE" };
    }

    const myConvs = await CONVERSATION.find(convQuery).select("_id").lean();
    const convIds = myConvs.map((c) => c._id);

    const calls = await CALL_SESSION.find({
      conversationId: { $in: convIds },
    })
      .populate("initiatedBy", USER_PUBLIC_FIELDS)
      .populate("participants.userId", USER_PUBLIC_FIELDS)
      .populate("conversationId", "conversationType name")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.status(200).json({
      success: true,
      calls,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  searchAgents,
  getOnlineAgents,
  getMyConversations,
  getConversationDetails,
  startOrGetPrivateConversation,
  createPrivateInvitation,
  createGroupConversation,
  updateGroupDetails,
  addGroupMembers,
  removeGroupMember,
  leaveGroup,
  getPendingInvitations,
  acceptInvitation,
  rejectInvitation,
  cancelInvitation,
  getMessages,
  sendMessage,
  editMessage,
  deleteMessage,
  markConversationRead,
  createTicketCollaboration,
  getTicketCollaboration,
  initiateCall,
  getCallSession,
  endCall,
  getCallHistory,
  createMessageRecord,
};
