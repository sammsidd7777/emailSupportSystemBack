const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const AGENT_SESSION = require("../module/agentSessionSchema");
const { computeAgentAvailability, emitAvailabilityUpdate } = require("./agentAvailability");

const createAccessToken = async (
  user,
  res,
  message,
  tokenLife = "24h",
  tokenTime = 24 * 60 * 60 * 1000,
  req = null
) => {
  const ttlMs = Number(tokenTime) || 24 * 60 * 60 * 1000;
  const life = tokenLife || "24h";
  const sessionId = crypto.randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + ttlMs);

  // Track login session cleanly in MongoDB for availability computation & expiry
  try {
    await AGENT_SESSION.create({
      userId: user._id,
      sessionId,
      status: "ACTIVE",
      loggedInAt: new Date(),
      expiresAt,
      ipAddress: req?.ip || null,
      userAgent: req?.headers?.["user-agent"] || null,
    });
  } catch (err) {
    console.error("Session tracking warning:", err.message);
  }

  const token = jwt.sign(
    { id: user?._id, sid: sessionId },
    process.env.JWT_SECRET,
    { expiresIn: life }
  );

  const isProduction = process.env.NODE_ENV === "production";

  res.cookie("token", token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? "none" : "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });

  if (user?.Role === "supportAgent" && req?.app?.get("io")) {
    computeAgentAvailability(user._id)
      .then((av) => emitAvailabilityUpdate(req.app.get("io"), av))
      .catch(() => {});
  }

  return res.status(200).json({
    success: true,
    message,
    user: {
      id: user._id,
      Name: user.Name,
      Email: user.Email,
      Role: user.Role,
    },
  });
};

module.exports = createAccessToken;
