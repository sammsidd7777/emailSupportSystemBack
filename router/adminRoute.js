const express = require("express");
const {adminDashboard,userList,makeAgent,removeAgent,deleteUser,agentList, autoAssignTickets, bulkAssignTickets} = require("../controller/adminController");
const { updateTheme } = require("../controller/themeController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

const router = express.Router();

router.get("/dashboard", protect, authorize("admin"), requireDirectUser, adminDashboard);
router.get("/userList", protect, authorize("admin"), requireDirectUser, userList);
router.get("/agentList", protect, authorize("admin"), requireDirectUser, agentList);

router.post("/makeAgent/:userId", protect, authorize("admin"), requireDirectUser, makeAgent);
router.post("/removeAgent/:userId", protect, authorize("admin"), requireDirectUser, removeAgent);
router.delete("/deleteUser/:userId", protect, authorize("admin"), requireDirectUser, deleteUser);

router.put("/tickets/auto-assign", protect, authorize("admin"), requireDirectUser, autoAssignTickets);
router.put("/tickets/bulk-assign", protect, authorize("admin"), requireDirectUser, bulkAssignTickets);

// Theme settings: admin only (cookie auth, then role check, blocked during impersonation)
router.put("/theme", protect, authorize("admin"), requireDirectUser, updateTheme);



module.exports= router;