const express = require("express");
const {adminDashboard,userList,makeAgent,removeAgent,deleteUser,agentList, autoAssignTickets, bulkAssignTickets} = require("../controller/adminController");
const { updateTheme } = require("../controller/themeController");
const { protect, authorize } = require("../middleware/authMiddleware");

const router = express.Router();

router.get("/dashboard",adminDashboard);
router.get("/userList",userList);
router.get("/agentList",agentList);

router.post("/makeAgent/:userId",makeAgent);
router.post("/removeAgent/:userId",removeAgent);
router.delete("/deleteUser/:userId",deleteUser);

router.put("/tickets/auto-assign",protect,autoAssignTickets);
router.put("/tickets/bulk-assign" , protect,bulkAssignTickets)

// Theme settings: admin only (cookie auth, then role check)
router.put("/theme", protect, authorize("admin"), updateTheme);



module.exports= router;