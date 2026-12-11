const mongoose = require("mongoose");

const impersonationSessionSchema = new mongoose.Schema(
  {
    RequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_REQUEST",
      required: true,
      unique: true,
    },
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
    },
    TokenHash: {
      type: String,
      required: true,
    },
    Status: {
      type: String,
      enum: ["active", "ended", "revoked", "expired"],
      default: "active",
    },
    RevokedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
    RevokedAt: {
      type: Date,
      default: null,
    },
    RequestCreatedAt: {
      type: Date,
      default: null,
    },
    ApprovedAt: {
      type: Date,
      default: null,
    },
    StartedAt: {
      type: Date,
      default: Date.now,
    },
    ExpiresAt: {
      type: Date,
      required: true,
    },
    EndedAt: {
      type: Date,
      default: null,
    },
    EndReason: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

impersonationSessionSchema.index({ AdminId: 1, Status: 1 });
impersonationSessionSchema.index({ AgentId: 1, Status: 1 });
impersonationSessionSchema.index({ ExpiresAt: 1 });

module.exports = mongoose.model(
  "IMPERSONATION_SESSION",
  impersonationSessionSchema
);
