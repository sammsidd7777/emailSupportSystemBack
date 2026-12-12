const mongoose = require("mongoose");

const breakSubSchema = new mongoose.Schema(
  {
    startedAt: { type: Date, required: true },
    endedAt: { type: Date, default: null },
    reason: { type: String, trim: true, maxlength: 200, default: "" },
    durationMinutes: { type: Number, default: 0 },
  },
  { _id: false }
);

const attendanceSchema = new mongoose.Schema(
  {
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    dateKey: {
      type: String,
      required: true, // YYYY-MM-DD
    },
    status: {
      type: String,
      enum: ["CHECKED_IN", "ON_BREAK", "CHECKED_OUT"],
      default: "CHECKED_IN",
    },
    checkInAt: {
      type: Date,
      required: true,
    },
    checkInPhotoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ATTENDANCE_PHOTO",
      default: null,
    },
    checkOutAt: {
      type: Date,
      default: null,
    },
    checkOutPhotoId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ATTENDANCE_PHOTO",
      default: null,
    },
    breaks: {
      type: [breakSubSchema],
      default: [],
    },
    totalBreakMinutes: {
      type: Number,
      default: 0,
    },
    totalWorkMinutes: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
);

attendanceSchema.index({ agentId: 1, dateKey: 1 }, { unique: true });
attendanceSchema.index({ status: 1, dateKey: 1 });

module.exports = mongoose.model("ATTENDANCE", attendanceSchema);
