const mongoose = require("mongoose");

const dashboardTemplateSchema = new mongoose.Schema(
  {
    templateId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    category: {
      type: String,
      enum: ["executive", "workspace", "portal", "analytics", "custom"],
      default: "custom",
    },
    layoutType: {
      type: String,
      required: true,
      default: "emerald-sidebar",
    },
    isBuiltIn: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["ACTIVE", "INACTIVE"],
      default: "ACTIVE",
    },
    version: {
      type: Number,
      default: 1,
      min: 1,
    },
    compatibleRoles: {
      type: [String],
      default: ["admin", "supportAgent", "customer", "tl", "qa"],
    },
    themeConfiguration: {
      mode: { type: String, enum: ["light", "dark"], default: "light" },
      supportsDarkMode: { type: Boolean, default: true },
      colors: {
        primary: { type: String, required: true },
        secondary: { type: String, required: true },
        accent: { type: String, required: true },
        background: { type: String, required: true },
        sidebar: { type: String, required: true },
        header: { type: String, required: true },
        surface: { type: String, required: true },
        cardBackground: { type: String, required: true },
        text: { type: String, required: true },
        buttonText: { type: String, default: "#ffffff" },
        border: { type: String, required: true },
      },
      darkColors: {
        primary: { type: String, required: true },
        secondary: { type: String, required: true },
        accent: { type: String, required: true },
        background: { type: String, required: true },
        sidebar: { type: String, required: true },
        header: { type: String, required: true },
        surface: { type: String, required: true },
        cardBackground: { type: String, required: true },
        text: { type: String, required: true },
        buttonText: { type: String, default: "#ffffff" },
        border: { type: String, required: true },
      },
      typography: {
        fontFamily: { type: String, default: "Inter, Arial, sans-serif" },
      },
      shape: {
        borderRadius: {
          type: String,
          enum: ["sharp", "rounded", "pill"],
          default: "rounded",
        },
        spacing: {
          type: String,
          enum: ["compact", "comfortable", "spacious"],
          default: "comfortable",
        },
        shadowStyle: {
          type: String,
          enum: ["flat", "soft", "elevated"],
          default: "soft",
        },
      },
    },
    layoutConfiguration: {
      sidebarPosition: {
        type: String,
        enum: ["left", "right", "top"],
        default: "left",
      },
      sidebarWidth: {
        type: String,
        enum: ["narrow", "default", "wide"],
        default: "default",
      },
      collapsibleSidebar: { type: Boolean, default: true },
      headerPosition: {
        type: String,
        enum: ["sticky", "static"],
        default: "sticky",
      },
      contentWidth: {
        type: String,
        enum: ["standard", "wide", "full"],
        default: "wide",
      },
      gridLayout: {
        type: String,
        enum: ["2-col", "3-col", "4-col"],
        default: "4-col",
      },
      cardArrangement: {
        type: String,
        enum: ["featured-first", "uniform", "compact-strip"],
        default: "featured-first",
      },
      navigationStyle: {
        type: String,
        enum: ["pills", "sidebar-list", "tabs"],
        default: "sidebar-list",
      },
      responsiveLayout: {
        type: String,
        enum: ["adaptive", "mobile-drawer"],
        default: "adaptive",
      },
    },
    componentConfiguration: {
      showStatCards: { type: Boolean, default: true },
      showCharts: { type: Boolean, default: true },
      showTables: { type: Boolean, default: true },
      showRecentActivity: { type: Boolean, default: true },
      showProfileCard: { type: Boolean, default: true },
      showNotifications: { type: Boolean, default: true },
      navAppearance: {
        type: String,
        enum: ["icons-and-labels", "minimal"],
        default: "icons-and-labels",
      },
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
    },
  },
  { timestamps: true }
);

dashboardTemplateSchema.index({ status: 1, updatedAt: -1 });
dashboardTemplateSchema.index({ category: 1 });

module.exports = mongoose.model("DASHBOARD_TEMPLATE", dashboardTemplateSchema);
