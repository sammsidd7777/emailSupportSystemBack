const mongoose = require("mongoose");

const notificationSchema = new mongoose.Schema(
  {
    RecipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    RecipientRole: {
      type: String,
      enum: ["admin", "supportAgent", "customer"],
      required: true,
    },
    Type: {
      type: String,
      enum: [
        "IMPERSONATION_REQUEST_RECEIVED",
        "IMPERSONATION_REQUEST_ACCEPTED",
        "IMPERSONATION_REQUEST_REJECTED",
        "IMPERSONATION_REQUEST_CANCELLED",
        "IMPERSONATION_SESSION_STARTED",
        "IMPERSONATION_SESSION_ENDED",
        "IMPERSONATION_SESSION_REVOKED",
        "IMPERSONATION_SESSION_EXPIRED",
      ],
      required: true,
    },
    Title: {
      type: String,
      required: true,
      trim: true,
    },
    Message: {
      type: String,
      required: true,
      trim: true,
    },
    RelatedRequestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_REQUEST",
      default: null,
    },
    RelatedSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "IMPERSONATION_SESSION",
      default: null,
    },
    ActorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
    ActorName: {
      type: String,
      default: null,
    },
    Metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    IsRead: {
      type: Boolean,
      default: false,
    },
    ReadAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

notificationSchema.index({ RecipientId: 1, IsRead: 1, createdAt: -1 });

module.exports = mongoose.model("NOTIFICATION", notificationSchema);
