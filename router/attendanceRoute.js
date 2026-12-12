const express = require("express");
const {
  getMyAttendanceStatus,
  checkInWithPhoto,
  startBreak,
  endBreak,
  checkOutWithPhoto,
  getAdminAttendanceOverview,
  getAdminAttendanceHistory,
  serveAttendancePhoto,
  getAttendanceSettings,
  updateAttendanceSettings,
  triggerPhotoCleanup,
} = require("../controller/attendanceController");
const { protect, authorize, requireDirectUser } = require("../middleware/authMiddleware");

const router = express.Router();

// Agent self-attendance routes (no photo URL exposure, strict direct user check)
router.get("/me", protect, authorize("supportAgent"), getMyAttendanceStatus);
router.post("/check-in", protect, authorize("supportAgent"), requireDirectUser, checkInWithPhoto);
router.post("/break/start", protect, authorize("supportAgent"), requireDirectUser, startBreak);
router.post("/break/end", protect, authorize("supportAgent"), requireDirectUser, endBreak);
router.post("/check-out", protect, authorize("supportAgent"), requireDirectUser, checkOutWithPhoto);

// Admin monitoring & retention configuration routes
router.get("/admin/overview", protect, authorize("admin"), requireDirectUser, getAdminAttendanceOverview);
router.get("/admin/history", protect, authorize("admin"), requireDirectUser, getAdminAttendanceHistory);
router.get("/admin/settings", protect, authorize("admin"), requireDirectUser, getAttendanceSettings);
router.put("/admin/settings", protect, authorize("admin"), requireDirectUser, updateAttendanceSettings);
router.post("/admin/cleanup", protect, authorize("admin"), requireDirectUser, triggerPhotoCleanup);

// Authenticated, short-lived signed attendance photo stream (Admin/TL checked inside controller)
router.get("/photos/:photoId/file", protect, requireDirectUser, serveAttendancePhoto);

module.exports = router;
