const mongoose = require("mongoose");

const roleDashboardAssignmentSchema = new mongoose.Schema(
  {
    roleKey: {
      type: String,
      required: true,
      trim: true,
    },
    roleLabel: {
      type: String,
      trim: true,
      default: "",
    },
    templateId: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    templateRef: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DASHBOARD_TEMPLATE",
      default: null,
    },
    assignedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
    assignedAt: {
      type: Date,
      default: Date.now,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

roleDashboardAssignmentSchema.index(
  { roleKey: 1 },
  { unique: true, partialFilterExpression: { isActive: true } }
);
roleDashboardAssignmentSchema.index({ templateId: 1, isActive: 1 });

module.exports = mongoose.model("ROLE_DASHBOARD_ASSIGNMENT", roleDashboardAssignmentSchema);
