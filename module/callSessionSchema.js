const mongoose = require("mongoose");

const callParticipantSubSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    status: {
      type: String,
      enum: ["RINGING", "JOINED", "DECLINED", "LEFT", "MISSED"],
      default: "RINGING",
    },
    joinedAt: {
      type: Date,
      default: null,
    },
    leftAt: {
      type: Date,
      default: null,
    },
  },
  { _id: false }
);

const callSessionSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CONVERSATION",
      required: true,
    },
    initiatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "USER",
      required: true,
    },
    callType: {
      type: String,
      enum: ["AUDIO", "VIDEO"],
      required: true,
    },
    isGroupCall: {
      type: Boolean,
      default: false,
    },
    participants: {
      type: [callParticipantSubSchema],
      default: [],
    },
    status: {
      type: String,
      enum: ["RINGING", "ACTIVE", "ENDED", "REJECTED", "MISSED"],
      default: "RINGING",
    },
    startedAt: {
      type: Date,
      default: null,
    },
    endedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

callSessionSchema.index({ conversationId: 1, createdAt: -1 });
callSessionSchema.index({ "participants.userId": 1, status: 1 });

module.exports = mongoose.model("CALL_SESSION", callSessionSchema);
