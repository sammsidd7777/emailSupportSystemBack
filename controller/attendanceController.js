const mongoose = require("mongoose");
const USER = require("../module/userSchema");
const ATTENDANCE = require("../module/attendanceSchema");
const ATTENDANCE_PHOTO = require("../module/attendancePhotoSchema");
const ATTENDANCE_SETTINGS = require("../module/attendanceSettingsSchema");
const AppError = require("../utils/AppError");
const {
  AVAILABILITY_STATES,
  getDateKey,
  computeAgentAvailability,
  emitAvailabilityUpdate,
} = require("../utils/agentAvailability");
const {
  parseAndValidatePhotoInput,
  writeTempPhotoFile,
  readTempPhotoBuffer,
  deleteTempPhotoFile,
  signPhotoAccessToken,
  verifyPhotoAccessToken,
} = require("../utils/attendanceStorage");
const {
  getPhotoRetentionHours,
  runExpiredPhotoCleanup,
} = require("../utils/attendanceCleanupJob");

function isAuthorizedPhotoViewer(user, isImpersonating = false) {
  if (!user || user.Status === false || isImpersonating) return false;
  const role = String(user.Role || "").toLowerCase();
  const agentRole = String(user.AgentRole || "").toLowerCase();
  return role === "admin" || role === "tl" || agentRole === "tl";
}

function buildPhotoMetaForAdmin(photoDoc, viewerId) {
  if (!photoDoc) return null;
  const now = Date.now();
  const expired =
    photoDoc.status !== "ACTIVE" ||
    new Date(photoDoc.expiresAt).getTime() <= now ||
    !photoDoc.storageKey;

  if (expired) {
    return {
      _id: photoDoc._id,
      photoType: photoDoc.photoType,
      capturedAt: photoDoc.capturedAt,
      expiresAt: photoDoc.expiresAt,
      deletedAt: photoDoc.deletedAt || photoDoc.expiresAt,
      status: "EXPIRED",
      expired: true,
      message: "Photo expired",
      viewUrl: null,
    };
  }

  const token = signPhotoAccessToken(photoDoc._id, viewerId, 180);
  return {
    _id: photoDoc._id,
    photoType: photoDoc.photoType,
    capturedAt: photoDoc.capturedAt,
    expiresAt: photoDoc.expiresAt,
    status: "ACTIVE",
    expired: false,
    viewUrl: `/attendance/photos/${photoDoc._id}/file?token=${encodeURIComponent(token)}`,
  };
}

// 1. Agent: Get own centralized availability, today's attendance, and history (no photo URLs)
const getMyAttendanceStatus = async (req, res, next) => {
  try {
    const agentId = req.user._id;
    const [availability, retentionHours, history] = await Promise.all([
      computeAgentAvailability(agentId),
      getPhotoRetentionHours(),
      ATTENDANCE.find({ agentId })
        .select("-checkInPhotoId -checkOutPhotoId")
        .sort({ checkInAt: -1 })
        .limit(30)
        .lean(),
    ]);

    return res.status(200).json({
      success: true,
      availability: {
        state: availability.state,
        eligibleForTickets: availability.eligibleForTickets,
        reason: availability.reason,
      },
      todayAttendance: availability.attendance || null,
      retentionHours,
      history,
    });
  } catch (error) {
    return next(error);
  }
};

