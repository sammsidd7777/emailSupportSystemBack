const mongoose = require("mongoose");

const impersonationAuditLogSchema = new mongoose.Schema(
  {
    RequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_REQUEST",
      required: true,
      immutable: true,
    },
    SessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_SESSION",
      default: null,
      immutable: true,
    },
    AdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
      immutable: true,
    },
    AdminName: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    AgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
      immutable: true,
    },
    AgentName: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    EventType: {
      type: String,
      enum: [
        "request_created",
        "request_cancelled",
        "request_approved",
        "request_rejected",
        "request_expired",
        "session_started",
        "session_action",
        "session_ended",
        "session_revoked",
        "session_expired",
        "sensitive_action_blocked",
      ],
      required: true,
      immutable: true,
    },
    Reason: {
      type: String,
      default: "",
      immutable: true,
    },
    ActionDetails: {
      method: { type: String, default: null, immutable: true },
      path: { type: String, default: null, immutable: true },
      description: { type: String, default: null, immutable: true },
      statusCode: { type: Number, default: null, immutable: true },
    },
    CreatedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

impersonationAuditLogSchema.index({ RequestId: 1, CreatedAt: 1 });
impersonationAuditLogSchema.index({ SessionId: 1, CreatedAt: 1 });
impersonationAuditLogSchema.index({ AdminId: 1, CreatedAt: -1 });
impersonationAuditLogSchema.index({ AgentId: 1, CreatedAt: -1 });

function rejectMutation() {
  throw new Error("Impersonation audit logs are immutable and cannot be modified or deleted.");
}

impersonationAuditLogSchema.pre(
  ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"],
  rejectMutation
);

module.exports = mongoose.model(
  "IMPERSONATION_AUDIT_LOG",
  impersonationAuditLogSchema
);
