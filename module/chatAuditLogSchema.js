const mongoose = require("mongoose");

const chatAuditLogSchema = new mongoose.Schema(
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
    ActorRole: {
      type: String,
      required: true,
      trim: true,
      immutable: true,
    },
    ActionType: {
      type: String,
      enum: [
        "ADMIN_GROUP_VIEWED",
        "ADMIN_GROUP_MESSAGES_READ",
        "ADMIN_GROUP_ACTIVITY_VIEWED",
        "ADMIN_GROUP_SEARCHED",
        "PRIVATE_ACCESS_DENIED",
        "INVITATION_SENT",
        "INVITATION_ACCEPTED",
        "INVITATION_REJECTED",
        "INVITATION_CANCELLED",
        "GROUP_CREATED",
        "GROUP_UPDATED",
        "GROUP_MEMBER_ADDED",
        "GROUP_MEMBER_REMOVED",
        "GROUP_MEMBER_JOINED",
        "GROUP_MEMBER_LEFT",
        "TICKET_COLLAB_STARTED",
        "CALL_STARTED",
        "CALL_JOINED",
        "CALL_REJECTED",
        "CALL_ENDED",
      ],
      required: true,
      immutable: true,
    },
    ConversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CONVERSATION",
      default: null,
      immutable: true,
    },
    ConversationType: {
      type: String,
      default: null,
      immutable: true,
    },
    TargetUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
      immutable: true,
    },
    TicketId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TICKET",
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
  {
    timestamps: false,
    versionKey: false,
  }
);

function blockImmutableMutation(next) {
  const err = new Error("Chat audit records are immutable and cannot be modified or deleted.");
  if (typeof next === "function") return next(err);
  throw err;
}

chatAuditLogSchema.pre("updateOne", blockImmutableMutation);
chatAuditLogSchema.pre("updateMany", blockImmutableMutation);
chatAuditLogSchema.pre("findOneAndUpdate", blockImmutableMutation);
chatAuditLogSchema.pre("deleteOne", blockImmutableMutation);
chatAuditLogSchema.pre("deleteMany", blockImmutableMutation);
chatAuditLogSchema.pre("findOneAndDelete", blockImmutableMutation);

chatAuditLogSchema.index({ ConversationId: 1, CreatedAt: -1 });
chatAuditLogSchema.index({ ActorId: 1, CreatedAt: -1 });
chatAuditLogSchema.index({ ActionType: 1, CreatedAt: -1 });

module.exports = mongoose.model("CHAT_AUDIT_LOG", chatAuditLogSchema);