// 2. Agent: Atomic Check-In with Mandatory Live Photo Verification
const checkInWithPhoto = async (req, res, next) => {
  const agentId = req.user._id;
  let writtenStorageKey = null;
  let createdAttendanceId = null;
  let createdPhotoId = null;

  try {
    const { photoData } = req.body || {};
    const parsedPhoto = parseAndValidatePhotoInput(photoData);
    if (!parsedPhoto.valid) {
      return next(new AppError(parsedPhoto.message, 400));
    }

    const currentAvailability = await computeAgentAvailability(agentId);
    if (
      [AVAILABILITY_STATES.LOGGED_OUT, AVAILABILITY_STATES.SESSION_EXPIRED].includes(
        currentAvailability.state
      )
    ) {
      return next(new AppError("You must be actively logged in to check in.", 401));
    }

    if (
      [
        AVAILABILITY_STATES.AVAILABLE,
        AVAILABILITY_STATES.ON_BREAK,
        AVAILABILITY_STATES.CHECKED_OUT,
      ].includes(currentAvailability.state)
    ) {
      return next(
        new AppError(
          currentAvailability.state === AVAILABILITY_STATES.CHECKED_OUT
            ? "You have already checked out for today's shift."
            : "Duplicate check-in blocked. You are already checked in.",
          409
        )
      );
    }

    const now = new Date();
    const dateKey = getDateKey(now);
    const retentionHours = await getPhotoRetentionHours();
    const expiresAt = new Date(now.getTime() + retentionHours * 60 * 60 * 1000);

    // Upload photo to persistent temporary storage FIRST
    const stored = await writeTempPhotoFile({
      buffer: parsedPhoto.buffer,
      mimeType: parsedPhoto.mimeType,
      agentId,
      photoType: "CHECK_IN",
      expiresAt,
    });
    writtenStorageKey = stored.storageKey;

    // Create attendance record (enforces unique { agentId, dateKey } against duplicate check-in race)
    const attendance = await ATTENDANCE.create({
      agentId,
      dateKey,
      status: "CHECKED_IN",
      checkInAt: now,
    });
    createdAttendanceId = attendance._id;

    const photo = await ATTENDANCE_PHOTO.create({
      agentId,
      attendanceId: attendance._id,
      photoType: "CHECK_IN",
      capturedAt: now,
      storageKey: stored.storageKey,
      mimeType: stored.mimeType,
      size: stored.size,
      status: "ACTIVE",
      expiresAt,
    });
    createdPhotoId = photo._id;

    attendance.checkInPhotoId = photo._id;
    await attendance.save();

    const updatedAvailability = await computeAgentAvailability(agentId);
    const io = req.app?.get("io");
    if (io) {
      emitAvailabilityUpdate(io, updatedAvailability);
      io.to("admin:attendance").emit("attendance:updated", {
        agentId: String(agentId),
        action: "CHECK_IN",
        timestamp: now.toISOString(),
      });
    }

    return res.status(201).json({
      success: true,
      message: "Check-in completed with photo verification.",
      attendance,
      availability: {
        state: updatedAvailability.state,
        eligibleForTickets: updatedAvailability.eligibleForTickets,
        reason: updatedAvailability.reason,
      },
      photoRetentionExpiresAt: expiresAt,
    });
  } catch (error) {
    // Compensating rollback so partial attendance or orphaned temp files never remain
    if (createdPhotoId) {
      await ATTENDANCE_PHOTO.deleteOne({ _id: createdPhotoId }).catch(() => {});
    }
    if (createdAttendanceId) {
      await ATTENDANCE.deleteOne({ _id: createdAttendanceId }).catch(() => {});
    }
    if (writtenStorageKey) {
      try {
        await deleteTempPhotoFile(writtenStorageKey);
      } catch {
        /* ignore rollback unlink error */
      }
    }
    if (error?.code === 11000) {
      return next(new AppError("Duplicate check-in prevented. Shift record already exists.", 409));
    }
    return next(error);
  }
};

