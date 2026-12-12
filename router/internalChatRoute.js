const express = require("express");
const {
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
} = require("../controller/internalChatController");
const { protect, authorize } = require("../middleware/authMiddleware");
const { createRateLimiter } = require("../middleware/chatMiddleware");

const router = express.Router();

const messageLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 90, name: "msg" });
const inviteLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 40, name: "invite" });

router.use(protect, authorize("supportAgent"));

// Agent discovery & presence
router.get("/agents/search", searchAgents);
router.get("/agents/online", getOnlineAgents);

// Conversations & Groups
router.get("/conversations", getMyConversations);
router.post("/conversations/private", inviteLimiter, startOrGetPrivateConversation);
router.get("/conversations/:conversationId", getConversationDetails);
router.post("/groups", inviteLimiter, createGroupConversation);
router.patch("/groups/:conversationId", updateGroupDetails);
router.post("/groups/:conversationId/members", inviteLimiter, addGroupMembers);
router.delete("/groups/:conversationId/members/:memberId", removeGroupMember);
router.post("/groups/:conversationId/leave", leaveGroup);

// Invitations
router.get("/invitations", getPendingInvitations);
router.post("/invitations/private", inviteLimiter, createPrivateInvitation);
router.post("/invitations/:invitationId/accept", acceptInvitation);
router.post("/invitations/:invitationId/reject", rejectInvitation);
router.post("/invitations/:invitationId/cancel", cancelInvitation);

// Messages
router.get("/conversations/:conversationId/messages", getMessages);
router.post("/conversations/:conversationId/messages", messageLimiter, sendMessage);
router.post("/conversations/:conversationId/read", markConversationRead);
router.patch("/messages/:messageId", editMessage);
router.delete("/messages/:messageId", deleteMessage);

// Ticket Collaboration
router.post("/ticket-collaboration", inviteLimiter, createTicketCollaboration);
router.get("/ticket-collaboration/:ticketId", getTicketCollaboration);

// Audio & Video Calling
router.post("/calls", initiateCall);
router.get("/calls", getCallHistory);
router.get("/calls/:callId", getCallSession);
router.post("/calls/:callId/end", endCall);

module.exports = router;
