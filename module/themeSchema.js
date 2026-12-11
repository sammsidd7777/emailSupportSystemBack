const mongoose = require("mongoose");

const paletteSchema = new mongoose.Schema(
  {
    primary: { type: String, required: true },
    secondary: { type: String, required: true },
    accent: { type: String, required: true },
    background: { type: String, required: true },
    surface: { type: String, required: true },
    text: { type: String, required: true },
    border: { type: String, required: true },
  },
  { _id: false }
);

const variantSchema = new mongoose.Schema(
  {
    light: { type: paletteSchema, required: true },
    dark: { type: paletteSchema, required: true },
  },
  { _id: false }
);

// Singleton document: the whole CRM shares one theme.
// The unique Key index stops two concurrent first saves from creating two documents.
const themeSchema = new mongoose.Schema(
  {
    Key: {
      type: String,
      default: "singleton",
      unique: true,
      immutable: true,
    },

    Mode: {
      type: String,
      enum: ["light", "dark"],
      default: "light",
    },

    Roles: {
      admin: { type: variantSchema, required: true },
      agent: { type: variantSchema, required: true },
      customer: { type: variantSchema, required: true },
    },

    UpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("THEME", themeSchema);
