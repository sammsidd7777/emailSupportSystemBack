const crypto = require("crypto");
const IMPERSONATION_REQUEST = require("../module/impersonationRequestSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const IMPERSONATION_AUDIT_LOG = require("../module/impersonationAuditLogSchema");
const NOTIFICATION = require("../module/notificationSchema");

const IMPERSONATION_REQUEST_TTL_MS = 15 * 60 * 1000;
const IMPERSONATION_APPROVAL_CLAIM_TTL_MS = 5 * 60 * 1000;
const IMPERSONATION_SESSION_TTL_MS = 15 * 60 * 1000;

const IMPERSONATION_COOKIE_NAME = "impersonationToken";

function getCookieOptions(maxAge) {
  const isProduction = process.env.NODE_ENV === "production";
  const opts = {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? "none" : "lax",
    path: "/",
  };
  if (maxAge !== undefined) {
    opts.maxAge = maxAge;
  }
  return opts;
}

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

function sanitizeUser(user) {
  if (!user) return null;
  const plain = typeof user.toObject === "function" ? user.toObject() : user;
  return {
    _id: plain._id,
    id: plain._id,
    Name: plain.Name,
    Email: plain.Email,
    Phone: plain.Phone,
    Role: plain.Role,
    AgentRole: plain.AgentRole,
    Status: plain.Status,
    IsVerified: plain.IsVerified,
    Avatar: plain.Avatar || null,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
}

async function recordAuditLog({
  requestId,
  sessionId = null,
  adminId,
  adminName,
  agentId,
  agentName,
  eventType,
  reason = "",
  actionDetails = {},
}) {
  try {
    await IMPERSONATION_AUDIT_LOG.create({
      RequestId: requestId,
      SessionId: sessionId,
      AdminId: adminId,
      AdminName: adminName,
      AgentId: agentId,
      AgentName: agentName,
      EventType: eventType,
      Reason: reason,
      ActionDetails: {
        method: actionDetails.method || null,
        path: actionDetails.path || null,
        description: actionDetails.description || null,
        statusCode: actionDetails.statusCode ?? null,
      },
      CreatedAt: new Date(),
    });
  } catch (err) {
    console.error("Audit log error:", err.message);
  }
}

async function createNotification({
  recipientId,
  recipientRole,
  type,
  title,
  message,
  relatedRequestId = null,
  relatedSessionId = null,
  actorId = null,
  actorName = null,
  metadata = {},
}) {
  try {
    return await NOTIFICATION.create({
      RecipientId: recipientId,
      RecipientRole: recipientRole,
      Type: type,
      Title: title,
      Message: message,
      RelatedRequestId: relatedRequestId,
      RelatedSessionId: relatedSessionId,
      ActorId: actorId,
      ActorName: actorName,
      Metadata: metadata,
    });
  } catch (err) {
    console.error("Notification creation error:", err.message);
    return null;
  }
}

async function terminateSession(
  session,
  { status, endReason, revokedBy = null, notifyAdmin = true, notifyAgent = true }
) {
  if (!session) return null;

  const now = new Date();
  const updated = await IMPERSONATION_SESSION.findOneAndUpdate(
    { _id: session._id, Status: "active" },
    {
      $set: {
        Status: status,
        EndedAt: now,
        EndReason: endReason,
        TokenHash: "",
        ...(revokedBy ? { RevokedBy: revokedBy, RevokedAt: now } : {}),
      },
    },
    { new: true }
  );

  if (!updated) {
    return IMPERSONATION_SESSION.findById(session._id);
  }

  await IMPERSONATION_REQUEST.findByIdAndUpdate(updated.RequestId, {
    $set: {
      Status: status,
      EndedAt: now,
      EndReason: endReason,
    },
  });

  const eventMap = {
    ended: "session_ended",
    revoked: "session_revoked",
    expired: "session_expired",
  };

  await recordAuditLog({
    requestId: updated.RequestId,
    sessionId: updated._id,
    adminId: updated.AdminId,
    adminName: updated.AdminName,
    agentId: updated.AgentId,
    agentName: updated.AgentName,
    eventType: eventMap[status] || "session_ended",
    reason: updated.Reason,
    actionDetails: {
      description: `Session ${status} (${endReason})`,
    },
  });

  if (status === "revoked") {
    if (notifyAdmin) {
      await createNotification({
        recipientId: updated.AdminId,
        recipientRole: "admin",
        type: "IMPERSONATION_SESSION_REVOKED",
        title: "Agent Access Revoked",
        message: `${updated.AgentName} revoked your temporary access session.`,
        relatedRequestId: updated.RequestId,
        relatedSessionId: updated._id,
        actorId: updated.AgentId,
        actorName: updated.AgentName,
      });
    }
    if (notifyAgent) {
      await createNotification({
        recipientId: updated.AgentId,
        recipientRole: "supportAgent",
        type: "IMPERSONATION_SESSION_REVOKED",
        title: "Access Session Revoked",
        message: `You revoked temporary access for Admin ${updated.AdminName}.`,
        relatedRequestId: updated.RequestId,
        relatedSessionId: updated._id,
        actorId: updated.AgentId,
        actorName: updated.AgentName,
      });
    }
  } else if (status === "expired") {
    if (notifyAdmin) {
      await createNotification({
        recipientId: updated.AdminId,
        recipientRole: "admin",
        type: "IMPERSONATION_SESSION_EXPIRED",
        title: "Agent Access Session Expired",
        message: `Your 15-minute access session for ${updated.AgentName} has expired.`,
        relatedRequestId: updated.RequestId,
        relatedSessionId: updated._id,
        actorId: updated.AdminId,
        actorName: updated.AdminName,
      });
    }
    if (notifyAgent) {
      await createNotification({
        recipientId: updated.AgentId,
        recipientRole: "supportAgent",
        type: "IMPERSONATION_SESSION_EXPIRED",
        title: "Admin Access Session Expired",
        message: `Temporary access for Admin ${updated.AdminName} expired after 15 minutes.`,
        relatedRequestId: updated.RequestId,
        relatedSessionId: updated._id,
        actorId: updated.AdminId,
        actorName: updated.AdminName,
      });
    }
  } else if (status === "ended" && notifyAgent) {
    await createNotification({
      recipientId: updated.AgentId,
      recipientRole: "supportAgent",
      type: "IMPERSONATION_SESSION_ENDED",
      title: "Admin Access Session Ended",
      message: `Admin ${updated.AdminName} exited temporary access to your account.`,
      relatedRequestId: updated.RequestId,
      relatedSessionId: updated._id,
      actorId: updated.AdminId,
      actorName: updated.AdminName,
    });
  }

  return updated;
}

async function expireStaleRecords(scopeFilter = {}) {
  const now = new Date();

  const staleRequests = await IMPERSONATION_REQUEST.find({
    ...scopeFilter,
    Status: { $in: ["pending", "approved"] },
    RequestExpiresAt: { $lte: now },
  });

  for (const reqDoc of staleRequests) {
    const transitioned = await IMPERSONATION_REQUEST.findOneAndUpdate(
      { _id: reqDoc._id, Status: { $in: ["pending", "approved"] } },
      {
        $set: {
          Status: "expired",
          EndedAt: now,
          EndReason: "request_expired",
        },
      },
      { new: true }
    );

    if (transitioned) {
      await recordAuditLog({
        requestId: transitioned._id,
        adminId: transitioned.AdminId,
        adminName: transitioned.AdminName,
        agentId: transitioned.AgentId,
        agentName: transitioned.AgentName,
        eventType: "request_expired",
        reason: transitioned.Reason,
        actionDetails: {
          description: "Access request expired before session activation",
        },
      });
      await createNotification({
        recipientId: transitioned.AdminId,
        recipientRole: "admin",
        type: "IMPERSONATION_SESSION_EXPIRED",
        title: "Access Request Expired",
        message: `Your access request for ${transitioned.AgentName} expired.`,
        relatedRequestId: transitioned._id,
        actorId: transitioned.AgentId,
        actorName: transitioned.AgentName,
      });
    }
  }

  const staleSessions = await IMPERSONATION_SESSION.find({
    ...scopeFilter,
    Status: "active",
    ExpiresAt: { $lte: now },
  });

  for (const session of staleSessions) {
    await terminateSession(session, {
      status: "expired",
      endReason: "expired",
    });
  }
}

module.exports = {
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
};
