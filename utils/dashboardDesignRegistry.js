const DASHBOARD_TEMPLATE = require("../module/dashboardTemplateSchema");
const ROLE_DASHBOARD_ASSIGNMENT = require("../module/roleDashboardAssignmentSchema");
const TEMPLATE_VERSION = require("../module/templateVersionSchema");

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

const REGISTERED_LAYOUTS = [
  {
    key: "emerald-sidebar",
    name: "Executive Sidebar Layout",
    description: "Classic CRM left navigation rail with featured KPI card and executive operational grid.",
    supportedFeatures: ["sidebar", "featured-kpi", "charts", "tables"],
  },
  {
    key: "agent-glass",
    name: "Workspace Glass Layout",
    description: "Layered translucent workspace cards with compact pill navigation and live workload meter.",
    supportedFeatures: ["sidebar", "pill-nav", "workload-meter", "tables"],
  },
  {
    key: "teal-portal",
    name: "Customer Portal Hero Layout",
    description: "Gradient hero header paired with circular progress tracker and streamlined ticket feed.",
    supportedFeatures: ["hero-banner", "progress-ring", "ticket-feed"],
  },
  {
    key: "compact-topbar",
    name: "Compact Topbar Operations",
    description: "Full-width workspace with top navigation bar for high-density ticket triage.",
    supportedFeatures: ["top-nav", "dense-grid", "tables"],
  },
  {
    key: "split-analytics",
    name: "Split Analytics Studio",
    description: "Multi-column analytical command layout prioritizing visual charts and SLA breakdown.",
    supportedFeatures: ["sidebar", "split-charts", "tables"],
  },
];

const REGISTERED_ROLES = [
  { roleKey: "admin", roleLabel: "Admin", defaultTemplateId: "crm-emerald-executive" },
  { roleKey: "supportAgent", roleLabel: "Support Agent", defaultTemplateId: "crm-indigo-workspace" },
  { roleKey: "customer", roleLabel: "Customer / User", defaultTemplateId: "crm-teal-portal" },
  { roleKey: "tl", roleLabel: "Team Leader", defaultTemplateId: "crm-indigo-workspace" },
  { roleKey: "qa", roleLabel: "Quality Analyst (QA)", defaultTemplateId: "crm-teal-portal" },
];

const ALLOWED_FONTS = [
  "Inter, Arial, sans-serif",
  "Outfit, Inter, sans-serif",
  "Plus Jakarta Sans, Inter, sans-serif",
  "system-ui, sans-serif",
  "Georgia, serif",
];

