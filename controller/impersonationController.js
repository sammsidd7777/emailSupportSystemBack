const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const USER = require("../module/userSchema");
const IMPERSONATION_REQUEST = require("../module/impersonationRequestSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const IMPERSONATION_AUDIT_LOG = require("../module/impersonationAuditLogSchema");
const AppError = require("../utils/AppError");
const {
  IMPERSONATION_REQUEST_TTL_MS,
  IMPERSONATION_APPROVAL_CLAIM_TTL_MS,
  IMPERSONATION_SESSION_TTL_MS,
  IMPERSONATION_COOKIE_NAME,
  getCookieOptions,
  hashToken,
  sanitizeUser,
  recordAuditLog,
  createNotification,
  terminateSession,
  expireStaleRecords,
} = require("../utils/impersonationHelpers");

// GET /api/impersonation/session
const getSessionStatus = async (req, res, next) => {
  try {
    if (req.impersonation?.isImpersonating) {
      const { session, admin, agent } = req.impersonation;
      return res.status(200).json({
        success: true,
        authenticated: true,
        isImpersonating: true,
        user: agent,
        admin,
        session: {
          _id: session._id,
          RequestId: session.RequestId,
          Reason: session.Reason,
          StartedAt: session.StartedAt,
          ExpiresAt: session.ExpiresAt,
          Status: session.Status,
        },
      });
    }

    await expireStaleRecords({
      $or: [{ AdminId: req.authUser._id }, { AgentId: req.authUser._id }],
    });

    return res.status(200).json({
      success: true,
      authenticated: true,
      isImpersonating: false,
      impersonationEnded: Boolean(req.impersonationEnded),
      endReason: req.impersonationEnded?.endReason || null,
      message: req.impersonationEnded?.message || null,
      user: req.authUser,
      admin: null,
      session: null,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/impersonation/request (Admin only, non-impersonating)
const requestAgentAccess = async (req, res, next) => {
  try {
    const admin = req.authUser;
    const { agentId, reason } = req.body;

    if (!agentId || !mongoose.Types.ObjectId.isValid(agentId)) {
      return next(new AppError("A valid Agent ID is required.", 400));
    }

    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (cleanReason.length < 3) {
      return next(
        new AppError("Please provide a clear reason (at least 3 characters).", 400)
      );
    }
    if (cleanReason.length > 500) {
      return next(
        new AppError("Reason cannot exceed 500 characters.", 400)
      );
    }

    if (String(agentId) === String(admin._id)) {
      return next(new AppError("You cannot request access to your own account.", 400));
    }

    const agentDoc = await USER.findById(agentId);
    if (!agentDoc || agentDoc.Role !== "supportAgent") {
      return next(new AppError("Target support agent not found.", 404));
    }
    if (agentDoc.Status === false) {
      return next(
        new AppError("Cannot request access to a deactivated agent account.", 400)
      );
    }

    await expireStaleRecords({
      $or: [{ AdminId: admin._id }, { AgentId: agentDoc._id }],
    });

    const duplicateForAgent = await IMPERSONATION_REQUEST.findOne({
      AdminId: admin._id,
      AgentId: agentDoc._id,
      Status: { $in: ["pending", "approved", "active"] },
    });

    if (duplicateForAgent) {
      return next(
        new AppError(
          `An active or ${duplicateForAgent.Status} access request already exists for ${agentDoc.Name}.`,
          409
        )
      );
    }

    const otherActiveOrApproved = await IMPERSONATION_REQUEST.findOne({
      AdminId: admin._id,
      Status: { $in: ["approved", "active"] },
    });

    if (otherActiveOrApproved) {
      return next(
        new AppError(
          `You already have an ${otherActiveOrApproved.Status} access session with ${otherActiveOrApproved.AgentName}. Exit it before switching to another agent.`,
          409
        )
      );
    }

    const requestExpiresAt = new Date(Date.now() + IMPERSONATION_REQUEST_TTL_MS);

    const requestDoc = await IMPERSONATION_REQUEST.create({
      AdminId: admin._id,
      AdminName: admin.Name,
      AdminEmail: admin.Email,
      AdminAvatar: admin.Avatar || null,
      AgentId: agentDoc._id,
      AgentName: agentDoc.Name,
      AgentEmail: agentDoc.Email,
      Reason: cleanReason,
      Status: "pending",
      RequestExpiresAt: requestExpiresAt,
    });

    await recordAuditLog({
      requestId: requestDoc._id,
      adminId: admin._id,
      adminName: admin.Name,
      agentId: agentDoc._id,
      agentName: agentDoc.Name,
      eventType: "request_created",
      reason: cleanReason,
      actionDetails: {
        description: `Access request sent to ${agentDoc.Name}`,
      },
    });

    await createNotification({
      recipientId: agentDoc._id,
      recipientRole: "supportAgent",
      type: "IMPERSONATION_REQUEST_RECEIVED",
      title: "Admin Access Request",
      message: `${admin.Name} requested temporary access to your account: "${cleanReason}"`,
      relatedRequestId: requestDoc._id,
      actorId: admin._id,
      actorName: admin.Name,
      metadata: {
        adminName: admin.Name,
        adminEmail: admin.Email,
        adminAvatar: admin.Avatar || null,
        reason: cleanReason,
        requestExpiresAt,
      },
    });

    return res.status(201).json({
      success: true,
      message: `Access request sent to ${agentDoc.Name}.`,
      request: requestDoc,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/impersonation/admin/requests
const getAdminRequests = async (req, res, next) => {
  try {
    const adminId = req.authUser._id;
    await expireStaleRecords({ AdminId: adminId });

    const requests = await IMPERSONATION_REQUEST.find({ AdminId: adminId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const latestByAgent = {};
    for (const item of requests) {
      const key = String(item.AgentId);
      if (!latestByAgent[key]) {
        latestByAgent[key] = item;
      }
    }

    const approvedRequest =
      requests.find((item) => item.Status === "approved") || null;

    const activeSession = await IMPERSONATION_SESSION.findOne({
      AdminId: adminId,
      Status: "active",
    })
      .select("-TokenHash")
      .lean();

    return res.status(200).json({
      success: true,
      requests,
      latestByAgent,
      approvedRequest,
      activeSession,
    });
  } catch (error) {
    return next(error);
  }
};

// PATCH /api/impersonation/requests/:requestId/cancel
const cancelRequest = async (req, res, next) => {
  try {
    const { requestId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return next(new AppError("Invalid request ID.", 400));
    }

    await expireStaleRecords({ AdminId: req.authUser._id });

    const updated = await IMPERSONATION_REQUEST.findOneAndUpdate(
      {
        _id: requestId,
        AdminId: req.authUser._id,
        Status: "pending",
      },
      {
        $set: {
          Status: "cancelled",
          EndedAt: new Date(),
          EndReason: "cancelled",
        },
      },
      { new: true }
    );

    if (!updated) {
      return next(
        new AppError("Pending access request not found or already resolved.", 404)
      );
    }

    await recordAuditLog({
      requestId: updated._id,
      adminId: updated.AdminId,
      adminName: updated.AdminName,
      agentId: updated.AgentId,
      agentName: updated.AgentName,
      eventType: "request_cancelled",
      reason: updated.Reason,
      actionDetails: {
        description: `Admin ${updated.AdminName} cancelled the pending request`,
      },
    });

    await createNotification({
      recipientId: updated.AgentId,
      recipientRole: "supportAgent",
      type: "IMPERSONATION_REQUEST_CANCELLED",
      title: "Access Request Cancelled",
      message: `${updated.AdminName} cancelled the temporary access request.`,
      relatedRequestId: updated._id,
      actorId: updated.AdminId,
      actorName: updated.AdminName,
    });

    return res.status(200).json({
      success: true,
      message: "Access request cancelled.",
      request: updated,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/impersonation/sessions/:requestId/activate
const activateApprovedSession = async (req, res, next) => {
  try {
    const { requestId } = req.params;
    const admin = req.authUser;

    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return next(new AppError("Invalid request ID.", 400));
    }

    await expireStaleRecords({ AdminId: admin._id });

    const now = new Date();
    const claimedRequest = await IMPERSONATION_REQUEST.findOneAndUpdate(
      {
        _id: requestId,
        AdminId: admin._id,
        Status: "approved",
        RequestExpiresAt: { $gt: now },
      },
      {
        $set: {
          Status: "active",
          ActivatedAt: now,
        },
      },
      { new: true }
    );

    if (!claimedRequest) {
      return next(
        new AppError(
          "Approved access request was not found, has expired, or was already used.",
          409
        )
      );
    }

    const agentDoc = await USER.findById(claimedRequest.AgentId);
    if (!agentDoc || agentDoc.Role !== "supportAgent" || agentDoc.Status === false) {
      await IMPERSONATION_REQUEST.findByIdAndUpdate(claimedRequest._id, {
        $set: {
          Status: "ended",
          EndedAt: new Date(),
          EndReason: "invalidated",
        },
      });
      return next(new AppError("Target support agent account is unavailable.", 400));
    }

    const jti = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + IMPERSONATION_SESSION_TTL_MS);

    const session = await IMPERSONATION_SESSION.create({
      RequestId: claimedRequest._id,
      AdminId: admin._id,
      AdminName: admin.Name,
      AdminEmail: admin.Email,
      AgentId: agentDoc._id,
      AgentName: agentDoc.Name,
      AgentEmail: agentDoc.Email,
      Reason: claimedRequest.Reason,
      TokenHash: hashToken(jti),
      Status: "active",
      RequestCreatedAt: claimedRequest.createdAt,
      ApprovedAt: claimedRequest.RespondedAt,
      StartedAt: now,
      ExpiresAt: expiresAt,
    });

    claimedRequest.SessionId = session._id;
    claimedRequest.SessionExpiresAt = expiresAt;
    await claimedRequest.save();

    await recordAuditLog({
      requestId: claimedRequest._id,
      sessionId: session._id,
      adminId: admin._id,
      adminName: admin.Name,
      agentId: agentDoc._id,
      agentName: agentDoc.Name,
      eventType: "session_started",
      reason: claimedRequest.Reason,
      actionDetails: {
        description: `Impersonation session started for ${agentDoc.Name}`,
      },
    });

    await createNotification({
      recipientId: agentDoc._id,
      recipientRole: "supportAgent",
      type: "IMPERSONATION_SESSION_STARTED",
      title: "Admin Access Session Active",
      message: `${admin.Name} started temporary access to your workspace (expires in 15 minutes).`,
      relatedRequestId: claimedRequest._id,
      relatedSessionId: session._id,
      actorId: admin._id,
      actorName: admin.Name,
    });

    await createNotification({
      recipientId: admin._id,
      recipientRole: "admin",
      type: "IMPERSONATION_SESSION_STARTED",
      title: "Agent Access Started",
      message: `Now viewing workspace as ${agentDoc.Name} for up to 15 minutes.`,
      relatedRequestId: claimedRequest._id,
      relatedSessionId: session._id,
      actorId: agentDoc._id,
      actorName: agentDoc.Name,
    });

    const signedCookie = jwt.sign(
      {
        type: "impersonation",
        sid: String(session._id),
        adminId: String(admin._id),
        agentId: String(agentDoc._id),
        jti,
      },
      process.env.JWT_SECRET,
      { expiresIn: "15m" }
    );

    res.cookie(
      IMPERSONATION_COOKIE_NAME,
      signedCookie,
      getCookieOptions(IMPERSONATION_SESSION_TTL_MS)
    );

    return res.status(200).json({
      success: true,
      message: `Switched to ${agentDoc.Name}'s workspace.`,
      user: sanitizeUser(agentDoc),
      admin,
      session: {
        _id: session._id,
        RequestId: session.RequestId,
        Reason: session.Reason,
        StartedAt: session.StartedAt,
        ExpiresAt: session.ExpiresAt,
        Status: session.Status,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/impersonation/agent/requests
const getAgentRequests = async (req, res, next) => {
  try {
    const agentId = req.user._id;
    await expireStaleRecords({ AgentId: agentId });

    const pendingRequests = await IMPERSONATION_REQUEST.find({
      AgentId: agentId,
      Status: "pending",
    })
      .sort({ createdAt: -1 })
      .lean();

    const activeSession = await IMPERSONATION_SESSION.findOne({
      AgentId: agentId,
      Status: "active",
    })
      .select("-TokenHash")
      .lean();

    const history = await IMPERSONATION_REQUEST.find({
      AgentId: agentId,
      Status: { $ne: "pending" },
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return res.status(200).json({
      success: true,
      pendingRequests,
      activeSession,
      history,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/impersonation/requests/:requestId/respond
const respondToRequest = async (req, res, next) => {
  try {
    const { requestId } = req.params;
    const { action } = req.body;
    const agent = req.user;

    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return next(new AppError("Invalid request ID.", 400));
    }

    if (!["accept", "reject"].includes(action)) {
      return next(new AppError("Action must be 'accept' or 'reject'.", 400));
    }

    await expireStaleRecords({ AgentId: agent._id });

    const requestDoc = await IMPERSONATION_REQUEST.findById(requestId);
    if (!requestDoc) {
      return next(new AppError("Access request not found.", 404));
    }

    if (String(requestDoc.AgentId) !== String(agent._id)) {
      return next(
        new AppError("Only the selected agent can respond to this request.", 403)
      );
    }

    if (requestDoc.Status !== "pending") {
      return next(
        new AppError(
          `This request cannot be modified because it is already ${requestDoc.Status}.`,
          400
        )
      );
    }

    const now = new Date();
    if (new Date(requestDoc.RequestExpiresAt).getTime() <= now.getTime()) {
      requestDoc.Status = "expired";
      requestDoc.EndedAt = now;
      requestDoc.EndReason = "request_expired";
      await requestDoc.save();
      return next(new AppError("This access request has expired.", 400));
    }

    if (action === "accept") {
      requestDoc.Status = "approved";
      requestDoc.RespondedAt = now;
      requestDoc.RequestExpiresAt = new Date(
        now.getTime() + IMPERSONATION_APPROVAL_CLAIM_TTL_MS
      );
      await requestDoc.save();

      await recordAuditLog({
        requestId: requestDoc._id,
        adminId: requestDoc.AdminId,
        adminName: requestDoc.AdminName,
        agentId: agent._id,
        agentName: agent.Name,
        eventType: "request_approved",
        reason: requestDoc.Reason,
        actionDetails: {
          description: `${agent.Name} approved the access request`,
        },
      });

      await createNotification({
        recipientId: requestDoc.AdminId,
        recipientRole: "admin",
        type: "IMPERSONATION_REQUEST_ACCEPTED",
        title: "Agent Access Approved",
        message: `${agent.Name} approved your temporary access request.`,
        relatedRequestId: requestDoc._id,
        actorId: agent._id,
        actorName: agent.Name,
      });

      return res.status(200).json({
        success: true,
        message: "Access request approved.",
        request: requestDoc,
      });
    }

    requestDoc.Status = "rejected";
    requestDoc.RespondedAt = now;
    requestDoc.EndedAt = now;
    requestDoc.EndReason = "rejected";
    await requestDoc.save();

    await recordAuditLog({
      requestId: requestDoc._id,
      adminId: requestDoc.AdminId,
      adminName: requestDoc.AdminName,
      agentId: agent._id,
      agentName: agent.Name,
      eventType: "request_rejected",
      reason: requestDoc.Reason,
      actionDetails: {
        description: `${agent.Name} rejected the access request`,
      },
    });

    await createNotification({
      recipientId: requestDoc.AdminId,
      recipientRole: "admin",
      type: "IMPERSONATION_REQUEST_REJECTED",
      title: "Agent Access Rejected",
      message: `${agent.Name} declined your access request.`,
      relatedRequestId: requestDoc._id,
      actorId: agent._id,
      actorName: agent.Name,
    });

    return res.status(200).json({
      success: true,
      message: "Access request rejected.",
      request: requestDoc,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/impersonation/sessions/:sessionId/revoke
const revokeActiveSession = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const agent = req.user;

    if (!mongoose.Types.ObjectId.isValid(sessionId)) {
      return next(new AppError("Invalid session ID.", 400));
    }

    const session = await IMPERSONATION_SESSION.findById(sessionId);
    if (!session) {
      return next(new AppError("Impersonation session not found.", 404));
    }

    if (String(session.AgentId) !== String(agent._id)) {
      return next(
        new AppError("Only the target agent can revoke this session.", 403)
      );
    }

    if (session.Status !== "active") {
      return next(new AppError("This session is no longer active.", 400));
    }

    const updated = await terminateSession(session, {
      status: "revoked",
      endReason: "agent_revoked",
      revokedBy: agent._id,
    });

    return res.status(200).json({
      success: true,
      message: "Admin access revoked immediately.",
      session: {
        _id: updated._id,
        Status: updated.Status,
        RevokedAt: updated.RevokedAt,
        EndedAt: updated.EndedAt,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/impersonation/exit
const exitImpersonation = async (req, res, next) => {
  try {
    if (req.impersonation?.isImpersonating && req.impersonation.session) {
      await terminateSession(req.impersonation.session, {
        status: "ended",
        endReason: "manual_exit",
      });
    }

    res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());

    return res.status(200).json({
      success: true,
      message: "Exited agent view and restored admin session.",
      user: req.authUser,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/impersonation/audit-logs (Admin only, non-impersonating)
const getAuditLogs = async (req, res, next) => {
  try {
    await expireStaleRecords();

    const { status = "all", agentId, search = "" } = req.query;
    const filter = {};

    if (status && status !== "all") {
      filter.Status = status;
    }
    if (agentId && mongoose.Types.ObjectId.isValid(agentId)) {
      filter.AgentId = agentId;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      filter.$or = [
        { AdminName: { $regex: q, $options: "i" } },
        { AgentName: { $regex: q, $options: "i" } },
        { Reason: { $regex: q, $options: "i" } },
      ];
    }

    const requests = await IMPERSONATION_REQUEST.find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const requestIds = requests.map((r) => r._id);

    const [sessions, events, allCounts] = await Promise.all([
      IMPERSONATION_SESSION.find({ RequestId: { $in: requestIds } })
        .select("-TokenHash")
        .lean(),
      IMPERSONATION_AUDIT_LOG.find({ RequestId: { $in: requestIds } })
        .sort({ CreatedAt: 1 })
        .lean(),
      IMPERSONATION_REQUEST.aggregate([
        { $group: { _id: "$Status", count: { $sum: 1 } } },
      ]),
    ]);

    const sessionByRequest = new Map(
      sessions.map((s) => [String(s.RequestId), s])
    );

    const eventsByRequest = new Map();
    for (const ev of events) {
      const key = String(ev.RequestId);
      if (!eventsByRequest.has(key)) eventsByRequest.set(key, []);
      eventsByRequest.get(key).push(ev);
    }

    const records = requests.map((reqDoc) => {
      const session = sessionByRequest.get(String(reqDoc._id)) || null;
      const timeline = eventsByRequest.get(String(reqDoc._id)) || [];
      const actions = timeline.filter((e) =>
        ["session_action", "sensitive_action_blocked"].includes(e.EventType)
      );
      return {
        ...reqDoc,
        session,
        timeline,
        actions,
        actionCount: actions.length,
      };
    });

    const summary = {
      total: 0,
      pending: 0,
      active: 0,
      ended: 0,
      rejected: 0,
      revoked: 0,
      expired: 0,
    };
    for (const row of allCounts) {
      summary.total += row.count;
      if (Object.prototype.hasOwnProperty.call(summary, row._id)) {
        summary[row._id] = row.count;
      }
    }

    return res.status(200).json({
      success: true,
      records,
      summary,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getSessionStatus,
  requestAgentAccess,
  getAdminRequests,
  cancelRequest,
  activateApprovedSession,
  getAgentRequests,
  respondToRequest,
  revokeActiveSession,
  exitImpersonation,
  getAuditLogs,
};
