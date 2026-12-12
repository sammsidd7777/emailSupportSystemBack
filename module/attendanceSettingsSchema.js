const mongoose = require("mongoose");

const attendanceSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: "default",
      unique: true,
    },
    photoRetentionHours: {
      type: Number,
      default: Number(process.env.ATTENDANCE_PHOTO_RETENTION_HOURS) || 24,
      min: 1,
      max: 720,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("ATTENDANCE_SETTINGS", attendanceSettingsSchema);
