const jwt = require("jsonwebtoken");
const AppError = require("../utils/AppError");
const USER = require("../module/userSchema");
const AGENT_SESSION = require("../module/agentSessionSchema");
const IMPERSONATION_SESSION = require("../module/impersonationSessionSchema");
const { computeAgentAvailability, emitAvailabilityUpdate } = require("../utils/agentAvailability");
const {
  IMPERSONATION_COOKIE_NAME,
  getCookieOptions,
  hashToken,
  sanitizeUser,
  recordAuditLog,
  terminateSession,
} = require("../utils/impersonationHelpers");

const SKIP_AUDIT_PREFIXES = [
  "/api/impersonation/session",
  "/api/impersonation/admin",
  "/api/impersonation/agent",
  "/api/notifications",
];

function createImpersonationEndedError(message, endReason) {
  const err = new AppError(message, 401);
  err.code = "IMPERSONATION_ENDED";
  err.impersonationEnded = true;
  err.endReason = endReason || "ended";
  return err;
}

const protect = async (req, res, next) => {
  try {
    const token = req?.cookies?.token || req?.cookies?.jwt;

    if (!token) {
      return next(new AppError("please login again", 401));
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.sid) {
      const authSession = await AGENT_SESSION.findOne({ sessionId: decoded.sid });
      if (authSession) {
        if (authSession.status === "LOGGED_OUT") {
          res.clearCookie("token", getCookieOptions());
          return next(new AppError("Session logged out. Please login again.", 401));
        }
        if (
          authSession.status === "EXPIRED" ||
          new Date(authSession.expiresAt).getTime() <= Date.now()
        ) {
          if (authSession.status !== "EXPIRED") {
            authSession.status = "EXPIRED";
            await authSession.save();
          }
          res.clearCookie("token", getCookieOptions());
          if (req.app?.get("io")) {
            computeAgentAvailability(decoded.id)
              .then((av) => emitAvailabilityUpdate(req.app.get("io"), av))
              .catch(() => {});
          }
          return next(new AppError("Session expired. Please login again.", 401));
        }
      }
    }

    const primaryUser = await USER.findById(decoded.id);

    if (!primaryUser || primaryUser.Status === false) {
      return next(new AppError("User not found", 401));
    }

    const safePrimary = sanitizeUser(primaryUser);
    req.authUser = safePrimary;
    req.user = safePrimary;
    req.impersonation = { isImpersonating: false };

    const impToken = req?.cookies?.[IMPERSONATION_COOKIE_NAME];
    if (!impToken) {
      return next();
    }

    const isSessionCheckRoute =
      req.originalUrl && req.originalUrl.startsWith("/api/impersonation/session");

    let impDecoded;
    try {
      impDecoded = jwt.verify(impToken, process.env.JWT_SECRET);
    } catch {
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason: "expired",
          message: "Impersonation session expired.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          "Impersonation session is invalid or expired.",
          "expired"
        )
      );
    }

    if (
      impDecoded.type !== "impersonation" ||
      String(impDecoded.adminId) !== String(primaryUser._id) ||
      primaryUser.Role !== "admin"
    ) {
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason: "invalidated",
          message: "Impersonation session is no longer valid.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          "Invalid impersonation session.",
          "invalidated"
        )
      );
    }

    const session = await IMPERSONATION_SESSION.findById(impDecoded.sid);

    if (
      !session ||
      String(session.AdminId) !== String(primaryUser._id) ||
      !session.TokenHash ||
      session.TokenHash !== hashToken(impDecoded.jti)
    ) {
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      const endReason = session?.EndReason || session?.Status || "invalidated";
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason,
          message:
            endReason === "agent_revoked" || session?.Status === "revoked"
              ? "Agent revoked your temporary access."
              : "Impersonation session has ended.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          session?.Status === "revoked"
            ? "Agent revoked your temporary access."
            : "Impersonation session has ended.",
          endReason
        )
      );
    }

    if (session.Status !== "active") {
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      const endReason = session.EndReason || session.Status;
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason,
          message:
            session.Status === "revoked"
              ? "Agent revoked your temporary access."
              : "Impersonation session has ended.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          session.Status === "revoked"
            ? "Agent revoked your temporary access."
            : "Impersonation session has ended.",
          endReason
        )
      );
    }

    if (new Date(session.ExpiresAt).getTime() <= Date.now()) {
      await terminateSession(session, {
        status: "expired",
        endReason: "expired",
      });
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason: "expired",
          message: "15-minute impersonation session expired.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          "15-minute impersonation session expired.",
          "expired"
        )
      );
    }

    const agent = await USER.findById(session.AgentId);
    if (!agent || agent.Role !== "supportAgent" || agent.Status === false) {
      await terminateSession(session, {
        status: "ended",
        endReason: "invalidated",
      });
      res.clearCookie(IMPERSONATION_COOKIE_NAME, getCookieOptions());
      if (isSessionCheckRoute) {
        req.impersonationEnded = {
          endReason: "invalidated",
          message: "Target agent account is unavailable.",
        };
        return next();
      }
      return next(
        createImpersonationEndedError(
          "Target agent account is unavailable.",
          "invalidated"
        )
      );
    }

    const safeAgent = sanitizeUser(agent);
    req.user = safeAgent;
    req.originalAdmin = safePrimary;
    req.impersonation = {
      isImpersonating: true,
      session,
      admin: safePrimary,
      agent: safeAgent,
    };

    const url = req.originalUrl || req.url || "";
    const shouldAudit =
      !SKIP_AUDIT_PREFIXES.some((prefix) => url.startsWith(prefix)) &&
      (req.method !== "GET" || url.startsWith("/api/agent/tickets/"));

    if (shouldAudit) {
      res.on("finish", () => {
        if (url.startsWith("/api/impersonation/exit")) return;
        const eventType =
          res.statusCode === 403 ? "sensitive_action_blocked" : "session_action";
        recordAuditLog({
          requestId: session.RequestId,
          sessionId: session._id,
          adminId: safePrimary._id,
          adminName: safePrimary.Name,
          agentId: safeAgent._id,
          agentName: safeAgent.Name,
          eventType,
          reason: session.Reason,
          actionDetails: {
            method: req.method,
            path: url,
            description: `${req.method} ${url}`,
            statusCode: res.statusCode,
          },
        });
      });
    }

    return next();
  } catch (error) {
    return next(new AppError(error.message || "Authentication failed", 401));
  }
};

