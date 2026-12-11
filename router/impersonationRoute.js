const express = require("express");
const {
  protect,
  authorize,
  requireDirectUser,
} = require("../middleware/authMiddleware");
const {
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
} = require("../controller/impersonationController");

const router = express.Router();

// Session status (authenticated user or active impersonation session)
router.get("/session", protect, getSessionStatus);

// Exit impersonation and restore admin session
router.post("/exit", protect, exitImpersonation);

// Admin-only routes (blocked while impersonating)
router.post(
  "/request",
  protect,
  authorize("admin"),
  requireDirectUser,
  requestAgentAccess
);
router.get(
  "/admin/requests",
  protect,
  authorize("admin"),
  requireDirectUser,
  getAdminRequests
);
router.patch(
  "/requests/:requestId/cancel",
  protect,
  authorize("admin"),
  requireDirectUser,
  cancelRequest
);
router.post(
  "/sessions/:requestId/activate",
  protect,
  authorize("admin"),
  requireDirectUser,
  activateApprovedSession
);
router.get(
  "/audit-logs",
  protect,
  authorize("admin"),
  requireDirectUser,
  getAuditLogs
);

// Agent-only routes (blocked while impersonating so Admin cannot approve/revoke as Agent)
router.get(
  "/agent/requests",
  protect,
  authorize("supportAgent"),
  requireDirectUser,
  getAgentRequests
);
router.post(
  "/requests/:requestId/respond",
  protect,
  authorize("supportAgent"),
  requireDirectUser,
  respondToRequest
);
router.post(
  "/sessions/:sessionId/revoke",
  protect,
  authorize("supportAgent"),
  requireDirectUser,
  revokeActiveSession
);

module.exports = router;
