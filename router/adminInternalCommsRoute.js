const express = require("express");
const {
  listMonitoredGroups,
  getMonitoredGroupDetails,
  getMonitoredGroupMessages,
  searchMonitoredGroupMessages,
  getGroupActivityLogs,
} = require("../controller/adminInternalCommsController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");
const { PERMISSIONS } = require("../utils/chatPermissions");
const { requirePermission } = require("../middleware/chatMiddleware");

const router = express.Router();

// Strictly Admin-only, non-impersonated read-only group monitoring routes
router.use(protect, authorize("admin"), requireDirectUser);

router.get(
  "/groups",
  requirePermission(PERMISSIONS.ADMIN_GROUP_READ),
  listMonitoredGroups
);
router.get(
  "/groups/:conversationId",
  requirePermission(PERMISSIONS.ADMIN_GROUP_READ),
  getMonitoredGroupDetails
);
router.get(
  "/groups/:conversationId/messages",
  requirePermission(PERMISSIONS.ADMIN_GROUP_MESSAGE_READ),
  getMonitoredGroupMessages
);
router.get(
  "/messages/search",
  requirePermission(PERMISSIONS.ADMIN_GROUP_MESSAGE_READ),
  searchMonitoredGroupMessages
);
router.get(
  "/activity-logs",
  requirePermission(PERMISSIONS.ADMIN_GROUP_ACTIVITY_READ),
  getGroupActivityLogs
);

module.exports = router;
