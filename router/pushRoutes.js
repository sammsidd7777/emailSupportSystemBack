
const express = require("express");
const router = express.Router();
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

// Replace these imports with the auth middleware used in your project.
const { registerAdminToken } = require("../controller/pushController");

router.post("/register", protect, authorize("admin"), requireDirectUser, registerAdminToken);

module.exports = router;
