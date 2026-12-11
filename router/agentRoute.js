
const express = require("express");
const {
  getAgentProfile,
  getMyAssignedTickets,
  getAgentTicketById,
  updateTicketStatus,
  replyToTicketByAgent,
  getAgentUnassignedTickets,
  claimTicketByAgent,
} = require("../controller/supportController");
const { protect, authorize } = require("../middleware/authMiddleware");
const router = express.Router();

router.get("/profile", protect, authorize("supportAgent"), getAgentProfile);
router.get("/tickets", protect, authorize("supportAgent"), getMyAssignedTickets);
router.get("/tickets/unassigned", protect, authorize("supportAgent"), getAgentUnassignedTickets);
router.patch("/tickets/:ticketId/assign", protect, authorize("supportAgent"), claimTicketByAgent);
router.get("/tickets/:ticketId", protect, authorize("supportAgent"), getAgentTicketById);
router.post("/tickets/:ticketId/reply", protect, authorize("supportAgent"), replyToTicketByAgent);
router.patch("/tickets/:ticketId/status", protect, authorize("supportAgent"), updateTicketStatus);

module.exports = router;
