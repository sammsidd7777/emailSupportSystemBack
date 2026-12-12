const mongoose = require("mongoose");

const attendancePhotoBlobSchema = new mongoose.Schema(
  {
    storageKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    mimeType: {
      type: String,
      enum: ["image/jpeg", "image/png", "image/webp"],
      required: true,
    },
    size: {
      type: Number,
      required: true,
    },
    data: {
      type: Buffer,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("ATTENDANCE_PHOTO_BLOB", attendancePhotoBlobSchema);
