const ATTENDANCE_PHOTO = require("../module/attendancePhotoSchema");
const ATTENDANCE_SETTINGS = require("../module/attendanceSettingsSchema");
const { deleteTempPhotoFile } = require("./attendanceStorage");

const DEFAULT_RETENTION_HOURS =
  Math.max(1, Number(process.env.ATTENDANCE_PHOTO_RETENTION_HOURS) || 24);

async function getPhotoRetentionHours() {
  try {
    const settings = await ATTENDANCE_SETTINGS.findOne({ key: "default" }).lean();
    if (settings?.photoRetentionHours && Number(settings.photoRetentionHours) >= 1) {
      return Number(settings.photoRetentionHours);
    }
  } catch {
    // Fallback cleanly if DB is offline or settings not initialized
  }
  return DEFAULT_RETENTION_HOURS;
}

async function runExpiredPhotoCleanup({ now = new Date() } = {}) {
  const summary = { processed: 0, deletedCount: 0, failedCount: 0 };

  try {
    const expiredPhotos = await ATTENDANCE_PHOTO.find({
      status: { $in: ["ACTIVE", "DELETE_FAILED"] },
      expiresAt: { $lte: now },
    });

    for (const photo of expiredPhotos) {
      summary.processed += 1;
      try {
        await deleteTempPhotoFile(photo.storageKey);
        photo.status = "EXPIRED";
        photo.deletedAt = new Date();
        photo.storageKey = "";
        photo.lastError = null;
        await photo.save();
        summary.deletedCount += 1;
      } catch (err) {
        photo.status = "DELETE_FAILED";
        photo.retryCount = (photo.retryCount || 0) + 1;
        photo.lastError = err.message || "Failed deleting temp photo file";
        await photo.save();
        summary.failedCount += 1;
        console.error(
          `Attendance photo cleanup failed for ${photo._id} (retry ${photo.retryCount}):`,
          err.message
        );
      }
    }
  } catch (err) {
    console.error("Attendance cleanup job query error:", err.message);
  }

  return summary;
}

let cleanupIntervalHandle = null;

function startPhotoCleanupScheduler(intervalMs = 5 * 60 * 1000) {
  if (cleanupIntervalHandle) return cleanupIntervalHandle;

  const initialTimer = setTimeout(() => {
    runExpiredPhotoCleanup().catch(() => {});
  }, 5000);
  if (typeof initialTimer.unref === "function") initialTimer.unref();

  cleanupIntervalHandle = setInterval(() => {
    runExpiredPhotoCleanup().catch(() => {});
  }, intervalMs);
  if (typeof cleanupIntervalHandle.unref === "function") {
    cleanupIntervalHandle.unref();
  }

  return cleanupIntervalHandle;
}

module.exports = {
  DEFAULT_RETENTION_HOURS,
  getPhotoRetentionHours,
  runExpiredPhotoCleanup,
  startPhotoCleanupScheduler,
};
