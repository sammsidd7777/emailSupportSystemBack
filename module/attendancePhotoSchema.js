const mongoose = require("mongoose");

const attendancePhotoSchema = new mongoose.Schema(
  {
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    attendanceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ATTENDANCE",
      required: true,
    },
    photoType: {
      type: String,
      enum: ["CHECK_IN", "CHECK_OUT"],
      required: true,
    },
    capturedAt: {
      type: Date,
      required: true,
    },
    storageKey: {
      type: String,
      default: "",
    },
    mimeType: {
      type: String,
      enum: ["image/jpeg", "image/png", "image/webp"],
      required: true,
    },
    size: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "EXPIRED", "DELETED", "DELETE_FAILED"],
      default: "ACTIVE",
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    retryCount: {
      type: Number,
      default: 0,
    },
    lastError: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

attendancePhotoSchema.index({ status: 1, expiresAt: 1 });
attendancePhotoSchema.index({ attendanceId: 1, photoType: 1 });

module.exports = mongoose.model("ATTENDANCE_PHOTO", attendancePhotoSchema);
