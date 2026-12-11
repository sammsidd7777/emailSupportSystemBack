/**
 * Theme defaults, validation and response shaping.
 * DEFAULT_THEME must match src/theme/themeDefaults.js in the frontend.
 */

const ROLES = ["admin", "agent", "customer"];
const MODES = ["light", "dark"];
const PALETTE_KEYS = ["primary", "secondary", "accent", "background", "surface", "text", "border"];
const HEX = /^#[0-9a-fA-F]{6}$/;

const DEFAULT_THEME = {
  mode: "light",
  roles: {
    admin: {
      light: { primary: "#1f7a4d", secondary: "#0f3d28", accent: "#63c192", background: "#e9ecea", surface: "#ffffff", text: "#0f3d28", border: "#e4e8e5" },
      dark: { primary: "#4cc38a", secondary: "#0f3d28", accent: "#1f7a4d", background: "#0b1410", surface: "#131f19", text: "#e6f2ec", border: "#24372e" },
    },
    agent: {
      light: { primary: "#2563eb", secondary: "#312e81", accent: "#93c5fd", background: "#f3f5fa", surface: "#ffffff", text: "#1e1b4b", border: "#e1e6f0" },
      dark: { primary: "#60a5fa", secondary: "#3730a3", accent: "#1e3a8a", background: "#0b0f1d", surface: "#131a2d", text: "#e4e9f7", border: "#263150" },
    },
    customer: {
      light: { primary: "#0d9488", secondary: "#115e59", accent: "#67e8f9", background: "#f2f8f7", surface: "#ffffff", text: "#134e4a", border: "#d7e8e5" },
      dark: { primary: "#2dd4bf", secondary: "#115e59", accent: "#155e75", background: "#08151a", surface: "#0f1f25", text: "#e0f2f1", border: "#1d3a40" },
    },
  },
};

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unknownKeys = (obj, allowed) => Object.keys(obj).filter((k) => !allowed.includes(k));

/**
 * Validates an incoming theme body.
 * Returns { value } with a clean copy, or { error } with a readable message.
 */
function validateTheme(input) {
  if (!isPlainObject(input)) return { error: "Body must be a theme object." };

  const extra = unknownKeys(input, ["mode", "roles"]);
  if (extra.length) return { error: `Unknown field(s): ${extra.join(", ")}` };

  if (!MODES.includes(input.mode)) return { error: 'mode must be "light" or "dark".' };
  if (!isPlainObject(input.roles)) return { error: "roles is required." };

  const extraRoles = unknownKeys(input.roles, ROLES);
  if (extraRoles.length) return { error: `Unknown role(s): ${extraRoles.join(", ")}` };

  const roles = {};
  for (const role of ROLES) {
    const variants = input.roles[role];
    if (!isPlainObject(variants)) return { error: `Missing role: ${role}` };

    const extraVariants = unknownKeys(variants, MODES);
    if (extraVariants.length) return { error: `Unknown mode in ${role}: ${extraVariants.join(", ")}` };

    roles[role] = {};
    for (const mode of MODES) {
      const palette = variants[mode];
      const where = `${role}.${mode}`;
      if (!isPlainObject(palette)) return { error: `Missing palette: ${where}` };

      const extraKeys = unknownKeys(palette, PALETTE_KEYS);
      if (extraKeys.length) return { error: `Unknown color field(s) in ${where}: ${extraKeys.join(", ")}` };

      roles[role][mode] = {};
      for (const key of PALETTE_KEYS) {
        const value = palette[key];
        if (typeof value !== "string" || !HEX.test(value)) {
          return { error: `Invalid color ${where}.${key}: use a 6-digit hex like #1f7a4d.` };
        }
        roles[role][mode][key] = value.toLowerCase();
      }
    }
  }

  return { value: { mode: input.mode, roles } };
}

/** Converts a stored (lean) THEME document into the shape the frontend expects. */
const toThemeResponse = (doc) => ({
  mode: doc.Mode,
  roles: doc.Roles,
  updatedAt: doc.updatedAt ?? null,
  updatedBy: doc.UpdatedBy ? String(doc.UpdatedBy) : null,
});

module.exports = { DEFAULT_THEME, validateTheme, toThemeResponse };