const BUILT_IN_TEMPLATES = [
  {
    templateId: "crm-emerald-executive",
    name: "Admin Green Design",
    description: "Existing Admin Dashboard design featuring Emerald Green accents, executive KPI cards, and operations layout.",
    category: "executive",
    layoutType: "emerald-sidebar",
    isBuiltIn: true,
    status: "ACTIVE",
    version: 1,
    compatibleRoles: ["admin", "supportAgent", "customer", "tl", "qa"],
    themeConfiguration: {
      mode: "light",
      supportsDarkMode: true,
      colors: {
        primary: "#1f7a4d",
        secondary: "#0f3d28",
        accent: "#63c192",
        background: "#e9ecea",
        sidebar: "#ffffff",
        header: "#ffffff",
        surface: "#ffffff",
        cardBackground: "#ffffff",
        text: "#0f3d28",
        buttonText: "#ffffff",
        border: "#e4e8e5",
      },
      darkColors: {
        primary: "#4cc38a",
        secondary: "#0f3d28",
        accent: "#1f7a4d",
        background: "#0b1410",
        sidebar: "#111b16",
        header: "#111b16",
        surface: "#131f19",
        cardBackground: "#131f19",
        text: "#e6f2ec",
        buttonText: "#ffffff",
        border: "#24372e",
      },
      typography: { fontFamily: "Inter, Arial, sans-serif" },
      shape: { borderRadius: "rounded", spacing: "comfortable", shadowStyle: "soft" },
    },
    layoutConfiguration: {
      sidebarPosition: "left",
      sidebarWidth: "default",
      collapsibleSidebar: true,
      headerPosition: "sticky",
      contentWidth: "wide",
      gridLayout: "4-col",
      cardArrangement: "featured-first",
      navigationStyle: "sidebar-list",
      responsiveLayout: "adaptive",
    },
    componentConfiguration: {
      showStatCards: true,
      showCharts: true,
      showTables: true,
      showRecentActivity: true,
      showProfileCard: true,
      showNotifications: true,
      navAppearance: "icons-and-labels",
    },
  },
  {
    templateId: "crm-indigo-workspace",
    name: "Agent Purple Design",
    description: "Existing Agent Dashboard design featuring signature Purple workspace palette, pill navigation, and queue cards.",
    category: "workspace",
    layoutType: "agent-glass",
    isBuiltIn: true,
    status: "ACTIVE",
    version: 1,
    compatibleRoles: ["admin", "supportAgent", "customer", "tl", "qa"],
    themeConfiguration: {
      mode: "light",
      supportsDarkMode: true,
      colors: {
        primary: "#7c3aed",
        secondary: "#4c1d95",
        accent: "#c4b5fd",
        background: "#f6f2fc",
        sidebar: "#faf8ff",
        header: "#ffffff",
        surface: "#ffffff",
        cardBackground: "#ffffff",
        text: "#2e1065",
        buttonText: "#ffffff",
        border: "#e5dcfb",
      },
      darkColors: {
        primary: "#a78bfa",
        secondary: "#5b21b6",
        accent: "#7c3aed",
        background: "#120d21",
        sidebar: "#19122e",
        header: "#19122e",
        surface: "#1d1535",
        cardBackground: "#1d1535",
        text: "#ede9fe",
        buttonText: "#ffffff",
        border: "#322457",
      },
      typography: { fontFamily: "Outfit, Inter, sans-serif" },
      shape: { borderRadius: "pill", spacing: "comfortable", shadowStyle: "soft" },
    },
    layoutConfiguration: {
      sidebarPosition: "left",
      sidebarWidth: "default",
      collapsibleSidebar: true,
      headerPosition: "sticky",
      contentWidth: "wide",
      gridLayout: "4-col",
      cardArrangement: "uniform",
      navigationStyle: "pills",
      responsiveLayout: "adaptive",
    },
    componentConfiguration: {
      showStatCards: true,
      showCharts: true,
      showTables: true,
      showRecentActivity: true,
      showProfileCard: true,
      showNotifications: true,
      navAppearance: "icons-and-labels",
    },
  },
  {
    templateId: "crm-teal-portal",
    name: "Customer Teal Design",
    description: "Existing Customer Dashboard design featuring serene Teal accents, hero banner, and portal ticket feed.",
    category: "portal",
    layoutType: "teal-portal",
    isBuiltIn: true,
    status: "ACTIVE",
    version: 1,
    compatibleRoles: ["admin", "supportAgent", "customer", "tl", "qa"],
    themeConfiguration: {
      mode: "light",
      supportsDarkMode: true,
      colors: {
        primary: "#0d9488",
        secondary: "#115e59",
        accent: "#67e8f9",
        background: "#f2f8f7",
        sidebar: "#ffffff",
        header: "#ffffff",
        surface: "#ffffff",
        cardBackground: "#ffffff",
        text: "#134e4a",
        buttonText: "#ffffff",
        border: "#d7e8e5",
      },
      darkColors: {
        primary: "#2dd4bf",
        secondary: "#115e59",
        accent: "#155e75",
        background: "#08151a",
        sidebar: "#0c1c22",
        header: "#0c1c22",
        surface: "#0f1f25",
        cardBackground: "#0f1f25",
        text: "#e0f2f1",
        buttonText: "#ffffff",
        border: "#1d3a40",
      },
      typography: { fontFamily: "Inter, Arial, sans-serif" },
      shape: { borderRadius: "rounded", spacing: "spacious", shadowStyle: "soft" },
    },
    layoutConfiguration: {
      sidebarPosition: "left",
      sidebarWidth: "default",
      collapsibleSidebar: true,
      headerPosition: "sticky",
      contentWidth: "standard",
      gridLayout: "3-col",
      cardArrangement: "featured-first",
      navigationStyle: "sidebar-list",
      responsiveLayout: "adaptive",
    },
    componentConfiguration: {
      showStatCards: true,
      showCharts: true,
      showTables: true,
      showRecentActivity: true,
      showProfileCard: true,
      showNotifications: true,
      navAppearance: "icons-and-labels",
    },
  },
  {
    templateId: "crm-slate-analytics",
    name: "Slate Analytics Command",
    description: "High-density analytical dashboard suited for Team Leaders, QA reviewers, and Operations Leads.",
    category: "analytics",
    layoutType: "split-analytics",
    isBuiltIn: true,
    status: "ACTIVE",
    version: 1,
    compatibleRoles: ["admin", "supportAgent", "customer", "tl", "qa"],
    themeConfiguration: {
      mode: "light",
      supportsDarkMode: true,
      colors: {
        primary: "#4f46e5",
        secondary: "#1e293b",
        accent: "#a5b4fc",
        background: "#f1f5f9",
        sidebar: "#0f172a",
        header: "#ffffff",
        surface: "#ffffff",
        cardBackground: "#ffffff",
        text: "#0f172a",
        buttonText: "#ffffff",
        border: "#e2e8f0",
      },
      darkColors: {
        primary: "#818cf8",
        secondary: "#1e293b",
        accent: "#4338ca",
        background: "#090d16",
        sidebar: "#0f172a",
        header: "#111827",
        surface: "#151d2e",
        cardBackground: "#151d2e",
        text: "#f1f5f9",
        buttonText: "#ffffff",
        border: "#293548",
      },
      typography: { fontFamily: "Plus Jakarta Sans, Inter, sans-serif" },
      shape: { borderRadius: "sharp", spacing: "compact", shadowStyle: "flat" },
    },
    layoutConfiguration: {
      sidebarPosition: "left",
      sidebarWidth: "narrow",
      collapsibleSidebar: true,
      headerPosition: "sticky",
      contentWidth: "full",
      gridLayout: "4-col",
      cardArrangement: "compact-strip",
      navigationStyle: "tabs",
      responsiveLayout: "adaptive",
    },
    componentConfiguration: {
      showStatCards: true,
      showCharts: true,
      showTables: true,
      showRecentActivity: true,
      showProfileCard: true,
      showNotifications: true,
      navAppearance: "icons-and-labels",
    },
  },
];

