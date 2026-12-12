const mongoose = require("mongoose");

const ticketTransferHistorySchema = new mongoose.Schema(
  {
    ticketId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TICKET",
      required: true,
      index: true,
      immutable: true,
    },
    actionType: {
      type: String,
      enum: [
        "TICKET_CREATED",
        "ADMIN_ASSIGNED",
        "AGENT_CLAIMED",
        "AGENT_TRANSFERRED",
        "ESCALATED_TO_ADMIN",
        "ADMIN_REASSIGNED",
        "RETURNED_TO_AGENT",
        "STATUS_UPDATED",
        "TICKET_RESOLVED",
        "TICKET_CLOSED",
      ],
      required: true,
      immutable: true,
    },
    fromAgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
      immutable: true,
    },
    toAgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      default: null,
      immutable: true,
    },
    fromRole: {
      type: String,
      enum: ["customer", "supportAgent", "admin", "system", null],
      default: null,
      immutable: true,
    },
    toRole: {
      type: String,
      enum: ["customer", "supportAgent", "admin", "system", null],
      default: null,
      immutable: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
      immutable: true,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
      immutable: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 1500,
      default: "",
      immutable: true,
    },
    internalNote: {
      type: String,
      trim: true,
      maxlength: 1500,
      default: "",
      immutable: true,
    },
    priorityLevel: {
      type: String,
      enum: ["low", "medium", "high", "urgent", null],
      default: null,
      immutable: true,
    },
    previousStatus: {
      type: String,
      default: null,
      immutable: true,
    },
    newStatus: {
      type: String,
      default: null,
      immutable: true,
    },
    timestamp: {
      type: Date,
      default: Date.now,
      immutable: true,
    },
  },
  { versionKey: false }
);

function blockHistoryMutation(next) {
  const err = new Error("Ticket transfer and escalation history records are permanent and append-only.");
  if (typeof next === "function") return next(err);
  throw err;
}

ticketTransferHistorySchema.pre("updateOne", blockHistoryMutation);
ticketTransferHistorySchema.pre("updateMany", blockHistoryMutation);
ticketTransferHistorySchema.pre("findOneAndUpdate", blockHistoryMutation);
ticketTransferHistorySchema.pre("deleteOne", blockHistoryMutation);
ticketTransferHistorySchema.pre("deleteMany", blockHistoryMutation);
ticketTransferHistorySchema.pre("findOneAndDelete", blockHistoryMutation);

ticketTransferHistorySchema.index({ ticketId: 1, timestamp: 1 });
ticketTransferHistorySchema.index({ fromAgentId: 1, actionType: 1, timestamp: -1 });
ticketTransferHistorySchema.index({ toAgentId: 1, actionType: 1, timestamp: -1 });

module.exports = mongoose.model("TICKET_TRANSFER_HISTORY", ticketTransferHistorySchema);
