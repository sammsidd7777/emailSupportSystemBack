const USER = require("../module/userSchema");
const AGENT_SESSION = require("../module/agentSessionSchema");
const ATTENDANCE = require("../module/attendanceSchema");

const AVAILABILITY_STATES = {
  LOGGED_OUT: "LOGGED_OUT",
  LOGGED_IN_NOT_CHECKED_IN: "LOGGED_IN_NOT_CHECKED_IN",
  AVAILABLE: "AVAILABLE",
  ON_BREAK: "ON_BREAK",
  CHECKED_OUT: "CHECKED_OUT",
  SESSION_EXPIRED: "SESSION_EXPIRED",
};

function getDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

async function computeAgentAvailability(agentId, { dateKey = getDateKey() } = {}) {
  const user = await USER.findById(agentId);

  if (!user || user.Role !== "supportAgent" || user.Status === false) {
    return {
      agentId: String(agentId || ""),
      state: AVAILABILITY_STATES.LOGGED_OUT,
      eligibleForTickets: false,
      reason: !user
        ? "Support agent not found."
        : user.Role !== "supportAgent"
          ? "Selected user is not a support agent."
          : "Support agent account is inactive.",
      user: null,
      session: null,
      attendance: null,
    };
  }

  const latestSession = await AGENT_SESSION.findOne({ userId: user._id }).sort({
    loggedInAt: -1,
  });

  if (!latestSession || latestSession.status === "LOGGED_OUT") {
    return {
      agentId: String(user._id),
      state: AVAILABILITY_STATES.LOGGED_OUT,
      eligibleForTickets: false,
      reason: "Agent is currently logged out and cannot receive tickets.",
      user,
      session: latestSession || null,
      attendance: null,
    };
  }

  const isSessionExpired =
    latestSession.status === "EXPIRED" ||
    (latestSession.expiresAt && new Date(latestSession.expiresAt).getTime() <= Date.now());

  if (isSessionExpired) {
    if (latestSession.status === "ACTIVE" && typeof latestSession.save === "function") {
      latestSession.status = "EXPIRED";
      await latestSession.save();
    }
    return {
      agentId: String(user._id),
      state: AVAILABILITY_STATES.SESSION_EXPIRED,
      eligibleForTickets: false,
      reason: "Agent session has expired.",
      user,
      session: latestSession,
      attendance: null,
    };
  }

  // Active session confirmed — inspect active attendance or today's shift attendance
  let attendance = await ATTENDANCE.findOne({
    agentId: user._id,
    checkOutAt: null,
  }).sort({ checkInAt: -1 });

  if (!attendance) {
    attendance = await ATTENDANCE.findOne({
      agentId: user._id,
      dateKey,
    }).sort({ checkInAt: -1 });
  }

  if (!attendance) {
    return {
      agentId: String(user._id),
      state: AVAILABILITY_STATES.LOGGED_IN_NOT_CHECKED_IN,
      eligibleForTickets: false,
      reason: "Agent is logged in but has not checked in with photo verification yet.",
      user,
      session: latestSession,
      attendance: null,
    };
  }

  if (attendance.status === "CHECKED_OUT" || attendance.checkOutAt) {
    return {
      agentId: String(user._id),
      state: AVAILABILITY_STATES.CHECKED_OUT,
      eligibleForTickets: false,
      reason: "Agent has checked out and cannot receive new tickets.",
      user,
      session: latestSession,
      attendance,
    };
  }

  if (attendance.status === "ON_BREAK") {
    return {
      agentId: String(user._id),
      state: AVAILABILITY_STATES.ON_BREAK,
      eligibleForTickets: false,
      reason: "Agent is currently on break and cannot receive new tickets.",
      user,
      session: latestSession,
      attendance,
    };
  }

  return {
    agentId: String(user._id),
    state: AVAILABILITY_STATES.AVAILABLE,
    eligibleForTickets: true,
    reason: "Agent is checked in and available for tickets.",
    user,
    session: latestSession,
    attendance,
  };
}

function emitAvailabilityUpdate(io, availability) {
  if (!io || !availability?.agentId) return;
  const payload = {
    agentId: availability.agentId,
    state: availability.state,
    eligibleForTickets: availability.eligibleForTickets,
    reason: availability.reason,
    timestamp: new Date().toISOString(),
  };
  io.to(`user:${availability.agentId}`).emit("agent:availability-changed", payload);
  io.to("admin:attendance").emit("agent:availability-changed", payload);
}

module.exports = {
  AVAILABILITY_STATES,
  getDateKey,
  computeAgentAvailability,
  emitAvailabilityUpdate,
};