function stripHtml(value, maxLen = 200) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeRoleKey(role) {
  const raw = stripHtml(role, 40);
  const lower = raw.toLowerCase();
  if (lower === "admin") return "admin";
  if (lower === "supportagent" || lower === "support_agent" || lower === "agent") {
    return "supportAgent";
  }
  if (lower === "customer" || lower === "user") return "customer";
  return raw;
}

function validateColorSet(colors, fallbackColors, label) {
  const keys = Object.keys(fallbackColors);
  const out = {};
  const src = colors && typeof colors === "object" ? colors : {};
  for (const key of keys) {
    const val = src[key] !== undefined ? String(src[key]).trim() : fallbackColors[key];
    if (!HEX_RE.test(val)) {
      return { error: `Invalid hex color for ${label}.${key}. Expected #RRGGBB.` };
    }
    out[key] = val.toLowerCase();
  }
  return { value: out };
}

function validateAndSanitizeTemplateInput(input, { isUpdate = false, existing = null } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "Template configuration payload must be an object." };
  }

  const base = existing || BUILT_IN_TEMPLATES[0];
  const templateId = isUpdate
    ? existing.templateId
    : stripHtml(input.templateId || "", 60)
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "");

  if (!templateId || templateId.length < 3) {
    return { error: "Unique templateId (at least 3 alphanumeric/hyphen characters) is required." };
  }

  const name = stripHtml(input.name ?? existing?.name ?? "", 100);
  if (!name) return { error: "Template name is required." };

  const description = stripHtml(input.description ?? existing?.description ?? "", 500);

  const allowedCategories = ["executive", "workspace", "portal", "analytics", "custom"];
  const category = allowedCategories.includes(input.category)
    ? input.category
    : existing?.category || "custom";

  const layoutKeys = REGISTERED_LAYOUTS.map((l) => l.key);
  const layoutType = layoutKeys.includes(input.layoutType)
    ? input.layoutType
    : existing?.layoutType || "emerald-sidebar";

  const status = ["ACTIVE", "INACTIVE"].includes(input.status)
    ? input.status
    : existing?.status || "ACTIVE";

  const rawRoles = Array.isArray(input.compatibleRoles)
    ? input.compatibleRoles
    : existing?.compatibleRoles || ["admin", "supportAgent", "customer"];
  const compatibleRoles = Array.from(
    new Set(rawRoles.map(normalizeRoleKey).filter(Boolean))
  );
  if (!compatibleRoles.length) {
    return { error: "Select at least one compatible role for this template." };
  }

  const incomingTheme = input.themeConfiguration || {};
  const baseTheme = base.themeConfiguration;

  const lightCheck = validateColorSet(
    incomingTheme.colors,
    baseTheme.colors,
    "themeConfiguration.colors"
  );
  if (lightCheck.error) return { error: lightCheck.error };

  const darkCheck = validateColorSet(
    incomingTheme.darkColors || incomingTheme.colors,
    baseTheme.darkColors,
    "themeConfiguration.darkColors"
  );
  if (darkCheck.error) return { error: darkCheck.error };

  const font = ALLOWED_FONTS.includes(incomingTheme.typography?.fontFamily)
    ? incomingTheme.typography.fontFamily
    : baseTheme.typography.fontFamily;

  const radius = ["sharp", "rounded", "pill"].includes(incomingTheme.shape?.borderRadius)
    ? incomingTheme.shape.borderRadius
    : baseTheme.shape.borderRadius;
  const spacing = ["compact", "comfortable", "spacious"].includes(incomingTheme.shape?.spacing)
    ? incomingTheme.shape.spacing
    : baseTheme.shape.spacing;
  const shadow = ["flat", "soft", "elevated"].includes(incomingTheme.shape?.shadowStyle)
    ? incomingTheme.shape.shadowStyle
    : baseTheme.shape.shadowStyle;

  const themeConfiguration = {
    mode: ["light", "dark"].includes(incomingTheme.mode)
      ? incomingTheme.mode
      : baseTheme.mode,
    supportsDarkMode:
      incomingTheme.supportsDarkMode !== undefined
        ? Boolean(incomingTheme.supportsDarkMode)
        : baseTheme.supportsDarkMode,
    colors: lightCheck.value,
    darkColors: darkCheck.value,
    typography: { fontFamily: font },
    shape: { borderRadius: radius, spacing, shadowStyle: shadow },
  };

  const inLayout = input.layoutConfiguration || {};
  const baseLayout = base.layoutConfiguration;
  const layoutConfiguration = {
    sidebarPosition: ["left", "right", "top"].includes(inLayout.sidebarPosition)
      ? inLayout.sidebarPosition
      : baseLayout.sidebarPosition,
    sidebarWidth: ["narrow", "default", "wide"].includes(inLayout.sidebarWidth)
      ? inLayout.sidebarWidth
      : baseLayout.sidebarWidth,
    collapsibleSidebar:
      inLayout.collapsibleSidebar !== undefined
        ? Boolean(inLayout.collapsibleSidebar)
        : baseLayout.collapsibleSidebar,
    headerPosition: ["sticky", "static"].includes(inLayout.headerPosition)
      ? inLayout.headerPosition
      : baseLayout.headerPosition,
    contentWidth: ["standard", "wide", "full"].includes(inLayout.contentWidth)
      ? inLayout.contentWidth
      : baseLayout.contentWidth,
    gridLayout: ["2-col", "3-col", "4-col"].includes(inLayout.gridLayout)
      ? inLayout.gridLayout
      : baseLayout.gridLayout,
    cardArrangement: ["featured-first", "uniform", "compact-strip"].includes(
      inLayout.cardArrangement
    )
      ? inLayout.cardArrangement
      : baseLayout.cardArrangement,
    navigationStyle: ["pills", "sidebar-list", "tabs"].includes(inLayout.navigationStyle)
      ? inLayout.navigationStyle
      : baseLayout.navigationStyle,
    responsiveLayout: ["adaptive", "mobile-drawer"].includes(inLayout.responsiveLayout)
      ? inLayout.responsiveLayout
      : baseLayout.responsiveLayout,
  };

  const inComp = input.componentConfiguration || {};
  const baseComp = base.componentConfiguration;
  const componentConfiguration = {
    showStatCards:
      inComp.showStatCards !== undefined ? Boolean(inComp.showStatCards) : baseComp.showStatCards,
    showCharts:
      inComp.showCharts !== undefined ? Boolean(inComp.showCharts) : baseComp.showCharts,
    showTables:
      inComp.showTables !== undefined ? Boolean(inComp.showTables) : baseComp.showTables,
    showRecentActivity:
      inComp.showRecentActivity !== undefined
        ? Boolean(inComp.showRecentActivity)
        : baseComp.showRecentActivity,
    showProfileCard:
      inComp.showProfileCard !== undefined
        ? Boolean(inComp.showProfileCard)
        : baseComp.showProfileCard,
    showNotifications:
      inComp.showNotifications !== undefined
        ? Boolean(inComp.showNotifications)
        : baseComp.showNotifications,
    navAppearance: ["icons-and-labels", "minimal"].includes(inComp.navAppearance)
      ? inComp.navAppearance
      : baseComp.navAppearance,
  };

  return {
    value: {
      templateId,
      name,
      description,
      category,
      layoutType,
      status,
      compatibleRoles,
      themeConfiguration,
      layoutConfiguration,
      componentConfiguration,
    },
  };
}

