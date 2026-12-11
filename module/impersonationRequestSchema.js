const mongoose = require("mongoose");

const impersonationRequestSchema = new mongoose.Schema(
  {
    AdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    AdminName: {
      type: String,
      required: true,
      trim: true,
    },
    AdminEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },
    AdminAvatar: {
      type: String,
      default: null,
    },
    AgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    AgentName: {
      type: String,
      required: true,
      trim: true,
    },
    AgentEmail: {
      type: String,
      trim: true,
      lowercase: true,
    },
    Reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    Status: {
      type: String,
      enum: [
        "pending",
        "approved",
        "rejected",
        "cancelled",
        "expired",
        "active",
        "ended",
        "revoked",
      ],
      default: "pending",
    },
    RequestExpiresAt: {
      type: Date,
      required: true,
    },
    RespondedAt: {
      type: Date,
      default: null,
    },
    ActivatedAt: {
      type: Date,
      default: null,
    },
    SessionExpiresAt: {
      type: Date,
      default: null,
    },
    EndedAt: {
      type: Date,
      default: null,
    },
    EndReason: {
      type: String,
      default: null,
    },
    SessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_SESSION",
      default: null,
    },
  },
  { timestamps: true }
);

impersonationRequestSchema.index({ AdminId: 1, AgentId: 1, Status: 1 });
impersonationRequestSchema.index({ AgentId: 1, Status: 1, createdAt: -1 });
impersonationRequestSchema.index({ AdminId: 1, createdAt: -1 });

module.exports = mongoose.model(
  "IMPERSONATION_REQUEST",
  impersonationRequestSchema
);
