const mongoose = require("mongoose");

const agentSessionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    sessionId: {
      type: String,
      required: true,
      unique: true,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "LOGGED_OUT", "EXPIRED"],
      default: "ACTIVE",
    },
    loggedInAt: {
      type: Date,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    loggedOutAt: {
      type: Date,
      default: null,
    },
    ipAddress: {
      type: String,
      default: null,
    },
    userAgent: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

agentSessionSchema.index({ userId: 1, status: 1, loggedInAt: -1 });

module.exports = mongoose.model("AGENT_SESSION", agentSessionSchema);