function toTemplateSnapshot(doc) {
  return {
    templateId: doc.templateId,
    name: doc.name,
    description: doc.description,
    category: doc.category,
    layoutType: doc.layoutType,
    status: doc.status,
    compatibleRoles: [...(doc.compatibleRoles || [])],
    themeConfiguration: JSON.parse(JSON.stringify(doc.themeConfiguration)),
    layoutConfiguration: JSON.parse(JSON.stringify(doc.layoutConfiguration)),
    componentConfiguration: JSON.parse(JSON.stringify(doc.componentConfiguration)),
  };
}

let seededOnce = false;

async function ensureSeededDesignSystem() {
  if (seededOnce) return;

  for (const tpl of BUILT_IN_TEMPLATES) {
    const existing = await DASHBOARD_TEMPLATE.findOne({ templateId: tpl.templateId });
    if (!existing) {
      await DASHBOARD_TEMPLATE.create(tpl);
      await TEMPLATE_VERSION.create({
        templateId: tpl.templateId,
        version: 1,
        snapshot: toTemplateSnapshot(tpl),
        changeDescription: "Initial built-in template registration",
      });
    } else if (existing.isBuiltIn && existing.version === 1 && !existing.updatedBy) {
      existing.name = tpl.name;
      existing.description = tpl.description;
      existing.themeConfiguration = tpl.themeConfiguration;
      existing.layoutConfiguration = tpl.layoutConfiguration;
      await existing.save();
    }
  }

  for (const r of REGISTERED_ROLES) {
    const existingAssign = await ROLE_DASHBOARD_ASSIGNMENT.findOne({
      roleKey: r.roleKey,
      isActive: true,
    }).lean();
    if (!existingAssign) {
      const tplDoc = await DASHBOARD_TEMPLATE.findOne({
        templateId: r.defaultTemplateId,
      }).lean();
      await ROLE_DASHBOARD_ASSIGNMENT.create({
        roleKey: r.roleKey,
        roleLabel: r.roleLabel,
        templateId: r.defaultTemplateId,
        templateRef: tplDoc?._id || null,
        isActive: true,
      });
    }
  }

  seededOnce = true;
}

function resetSeedFlagForTest() {
  seededOnce = false;
}

module.exports = {
  REGISTERED_LAYOUTS,
  REGISTERED_ROLES,
  ALLOWED_FONTS,
  BUILT_IN_TEMPLATES,
  stripHtml,
  normalizeRoleKey,
  validateAndSanitizeTemplateInput,
  toTemplateSnapshot,
  ensureSeededDesignSystem,
  resetSeedFlagForTest,
};
