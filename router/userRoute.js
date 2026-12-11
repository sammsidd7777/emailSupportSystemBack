// routes/ticketMessageRoutes.js

const express = require("express");
const { authorize, protect, requireDirectUser } = require("../middleware/authMiddleware");
const { myProfile, updateProfile, updateEmail, verifyEmailOtp, userReplyToTicket, updatePassword } = require("../controller/userController");
const { userStatusToggel } = require("../controller/adminController");
const router = express.Router();

// Customer reply
router.post(
  "/:ticketId/reply",
  protect,
  authorize("customer"),
  userReplyToTicket
);

// Get user profile
router.get("/profile", protect, myProfile);

// Update name and phone (restricted during impersonation)
router.post("/profile", protect, requireDirectUser, updateProfile);

router.patch("/:id/status", protect, authorize("admin"), requireDirectUser, userStatusToggel);

// Request email change (restricted during impersonation)
router.post("/profile/email/change-request", protect, requireDirectUser, updateEmail);

// Verify OTP and update email (restricted during impersonation)
router.post("/profile/email/verify-otp", protect, requireDirectUser, verifyEmailOtp);

router.patch("/profile/password/change", protect, requireDirectUser, updatePassword);



module.exports = router;