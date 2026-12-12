const express = require("express");
const {
  getEligibleTransferAgents,
  getTicketEscalationHistory,
  transferTicketToAgent,
  escalateTicketToAdmin,
  getAgentTicketBuckets,
  getAdminEscalationOverview,
  returnTicketToAgent,
  adminResolveEscalation,
} = require("../controller/ticketTransferController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

const router = express.Router();

router.get(
  "/eligible-agents",
  protect,
  authorize("supportAgent", "admin"),
  getEligibleTransferAgents
);

router.get(
  "/tickets/:ticketId/history",
  protect,
  getTicketEscalationHistory
);

router.post(
  "/tickets/:ticketId/transfer",
  protect,
  authorize("supportAgent", "admin"),
  transferTicketToAgent
);

router.post(
  "/tickets/:ticketId/escalate",
  protect,
  authorize("supportAgent"),
  escalateTicketToAdmin
);

router.get(
  "/agent/buckets",
  protect,
  authorize("supportAgent"),
  getAgentTicketBuckets
);

router.get(
  "/admin/escalations",
  protect,
  authorize("admin"),
  requireDirectUser,
  getAdminEscalationOverview
);

router.post(
  "/admin/tickets/:ticketId/return",
  protect,
  authorize("admin"),
  requireDirectUser,
  returnTicketToAgent
);

router.post(
  "/admin/tickets/:ticketId/resolve",
  protect,
  authorize("admin"),
  requireDirectUser,
  adminResolveEscalation
);

module.exports = router;