const authorize = (...roles) => {
  const allowedRoles = roles.flat();
  return async (req, res, next) => {
    try {
      if (
        req.impersonation?.isImpersonating &&
        allowedRoles.length === 1 &&
        allowedRoles[0] === "admin"
      ) {
        return next(
          new AppError(
            "Admin permissions are restricted while viewing as an agent.",
            403
          )
        );
      }

      const user = req.user?.Role
        ? req.user
        : await USER.findById(req.user?._id);

      if (!user) {
        return next(new AppError("User not found", 404));
      }

      if (!allowedRoles.includes(user.Role)) {
        return next(new AppError("You are not authorized", 403));
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
};

const requireDirectUser = async (req, res, next) => {
  if (req.impersonation?.isImpersonating) {
    const { session, admin, agent } = req.impersonation;
    await recordAuditLog({
      requestId: session.RequestId,
      sessionId: session._id,
      adminId: admin._id,
      adminName: admin.Name,
      agentId: agent._id,
      agentName: agent.Name,
      eventType: "sensitive_action_blocked",
      reason: session.Reason,
      actionDetails: {
        method: req.method,
        path: req.originalUrl || req.url,
        description: "Blocked sensitive operation during impersonation",
        statusCode: 403,
      },
    });

    return next(
      new AppError(
        "This sensitive operation is disabled during impersonation mode.",
        403
      )
    );
  }
  return next();
};

module.exports = { protect, authorize, requireDirectUser };
