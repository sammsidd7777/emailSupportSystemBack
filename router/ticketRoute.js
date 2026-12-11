const express = require("express");
const { allTicket, createTicket, assignTicket, myTicketList, getTicketById, unassignedTickets } = require("../controller/ticketController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

const router = express.Router();

router.get("/my-tickets", protect, myTicketList);
router.post("/", protect, createTicket);
router.patch("/:ticketId/assign", protect, authorize("admin"), requireDirectUser, assignTicket);
router.get("/all-tickets", protect, allTicket);
router.get("/unassigned-tickets", protect, unassignedTickets);
router.get("/:id", protect, getTicketById);



// router.post ("/:ticketId/message");
// router.post ("/:ticketId/resolve");
// router.post ("/:ticketId/reopen");
// router.post ("/:ticketId/close");
// router.get("/:ticketId/message");
// router.get("/:ticketId/activity");

module.exports = router;






