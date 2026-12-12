const mongoose = require("mongoose");

const designAuditLogSchema = new mongoose.Schema(
  {
    ActorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
      immutable: true,
    },
    ActorName: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    ActionType: {
      type: String,
      enum: [
        "TEMPLATE_CREATED",
        "TEMPLATE_UPDATED",
        "TEMPLATE_DUPLICATED",
        "TEMPLATE_ACTIVATED",
        "TEMPLATE_DEACTIVATED",
        "TEMPLATE_DELETED",
        "TEMPLATE_VERSION_RESTORED",
        "TEMPLATE_DEFAULT_RESTORED",
        "ROLE_ASSIGNED",
        "ROLE_DEFAULT_RESTORED",
        "ROLE_REGISTERED",
      ],
      required: true,
      immutable: true,
    },
    TargetTemplateId: {
      type: String,
      default: null,
      immutable: true,
    },
    TargetRole: {
      type: String,
      default: null,
      immutable: true,
    },
    Details: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
      immutable: true,
    },
    CreatedAt: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  { versionKey: false }
);

function blockMutation(next) {
  const err = new Error("Design audit logs are immutable.");
  if (typeof next === "function") return next(err);
  throw err;
}

designAuditLogSchema.pre("updateOne", blockMutation);
designAuditLogSchema.pre("updateMany", blockMutation);
designAuditLogSchema.pre("findOneAndUpdate", blockMutation);
designAuditLogSchema.pre("deleteOne", blockMutation);
designAuditLogSchema.pre("deleteMany", blockMutation);
designAuditLogSchema.pre("findOneAndDelete", blockMutation);

designAuditLogSchema.index({ CreatedAt: -1 });
designAuditLogSchema.index({ TargetTemplateId: 1, CreatedAt: -1 });

module.exports = mongoose.model("DESIGN_AUDIT_LOG", designAuditLogSchema);
