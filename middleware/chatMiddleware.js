const AppError = require("../utils/AppError");
const { hasChatPermission } = require("../utils/chatPermissions");

const ALLOWED_ATTACHMENT_MIME_PREFIXES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
];

const MAX_ATTACHMENT_SIZE_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_ATTACHMENTS_PER_MESSAGE = 5;

function sanitizeText(value, maxLen = 4000) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLen);
}

function validateAttachments(attachments) {
  if (!attachments) return { valid: true, normalized: [] };
  if (!Array.isArray(attachments)) {
    return { valid: false, message: "Attachments must be an array." };
  }
  if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      valid: false,
      message: `Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} attachments allowed per message.`,
    };
  }

  const normalized = [];
  for (const item of attachments) {
    if (!item || typeof item !== "object") {
      return { valid: false, message: "Invalid attachment payload." };
    }
    const url = String(item.url || "").trim();
    const fileName = sanitizeText(item.fileName || "attachment", 200);
    const mimeType = String(item.mimeType || "").toLowerCase().split(";")[0].trim();
    const size = Number(item.size || 0);

    if (!url || (!url.startsWith("data:") && !url.startsWith("https://") && !url.startsWith("http://"))) {
      return { valid: false, message: "Invalid attachment URL protocol." };
    }

    // Explicitly block SVG/HTML/script data URIs or MIME types
    if (
      mimeType.includes("svg") ||
      mimeType.includes("html") ||
      mimeType.includes("javascript") ||
      !ALLOWED_ATTACHMENT_MIME_PREFIXES.includes(mimeType)
    ) {
      return {
        valid: false,
        message: `Unsupported or restricted file type: ${mimeType || "unknown"}`,
      };
    }

    if (Number.isNaN(size) || size < 0 || size > MAX_ATTACHMENT_SIZE_BYTES) {
      return {
        valid: false,
        message: "Attachment exceeds maximum allowed size of 5MB.",
      };
    }

    // Also guard raw base64 payload size (~6.9MB string for 5MB binary)
    if (url.startsWith("data:") && url.length > MAX_ATTACHMENT_SIZE_BYTES * 1.45) {
      return {
        valid: false,
        message: "Encoded attachment exceeds size limit.",
      };
    }

    normalized.push({
      url,
      fileName: fileName || "file",
      mimeType,
      size,
    });
  }

  return { valid: true, normalized };
}

function createRateLimiter({ windowMs = 60 * 1000, max = 60, name = "chat" } = {}) {
  const hits = new Map();

  return (req, res, next) => {
    const key = `${name}:${String(req.user?._id || req.ip || "anon")}`;
    const now = Date.now();
    const timestamps = hits.get(key) || [];
    const recent = timestamps.filter((ts) => now - ts < windowMs);

    if (recent.length >= max) {
      hits.set(key, recent);
      return next(
        new AppError("Too many requests. Please slow down and try again shortly.", 429)
      );
    }

    recent.push(now);
    hits.set(key, recent);

    if (hits.size > 5000) {
      for (const [k, list] of hits.entries()) {
        if (!list.length || now - list[list.length - 1] >= windowMs) {
          hits.delete(k);
        }
      }
    }

    return next();
  };
}

const requirePermission = (permission) => (req, res, next) => {
  if (!req.user || !hasChatPermission(req.user, permission)) {
    return next(new AppError("Forbidden: missing required permission.", 403));
  }
  return next();
};

module.exports = {
  sanitizeText,
  validateAttachments,
  createRateLimiter,
  requirePermission,
  MAX_ATTACHMENT_SIZE_BYTES,
  ALLOWED_ATTACHMENT_MIME_PREFIXES,
};