// 3. Agent: Start Break (atomically transitions CHECKED_IN -> ON_BREAK)
const startBreak = async (req, res, next) => {
  try {
    const agentId = req.user._id;
    const reason = String(req.body?.reason || "").trim().slice(0, 200);
    const now = new Date();

    const updated = await ATTENDANCE.findOneAndUpdate(
      {
        agentId,
        status: "CHECKED_IN",
        checkOutAt: null,
      },
      {
        $set: { status: "ON_BREAK" },
        $push: { breaks: { startedAt: now, reason, endedAt: null, durationMinutes: 0 } },
      },
      { new: true }
    );

    if (!updated) {
      return next(
        new AppError(
          "You must be actively checked in (and not already on break or checked out) to start a break.",
          409
        )
      );
    }

    const updatedAvailability = await computeAgentAvailability(agentId);
    const io = req.app?.get("io");
    if (io) {
      emitAvailabilityUpdate(io, updatedAvailability);
      io.to("admin:attendance").emit("attendance:updated", {
        agentId: String(agentId),
        action: "BREAK_START",
        timestamp: now.toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Break started. New ticket assignments are paused while on break.",
      attendance: updated,
      availability: {
        state: updatedAvailability.state,
        eligibleForTickets: updatedAvailability.eligibleForTickets,
        reason: updatedAvailability.reason,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// 4. Agent: End Break (atomically transitions ON_BREAK -> CHECKED_IN)
const endBreak = async (req, res, next) => {
  try {
    const agentId = req.user._id;
    const attendance = await ATTENDANCE.findOne({
      agentId,
      status: "ON_BREAK",
      checkOutAt: null,
    });

    if (!attendance) {
      return next(new AppError("No active break found to end.", 409));
    }

    const now = new Date();
    const breaks = Array.isArray(attendance.breaks) ? attendance.breaks : [];
    const lastOpen = [...breaks].reverse().find((b) => !b.endedAt);
    let addedMinutes = 0;

    if (lastOpen) {
      lastOpen.endedAt = now;
      addedMinutes = Math.max(
        1,
        Math.round((now.getTime() - new Date(lastOpen.startedAt).getTime()) / 60000)
      );
      lastOpen.durationMinutes = addedMinutes;
    }

    const totalBreakMinutes = breaks.reduce(
      (sum, b) => sum + (Number(b.durationMinutes) || 0),
      0
    );

    const updated = await ATTENDANCE.findOneAndUpdate(
      { _id: attendance._id, status: "ON_BREAK", checkOutAt: null },
      {
        $set: {
          status: "CHECKED_IN",
          breaks,
          totalBreakMinutes,
        },
      },
      { new: true }
    );

    if (!updated) {
      return next(new AppError("Unable to end break concurrently.", 409));
    }

    const updatedAvailability = await computeAgentAvailability(agentId);
    const io = req.app?.get("io");
    if (io) {
      emitAvailabilityUpdate(io, updatedAvailability);
      io.to("admin:attendance").emit("attendance:updated", {
        agentId: String(agentId),
        action: "BREAK_END",
        timestamp: now.toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Break ended. You are available for ticket assignments.",
      attendance: updated,
      availability: {
        state: updatedAvailability.state,
        eligibleForTickets: updatedAvailability.eligibleForTickets,
        reason: updatedAvailability.reason,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// 5. Agent: Atomic Check-Out with Mandatory Fresh Live Photo Verification
const checkOutWithPhoto = async (req, res, next) => {
  const agentId = req.user._id;
  let writtenStorageKey = null;
  let createdPhotoId = null;

  try {
    const { photoData } = req.body || {};
    const parsedPhoto = parseAndValidatePhotoInput(photoData);
    if (!parsedPhoto.valid) {
      return next(new AppError(parsedPhoto.message, 400));
    }

    const activeAttendance = await ATTENDANCE.findOne({
      agentId,
      checkOutAt: null,
      status: { $in: ["CHECKED_IN", "ON_BREAK"] },
    });

    if (!activeAttendance) {
      return next(
        new AppError("No active check-in record found to check out from.", 409)
      );
    }

    const now = new Date();
    const retentionHours = await getPhotoRetentionHours();
    const expiresAt = new Date(now.getTime() + retentionHours * 60 * 60 * 1000);

    // Close any open break cleanly
    const breaks = (activeAttendance.breaks || []).map((b) => {
      const copy = typeof b.toObject === "function" ? b.toObject() : { ...b };
      if (!copy.endedAt) {
        copy.endedAt = now;
        copy.durationMinutes = Math.max(
          1,
          Math.round((now.getTime() - new Date(copy.startedAt).getTime()) / 60000)
        );
      }
      return copy;
    });

    const totalBreakMinutes = breaks.reduce(
      (sum, b) => sum + (Number(b.durationMinutes) || 0),
      0
    );
    const grossMinutes = Math.max(
      0,
      Math.round((now.getTime() - new Date(activeAttendance.checkInAt).getTime()) / 60000)
    );
    const totalWorkMinutes = Math.max(0, grossMinutes - totalBreakMinutes);

    // Upload photo to persistent temporary storage FIRST
    const stored = await writeTempPhotoFile({
      buffer: parsedPhoto.buffer,
      mimeType: parsedPhoto.mimeType,
      agentId,
      photoType: "CHECK_OUT",
      expiresAt,
    });
    writtenStorageKey = stored.storageKey;

    // Create check-out photo metadata
    const photo = await ATTENDANCE_PHOTO.create({
      agentId,
      attendanceId: activeAttendance._id,
      photoType: "CHECK_OUT",
      capturedAt: now,
      storageKey: stored.storageKey,
      mimeType: stored.mimeType,
      size: stored.size,
      status: "ACTIVE",
      expiresAt,
    });
    createdPhotoId = photo._id;

    // Atomically complete check-out ONLY if still unchecked-out (prevents concurrent check-out race)
    const updatedAttendance = await ATTENDANCE.findOneAndUpdate(
      { _id: activeAttendance._id, checkOutAt: null },
      {
        $set: {
          status: "CHECKED_OUT",
          checkOutAt: now,
          checkOutPhotoId: photo._id,
          breaks,
          totalBreakMinutes,
          totalWorkMinutes,
        },
      },
      { new: true }
    );

    if (!updatedAttendance) {
      throw new AppError("Concurrent check-out detected. Already checked out.", 409);
    }

    const updatedAvailability = await computeAgentAvailability(agentId);
    const io = req.app?.get("io");
    if (io) {
      emitAvailabilityUpdate(io, updatedAvailability);
      io.to("admin:attendance").emit("attendance:updated", {
        agentId: String(agentId),
        action: "CHECK_OUT",
        timestamp: now.toISOString(),
      });
    }

    return res.status(200).json({
      success: true,
      message: "Check-out completed with photo verification.",
      attendance: updatedAttendance,
      availability: {
        state: updatedAvailability.state,
        eligibleForTickets: updatedAvailability.eligibleForTickets,
        reason: updatedAvailability.reason,
      },
      photoRetentionExpiresAt: expiresAt,
    });
  } catch (error) {
    if (createdPhotoId) {
      await ATTENDANCE_PHOTO.deleteOne({ _id: createdPhotoId }).catch(() => {});
    }
    if (writtenStorageKey) {
      try {
        await deleteTempPhotoFile(writtenStorageKey);
      } catch {
        /* ignore rollback unlink error */
      }
    }
    return next(error);
  }
};

// 6. Admin: Live Attendance & Centralized Availability Overview
const getAdminAttendanceOverview = async (req, res, next) => {
  try {
    await runExpiredPhotoCleanup().catch(() => {});
    const dateKey = String(req.query.date || getDateKey()).trim();
    const viewerId = req.user._id;

    const [agents, retentionHours] = await Promise.all([
      USER.find({ Role: "supportAgent" })
        .select("Name Email Role AgentRole Status Avatar createdAt")
        .sort({ Name: 1 })
        .lean(),
      getPhotoRetentionHours(),
    ]);

    const rows = await Promise.all(
      agents.map(async (agent) => {
        const av = await computeAgentAvailability(agent._id, { dateKey });
        const todayAtt = await ATTENDANCE.findOne({ agentId: agent._id, dateKey })
          .populate("checkInPhotoId")
          .populate("checkOutPhotoId")
          .lean();

        return {
          agent: {
            _id: agent._id,
            Name: agent.Name,
            Email: agent.Email,
            AgentRole: agent.AgentRole,
            Status: agent.Status,
            Avatar: agent.Avatar || null,
          },
          availability: {
            state: av.state,
            eligibleForTickets: av.eligibleForTickets,
            reason: av.reason,
          },
          attendance: todayAtt
            ? {
                ...todayAtt,
                checkInPhoto: buildPhotoMetaForAdmin(todayAtt.checkInPhotoId, viewerId),
                checkOutPhoto: buildPhotoMetaForAdmin(todayAtt.checkOutPhotoId, viewerId),
              }
            : null,
        };
      })
    );

    return res.status(200).json({
      success: true,
      dateKey,
      retentionHours,
      agents: rows,
    });
  } catch (error) {
    return next(error);
  }
};

// 7. Admin: Full Attendance History (remains intact even after photos expire & delete)
const getAdminAttendanceHistory = async (req, res, next) => {
  try {
    await runExpiredPhotoCleanup().catch(() => {});
    const { agentId, date } = req.query;
    const viewerId = req.user._id;
    const filter = {};

    if (agentId && mongoose.Types.ObjectId.isValid(agentId)) {
      filter.agentId = agentId;
    }
    if (date) {
      filter.dateKey = String(date).trim();
    }

    const records = await ATTENDANCE.find(filter)
      .populate("agentId", "Name Email AgentRole Avatar")
      .populate("checkInPhotoId")
      .populate("checkOutPhotoId")
      .sort({ checkInAt: -1 })
      .limit(100)
      .lean();

    const formatted = records.map((rec) => ({
      ...rec,
      checkInPhoto: buildPhotoMetaForAdmin(rec.checkInPhotoId, viewerId),
      checkOutPhoto: buildPhotoMetaForAdmin(rec.checkOutPhotoId, viewerId),
    }));

    return res.status(200).json({
      success: true,
      records: formatted,
    });
  } catch (error) {
    return next(error);
  }
};

// 8. Admin/TL Only: Serve short-lived authenticated attendance photo stream
const serveAttendancePhoto = async (req, res, next) => {
  try {
    const { photoId } = req.params;
    const { token } = req.query;

    if (!mongoose.Types.ObjectId.isValid(photoId)) {
      return next(new AppError("Invalid photo ID.", 400));
    }

    if (!isAuthorizedPhotoViewer(req.user, Boolean(req.impersonation?.isImpersonating))) {
      return next(
        new AppError("Forbidden. Only authorized Admin/TL roles can view attendance photos.", 403)
      );
    }

    if (!token || typeof token !== "string") {
      return next(new AppError("Signed viewing token is required.", 401));
    }

    let decoded;
    try {
      decoded = verifyPhotoAccessToken(token);
    } catch {
      return next(new AppError("Photo viewing link has expired or is invalid.", 401));
    }

    if (
      String(decoded.photoId) !== String(photoId) ||
      String(decoded.viewerId) !== String(req.user._id)
    ) {
      return next(new AppError("Photo token does not match the authorized viewer.", 403));
    }

    const photo = await ATTENDANCE_PHOTO.findById(photoId);
    if (!photo) {
      return next(new AppError("Attendance photo not found.", 404));
    }

    const isExpired =
      photo.status !== "ACTIVE" ||
      new Date(photo.expiresAt).getTime() <= Date.now() ||
      !photo.storageKey;

    if (isExpired) {
      if (photo.storageKey) {
        await deleteTempPhotoFile(photo.storageKey).catch(() => {});
        photo.status = "EXPIRED";
        photo.deletedAt = photo.deletedAt || new Date();
        photo.storageKey = "";
        await photo.save().catch(() => {});
      }
      return next(
        new AppError("Photo expired and is no longer available.", 410)
      );
    }

    const stored = await readTempPhotoBuffer(photo.storageKey);
    if (!stored?.buffer?.length) {
      return next(
        new AppError("Photo expired and is no longer available.", 410)
      );
    }

    res.setHeader("Content-Type", photo.mimeType);
    res.setHeader("Content-Length", stored.buffer.length);
    res.setHeader("Cache-Control", "private, no-store, no-cache, must-revalidate");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(stored.buffer);
  } catch (error) {
    return next(error);
  }
};

// 9. Admin: Get & Update Configurable Retention Settings
const getAttendanceSettings = async (req, res, next) => {
  try {
    const retentionHours = await getPhotoRetentionHours();
    return res.status(200).json({
      success: true,
      photoRetentionHours: retentionHours,
    });
  } catch (error) {
    return next(error);
  }
};

const updateAttendanceSettings = async (req, res, next) => {
  try {
    const hours = Number(req.body?.photoRetentionHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
      return next(
        new AppError("Photo retention hours must be a number between 1 and 720.", 400)
      );
    }

    const updated = await ATTENDANCE_SETTINGS.findOneAndUpdate(
      { key: "default" },
      { $set: { photoRetentionHours: hours, updatedBy: req.user._id } },
      { new: true, upsert: true }
    );

    return res.status(200).json({
      success: true,
      message: `Photo retention updated to ${hours} hour(s).`,
      photoRetentionHours: updated.photoRetentionHours,
    });
  } catch (error) {
    return next(error);
  }
};

// 10. Admin: Trigger Expired Photo Cleanup Manually
const triggerPhotoCleanup = async (req, res, next) => {
  try {
    const result = await runExpiredPhotoCleanup();
    return res.status(200).json({
      success: true,
      message: "Expired attendance photo cleanup completed.",
      ...result,
    });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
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
};
