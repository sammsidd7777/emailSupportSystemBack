const mongoose = require("mongoose");

const templateVersionSchema = new mongoose.Schema(
  {
    templateId: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    snapshot: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    changeDescription: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "Configuration saved",
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { versionKey: false }
);

templateVersionSchema.index({ templateId: 1, version: -1 });

module.exports = mongoose.model("TEMPLATE_VERSION", templateVersionSchema);
