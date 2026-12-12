const mongoose = require("mongoose");
const AppError = require("../utils/AppError");
const USER = require("../module/userSchema");
const TICKET = require("../module/ticketSchema");
const TICKET_TRANSFER_HISTORY = require("../module/ticketTransferHistorySchema");
const { computeAgentAvailability } = require("../utils/agentAvailability");
const { createNotification } = require("../utils/impersonationHelpers");
const {
  recordTicketHistoryEvent,
  emitTicketSocketUpdate,
  notifyAdminsOfTicketEvent,
} = require("../utils/ticketHistoryHelper");

const ALLOWED_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);

function sanitizeText(val, max = 500) {
  return String(val || "")
    .replace(/<[^>]*>/g, "")
    .trim()
    .slice(0, max);
}

// 1. Eligible active support agents with real-time availability
exports.getEligibleTransferAgents = async (req, res, next) => {
  try {
    const query = { Role: "supportAgent", Status: { $ne: false } };
    const agents = await USER.find(query)
      .select("_id Name Email Role Status AgentRole createdAt")
      .sort({ Name: 1 })
      .lean();

    const filtered =
      req.user.Role === "supportAgent"
        ? agents.filter((a) => String(a._id) !== String(req.user._id))
        : agents;

    const enriched = await Promise.all(
      filtered.map(async (agent) => {
        const av = await computeAgentAvailability(agent._id);
        return {
          ...agent,
          agentCode: `AGT-${String(agent._id).slice(-5).toUpperCase()}`,
          availability: {
            state: av.state,
            eligibleForTickets: av.eligibleForTickets,
            reason: av.reason || "",
          },
        };
      })
    );

    return res.status(200).json({
      success: true,
      agents: enriched,
    });
  } catch (err) {
    return next(err);
  }
};

// 2. Complete ticket escalation & transfer timeline
exports.getTicketEscalationHistory = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const ticket = await TICKET.findById(ticketId)
      .populate("RequesterId", "Name Email Role")
      .populate("AssignedTo", "Name Email Role")
      .populate("OriginalAssignedTo", "Name Email Role")
      .populate("EscalatedBy", "Name Email Role")
      .lean();

    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const rawHistory = await TICKET_TRANSFER_HISTORY.find({ ticketId: ticket._id })
      .populate("fromAgentId", "Name Email Role")
      .populate("toAgentId", "Name Email Role")
      .populate("performedBy", "Name Email Role")
      .sort({ timestamp: 1 })
      .lean();

    const userIdStr = String(req.user._id);
    const userRole = req.user.Role;

    if (userRole === "customer") {
      const reqId = ticket.RequesterId?._id || ticket.RequesterId;
      if (String(reqId) !== userIdStr) {
        return next(new AppError("You do not have access to this ticket's history.", 403));
      }
    } else if (userRole === "supportAgent") {
      const currAssigned = ticket.AssignedTo?._id || ticket.AssignedTo;
      const origAssigned = ticket.OriginalAssignedTo?._id || ticket.OriginalAssignedTo;
      const escalatedBy = ticket.EscalatedBy?._id || ticket.EscalatedBy;
      const inChain = rawHistory.some(
        (ev) =>
          String(ev.fromAgentId?._id || ev.fromAgentId || "") === userIdStr ||
          String(ev.toAgentId?._id || ev.toAgentId || "") === userIdStr ||
          String(ev.performedBy?._id || ev.performedBy || "") === userIdStr
      );
      const isInvolved =
        String(currAssigned || "") === userIdStr ||
        String(origAssigned || "") === userIdStr ||
        String(escalatedBy || "") === userIdStr ||
        inChain;
      if (!isInvolved) {
        return next(new AppError("You are not authorized to view this ticket's escalation chain.", 403));
      }
    }

    // Ensure root creation event is always represented even for historical tickets
    let timeline = rawHistory.map((ev) => ({
      ...ev,
      internalNote: userRole === "customer" ? "" : ev.internalNote,
    }));

    if (!timeline.some((ev) => ev.actionType === "TICKET_CREATED")) {
      timeline.unshift({
        _id: `root-${ticket._id}`,
        ticketId: ticket._id,
        actionType: "TICKET_CREATED",
        fromAgentId: ticket.RequesterId || null,
        toAgentId: null,
        fromRole: "customer",
        toRole: "system",
        performedBy: ticket.RequesterId || { Name: ticket.RequesterEmail, Role: "customer" },
        reason: "Customer opened support request",
        description: "",
        internalNote: "",
        priorityLevel: ticket.Priority,
        previousStatus: null,
        newStatus: "open",
        timestamp: ticket.createdAt,
      });
    }

    return res.status(200).json({
      success: true,
      ticket: {
        _id: ticket._id,
        TicketNumber: ticket.TicketNumber,
        Subject: ticket.Subject,
        Status: ticket.Status,
        Priority: ticket.Priority,
        AssignedTo: ticket.AssignedTo || null,
        OriginalAssignedTo: ticket.OriginalAssignedTo || null,
        EscalationStatus: ticket.EscalationStatus || "NONE",
        EscalatedBy: ticket.EscalatedBy || null,
        EscalatedAt: ticket.EscalatedAt || null,
        EscalationReason: ticket.EscalationReason || "",
        EscalationDescription: ticket.EscalationDescription || "",
        TransferCount: ticket.TransferCount || 0,
      },
      timeline,
    });
  } catch (err) {
    return next(err);
  }
};

// 3. Agent-to-Agent Ticket Transfer (with strict availability, ownership & race guard)
exports.transferTicketToAgent = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { targetAgentId, reason, internalNote = "" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const cleanReason = sanitizeText(reason, 500);
    const cleanNote = sanitizeText(internalNote, 1500);

    if (!targetAgentId || !mongoose.Types.ObjectId.isValid(targetAgentId)) {
      return next(new AppError("Valid receiving agent is required.", 400));
    }
    if (!cleanReason) {
      return next(new AppError("Transfer reason is required.", 400));
    }

    const isAdmin = req.user.Role === "admin";
    if (!isAdmin && req.user.Role !== "supportAgent") {
      return next(new AppError("Not authorized to transfer tickets.", 403));
    }

    if (String(targetAgentId) === String(req.user._id)) {
      return next(new AppError("You cannot transfer a ticket to yourself.", 400));
    }

    const existingTicket = await TICKET.findById(ticketId);
    if (!existingTicket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const currentStatus = String(existingTicket.Status || "open").toLowerCase();
    if (["resolved", "closed"].includes(currentStatus)) {
      return next(new AppError("Cannot transfer a resolved or closed ticket.", 400));
    }

    if (existingTicket.EscalationStatus === "ESCALATED_TO_ADMIN" && !isAdmin) {
      return next(
        new AppError(
          "This ticket is currently escalated to Admin and awaits Admin review.",
          409
        )
      );
    }

    if (!isAdmin && String(existingTicket.AssignedTo || "") !== String(req.user._id)) {
      return next(
        new AppError("Only the currently assigned ticket owner can transfer this ticket.", 403)
      );
    }

    if (String(existingTicket.AssignedTo || "") === String(targetAgentId)) {
      return next(new AppError("This ticket is already assigned to the selected agent.", 400));
    }

    // Validate receiving agent eligibility via centralized attendance & availability rules
    const availability = await computeAgentAvailability(targetAgentId);
    const targetAgent = availability.user || (await USER.findById(targetAgentId));
    if (!targetAgent || targetAgent.Role !== "supportAgent" || targetAgent.Status === false) {
      return next(new AppError("Receiving agent not found or inactive.", 404));
    }
    if (!availability.eligibleForTickets) {
      return next(
        new AppError(
          availability.reason ||
            `Selected agent is unavailable (${availability.state}) and cannot receive transferred tickets.`,
          409
        )
      );
    }

    const previousOwnerId = existingTicket.AssignedTo || null;
    const originalOwnerToSet = existingTicket.OriginalAssignedTo || previousOwnerId || targetAgent._id;

    // Atomic ownership transition prevents simultaneous duplicate transfers
    const atomicFilter = {
      _id: existingTicket._id,
      Status: { $nin: ["resolved", "closed"] },
      ...(isAdmin ? {} : { AssignedTo: req.user._id }),
      ...(previousOwnerId && isAdmin ? { AssignedTo: previousOwnerId } : {}),
    };

    const nextStatus = currentStatus === "open" ? "in_progress" : existingTicket.Status;
    const now = new Date();

    const updated = await TICKET.findOneAndUpdate(
      atomicFilter,
      {
        $set: {
          AssignedTo: targetAgent._id,
          Assigned: true,
          OriginalAssignedTo: originalOwnerToSet,
          Status: nextStatus,
          LastTransferredAt: now,
          ...(existingTicket.EscalationStatus === "ESCALATED_TO_ADMIN"
            ? { EscalationStatus: "RETURNED_TO_AGENT" }
            : {}),
        },
        $inc: { TransferCount: 1 },
      },
      { new: true }
    ).populate("AssignedTo OriginalAssignedTo", "Name Email Role");

    if (!updated) {
      return next(
        new AppError(
          "Concurrent modification detected: ticket ownership changed before transfer completed.",
          409
        )
      );
    }

    // Post-transfer race-condition recheck on receiving agent availability
    const postCheck = await computeAgentAvailability(targetAgent._id);
    if (!postCheck.eligibleForTickets) {
      await TICKET.findOneAndUpdate(
        { _id: existingTicket._id, AssignedTo: targetAgent._id },
        {
          $set: {
            AssignedTo: previousOwnerId,
            Assigned: Boolean(previousOwnerId),
            Status: existingTicket.Status,
          },
          $inc: { TransferCount: -1 },
        }
      );
      return next(
        new AppError(
          postCheck.reason || `Receiving agent became unavailable (${postCheck.state}) during transfer.`,
          409
        )
      );
    }

    const historyRecord = await recordTicketHistoryEvent({
      ticketId: updated._id,
      actionType: isAdmin ? "ADMIN_REASSIGNED" : "AGENT_TRANSFERRED",
      fromAgentId: previousOwnerId,
      toAgentId: targetAgent._id,
      fromRole: isAdmin ? "admin" : "supportAgent",
      toRole: "supportAgent",
      performedBy: req.user._id,
      reason: cleanReason,
      internalNote: cleanNote,
      priorityLevel: updated.Priority,
      previousStatus: existingTicket.Status,
      newStatus: updated.Status,
      timestamp: now,
    });

    const io = req.app?.get("io");
    const ticketNum = updated.TicketNumber || String(updated._id).slice(-6);

    await createNotification({
      recipientId: targetAgent._id,
      recipientRole: "supportAgent",
      type: isAdmin ? "TICKET_ADMIN_REASSIGNED" : "TICKET_RECEIVED",
      title: `Ticket ${ticketNum} Assigned to You`,
      message: `${req.user.Name || "Team"} transferred ticket ${ticketNum} to you. Reason: ${cleanReason}`,
      actorId: req.user._id,
      actorName: req.user.Name || req.user.Email,
      metadata: {
        ticketId: String(updated._id),
        ticketNumber: ticketNum,
        reason: cleanReason,
      },
    });

    await notifyAdminsOfTicketEvent({
      type: "TICKET_TRANSFERRED",
      title: `Ticket ${ticketNum} Transferred`,
      message: `${req.user.Name || req.user.Role} transferred ${ticketNum} to ${targetAgent.Name || targetAgent.Email}. Reason: ${cleanReason}`,
      actor: req.user,
      metadata: { ticketId: String(updated._id), ticketNumber: ticketNum },
      io,
    });

    emitTicketSocketUpdate(io, {
      event: "ticket:transferred",
      userIds: [previousOwnerId, targetAgent._id, req.user._id],
      payload: {
        ticketId: String(updated._id),
        ticketNumber: ticketNum,
        actionType: isAdmin ? "ADMIN_REASSIGNED" : "AGENT_TRANSFERRED",
        fromAgentId: previousOwnerId ? String(previousOwnerId) : null,
        toAgentId: String(targetAgent._id),
        reason: cleanReason,
      },
    });

    emitTicketSocketUpdate(io, {
      event: "ticket:ownership-changed",
      broadcastToAll: true,
      payload: {
        ticketId: String(updated._id),
        newOwnerId: String(targetAgent._id),
        previousOwnerId: previousOwnerId ? String(previousOwnerId) : null,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Ticket transferred to ${targetAgent.Name || targetAgent.Email} successfully.`,
      ticket: updated,
      historyEvent: historyRecord,
    });
  } catch (err) {
    return next(err);
  }
};

// 4. Agent Escalate Ticket directly to Admin
exports.escalateTicketToAdmin = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { reason, description, priorityLevel, internalNote = "" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const cleanReason = sanitizeText(reason, 500);
    const cleanDescription = sanitizeText(description, 1500);
    const cleanNote = sanitizeText(internalNote, 1500);
    const cleanPriority = String(priorityLevel || "").toLowerCase().trim();

    if (!cleanReason) {
      return next(new AppError("Escalation reason is required.", 400));
    }
    if (!cleanDescription) {
      return next(new AppError("Escalation issue description is required.", 400));
    }
    if (!ALLOWED_PRIORITIES.has(cleanPriority)) {
      return next(new AppError("Valid priority level (low, medium, high, urgent) is required.", 400));
    }

    if (req.user.Role !== "supportAgent") {
      return next(new AppError("Only support agents can escalate tickets to Admin.", 403));
    }

    const ticket = await TICKET.findById(ticketId);
    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const currentStatus = String(ticket.Status || "open").toLowerCase();
    if (["resolved", "closed"].includes(currentStatus)) {
      return next(new AppError("Cannot escalate a resolved or closed ticket.", 400));
    }
    if (ticket.EscalationStatus === "ESCALATED_TO_ADMIN") {
      return next(new AppError("Ticket is already escalated to Admin.", 409));
    }
    if (String(ticket.AssignedTo || "") !== String(req.user._id)) {
      return next(new AppError("Only the currently assigned agent can escalate this ticket.", 403));
    }

    const now = new Date();
    const originalOwnerToSet = ticket.OriginalAssignedTo || req.user._id;

    // Preserve customer comments, status (never auto-resolve/close!), and clear active agent assignment for Admin queue
    const updated = await TICKET.findOneAndUpdate(
      {
        _id: ticket._id,
        AssignedTo: req.user._id,
        Status: { $nin: ["resolved", "closed"] },
        EscalationStatus: { $ne: "ESCALATED_TO_ADMIN" },
      },
      {
        $set: {
          EscalationStatus: "ESCALATED_TO_ADMIN",
          EscalatedBy: req.user._id,
          EscalatedAt: now,
          EscalationReason: cleanReason,
          EscalationDescription: cleanDescription,
          Priority: cleanPriority,
          OriginalAssignedTo: originalOwnerToSet,
          AssignedTo: null,
          Assigned: false,
        },
      },
      { new: true }
    ).populate("OriginalAssignedTo EscalatedBy", "Name Email Role");

    if (!updated) {
      return next(
        new AppError("Ticket could not be escalated due to a concurrent state change.", 409)
      );
    }

    const historyRecord = await recordTicketHistoryEvent({
      ticketId: updated._id,
      actionType: "ESCALATED_TO_ADMIN",
      fromAgentId: req.user._id,
      toAgentId: null,
      fromRole: "supportAgent",
      toRole: "admin",
      performedBy: req.user._id,
      reason: cleanReason,
      description: cleanDescription,
      internalNote: cleanNote,
      priorityLevel: cleanPriority,
      previousStatus: ticket.Status,
      newStatus: updated.Status,
      timestamp: now,
    });

    const io = req.app?.get("io");
    const ticketNum = updated.TicketNumber || String(updated._id).slice(-6);

    await notifyAdminsOfTicketEvent({
      type: "TICKET_ESCALATED_TO_ADMIN",
      title: `Escalation: ${ticketNum}`,
      message: `${req.user.Name || req.user.Email} escalated ${ticketNum} (${cleanPriority.toUpperCase()}): ${cleanReason}`,
      actor: req.user,
      metadata: {
        ticketId: String(updated._id),
        ticketNumber: ticketNum,
        priorityLevel: cleanPriority,
        reason: cleanReason,
      },
      io,
    });

    emitTicketSocketUpdate(io, {
      event: "ticket:escalated",
      userIds: [req.user._id],
      broadcastToAll: true,
      payload: {
        ticketId: String(updated._id),
        ticketNumber: ticketNum,
        escalatedBy: String(req.user._id),
        priorityLevel: cleanPriority,
        reason: cleanReason,
      },
    });

    return res.status(200).json({
      success: true,
      message: "Ticket escalated to Admin successfully.",
      ticket: updated,
      historyEvent: historyRecord,
    });
  } catch (err) {
    return next(err);
  }
};

// 5. Agent Dashboard 5 Buckets (Assigned, Received, Transferred, Escalated, Returned)
exports.getAgentTicketBuckets = async (req, res, next) => {
  try {
    const agentId = req.user._id;
    const historyEvents = await TICKET_TRANSFER_HISTORY.find({
      $or: [{ fromAgentId: agentId }, { toAgentId: agentId }],
    })
      .populate("fromAgentId toAgentId performedBy", "Name Email Role")
      .sort({ timestamp: -1 })
      .lean();

    const receivedIds = new Set();
    const transferredIds = new Set();
    const escalatedIds = new Set();
    const returnedIds = new Set();

    for (const ev of historyEvents) {
      const tid = String(ev.ticketId);
      const fromStr = String(ev.fromAgentId?._id || ev.fromAgentId || "");
      const toStr = String(ev.toAgentId?._id || ev.toAgentId || "");
      const me = String(agentId);

      if (ev.actionType === "AGENT_TRANSFERRED" && toStr === me) receivedIds.add(tid);
      if (ev.actionType === "AGENT_TRANSFERRED" && fromStr === me) transferredIds.add(tid);
      if (ev.actionType === "ESCALATED_TO_ADMIN" && fromStr === me) escalatedIds.add(tid);
      if (
        (ev.actionType === "RETURNED_TO_AGENT" || ev.actionType === "ADMIN_REASSIGNED") &&
        toStr === me
      ) {
        returnedIds.add(tid);
      }
    }

    const allRelatedIds = Array.from(
      new Set([...receivedIds, ...transferredIds, ...escalatedIds, ...returnedIds])
    );

    const [assignedTickets, relatedTickets] = await Promise.all([
      TICKET.find({ AssignedTo: agentId })
        .populate("RequesterId AssignedTo OriginalAssignedTo EscalatedBy", "Name Email Role")
        .sort({ updatedAt: -1 })
        .lean(),
      allRelatedIds.length
        ? TICKET.find({ _id: { $in: allRelatedIds } })
            .populate("RequesterId AssignedTo OriginalAssignedTo EscalatedBy", "Name Email Role")
            .sort({ updatedAt: -1 })
            .lean()
        : Promise.resolve([]),
    ]);

    const allMap = new Map();
    for (const t of [...assignedTickets, ...relatedTickets]) {
      allMap.set(String(t._id), t);
    }

    const allTicketIds = Array.from(allMap.keys());
    const ticketHistories = allTicketIds.length
      ? await TICKET_TRANSFER_HISTORY.find({ ticketId: { $in: allTicketIds } })
          .populate("fromAgentId toAgentId performedBy", "Name Email Role")
          .sort({ timestamp: 1 })
          .lean()
      : [];

    const historyByTicket = new Map();
    for (const h of ticketHistories) {
      const k = String(h.ticketId);
      if (!historyByTicket.has(k)) historyByTicket.set(k, []);
      historyByTicket.get(k).push(h);
    }

    const enrichTicket = (t) => {
      const hist = historyByTicket.get(String(t._id)) || [];
      return {
        ...t,
        historyCount: hist.length,
        latestEvent: hist[hist.length - 1] || null,
        timelinePreview: hist.slice(-4),
      };
    };

    const pickBucket = (idSet) =>
      Array.from(idSet)
        .map((id) => allMap.get(id))
        .filter(Boolean)
        .map(enrichTicket);

    return res.status(200).json({
      success: true,
      buckets: {
        assigned: assignedTickets.map(enrichTicket),
        receivedFromAgents: pickBucket(receivedIds),
        transferredByMe: pickBucket(transferredIds),
        escalatedByMe: pickBucket(escalatedIds),
        returnedToMe: pickBucket(returnedIds),
      },
    });
  } catch (err) {
    return next(err);
  }
};

// 6. Admin Escalation & Transfer Management Overview
exports.getAdminEscalationOverview = async (req, res, next) => {
  try {
    const [escalatedTickets, transferEvents] = await Promise.all([
      TICKET.find({
        $or: [
          { EscalationStatus: { $in: ["ESCALATED_TO_ADMIN", "UNDER_ADMIN_REVIEW", "RETURNED_TO_AGENT", "RESOLVED"] } },
          { EscalatedBy: { $ne: null } },
          { TransferCount: { $gt: 0 } },
        ],
      })
        .populate("RequesterId AssignedTo OriginalAssignedTo EscalatedBy", "Name Email Role")
        .sort({ EscalatedAt: -1, updatedAt: -1 })
        .lean(),
      TICKET_TRANSFER_HISTORY.find({ actionType: "AGENT_TRANSFERRED" }).lean(),
    ]);

    const ids = escalatedTickets.map((t) => t._id);
    const allHistory = ids.length
      ? await TICKET_TRANSFER_HISTORY.find({ ticketId: { $in: ids } })
          .populate("fromAgentId toAgentId performedBy", "Name Email Role")
          .sort({ timestamp: 1 })
          .lean()
      : [];

    const historyByTicket = new Map();
    for (const h of allHistory) {
      const k = String(h.ticketId);
      if (!historyByTicket.has(k)) historyByTicket.set(k, []);
      historyByTicket.get(k).push(h);
    }

    const enriched = escalatedTickets.map((t) => {
      const hist = historyByTicket.get(String(t._id)) || [];
      return {
        ...t,
        historyCount: hist.length,
        timeline: hist,
      };
    });

    const isTicketEscalated = (t) =>
      Boolean(t.EscalatedBy) ||
      ["ESCALATED_TO_ADMIN", "UNDER_ADMIN_REVIEW", "RETURNED_TO_AGENT"].includes(
        t.EscalationStatus
      ) ||
      t.EscalationStatus === "RESOLVED";

    const onlyEscalations = enriched.filter(isTicketEscalated);
    const awaitingAdminReview = onlyEscalations.filter(
      (t) =>
        ["ESCALATED_TO_ADMIN", "UNDER_ADMIN_REVIEW"].includes(t.EscalationStatus) &&
        !["resolved", "closed"].includes(String(t.Status || "").toLowerCase())
    );
    const pendingEscalations = onlyEscalations.filter(
      (t) =>
        !["resolved", "closed"].includes(String(t.Status || "").toLowerCase()) &&
        t.EscalationStatus !== "RESOLVED"
    );
    const resolvedEscalations = onlyEscalations.filter(
      (t) =>
        ["resolved", "closed"].includes(String(t.Status || "").toLowerCase()) ||
        t.EscalationStatus === "RESOLVED"
    );

    return res.status(200).json({
      success: true,
      stats: {
        totalEscalated: onlyEscalations.length,
        pendingEscalations: pendingEscalations.length,
        resolvedEscalations: resolvedEscalations.length,
        agentTransfersCount: transferEvents.length,
        awaitingAdminReview: awaitingAdminReview.length,
      },
      tickets: enriched,
    });
  } catch (err) {
    return next(err);
  }
};

// 7. Admin: Return Ticket to Escalating Agent (or specified available Agent)
exports.returnTicketToAgent = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { agentId, reason, internalNote = "" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }

    const ticket = await TICKET.findById(ticketId);
    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }
    if (["resolved", "closed"].includes(String(ticket.Status || "").toLowerCase())) {
      return next(new AppError("Cannot return a resolved or closed ticket.", 400));
    }

    const targetAgentId = agentId || ticket.EscalatedBy || ticket.OriginalAssignedTo;
    if (!targetAgentId || !mongoose.Types.ObjectId.isValid(targetAgentId)) {
      return next(new AppError("Target agent is required to return ticket.", 400));
    }

    const cleanReason = sanitizeText(reason || "Returned to agent after Admin review", 500);
    const cleanNote = sanitizeText(internalNote, 1500);

    const availability = await computeAgentAvailability(targetAgentId);
    const agent = availability.user || (await USER.findById(targetAgentId));
    if (!agent || agent.Role !== "supportAgent" || agent.Status === false) {
      return next(new AppError("Target support agent not found or inactive.", 404));
    }
    if (!availability.eligibleForTickets) {
      return next(
        new AppError(
          availability.reason || `Target agent is unavailable (${availability.state}).`,
          409
        )
      );
    }

    const prevOwner = ticket.AssignedTo || null;
    const now = new Date();
    const updated = await TICKET.findOneAndUpdate(
      { _id: ticket._id, Status: { $nin: ["resolved", "closed"] } },
      {
        $set: {
          AssignedTo: agent._id,
          Assigned: true,
          Status: "in_progress",
          EscalationStatus: "RETURNED_TO_AGENT",
          LastTransferredAt: now,
        },
      },
      { new: true }
    ).populate("AssignedTo OriginalAssignedTo EscalatedBy", "Name Email Role");

    if (!updated) {
      return next(new AppError("Could not return ticket.", 409));
    }

    const historyRecord = await recordTicketHistoryEvent({
      ticketId: updated._id,
      actionType: "RETURNED_TO_AGENT",
      fromAgentId: req.user._id,
      toAgentId: agent._id,
      fromRole: "admin",
      toRole: "supportAgent",
      performedBy: req.user._id,
      reason: cleanReason,
      internalNote: cleanNote,
      priorityLevel: updated.Priority,
      previousStatus: ticket.Status,
      newStatus: updated.Status,
      timestamp: now,
    });

    const io = req.app?.get("io");
    const ticketNum = updated.TicketNumber || String(updated._id).slice(-6);

    await createNotification({
      recipientId: agent._id,
      recipientRole: "supportAgent",
      type: "TICKET_RETURNED_TO_AGENT",
      title: `Ticket ${ticketNum} Returned by Admin`,
      message: `${req.user.Name || "Admin"} returned ticket ${ticketNum} to you. Note: ${cleanReason}`,
      actorId: req.user._id,
      actorName: req.user.Name || req.user.Email,
      metadata: { ticketId: String(updated._id), ticketNumber: ticketNum, reason: cleanReason },
    });

    emitTicketSocketUpdate(io, {
      event: "ticket:ownership-changed",
      userIds: [prevOwner, agent._id],
      broadcastToAll: true,
      payload: {
        ticketId: String(updated._id),
        ticketNumber: ticketNum,
        actionType: "RETURNED_TO_AGENT",
        newOwnerId: String(agent._id),
      },
    });

    return res.status(200).json({
      success: true,
      message: `Ticket returned to ${agent.Name || agent.Email}.`,
      ticket: updated,
      historyEvent: historyRecord,
    });
  } catch (err) {
    return next(err);
  }
};

// 8. Admin: Resolve or Close an Escalated Ticket directly
exports.adminResolveEscalation = async (req, res, next) => {
  try {
    const { ticketId } = req.params;
    const { status = "resolved", reason = "Resolved by Admin", internalNote = "" } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(ticketId)) {
      return next(new AppError("Invalid ticket ID.", 400));
    }
    const targetStatus = String(status).toLowerCase().trim();
    if (!["resolved", "closed"].includes(targetStatus)) {
      return next(new AppError("Status must be resolved or closed.", 400));
    }

    const ticket = await TICKET.findById(ticketId);
    if (!ticket) {
      return next(new AppError("Ticket not found.", 404));
    }

    const now = new Date();
    const prevStatus = ticket.Status;
    const updated = await TICKET.findByIdAndUpdate(
      ticket._id,
      {
        $set: {
          Status: targetStatus,
          EscalationStatus: "RESOLVED",
          ResolvedAt: targetStatus === "resolved" ? ticket.ResolvedAt || now : ticket.ResolvedAt,
          ClosedAt: targetStatus === "closed" ? now : null,
        },
      },
      { new: true }
    ).populate("AssignedTo OriginalAssignedTo EscalatedBy", "Name Email Role");

    const historyRecord = await recordTicketHistoryEvent({
      ticketId: updated._id,
      actionType: targetStatus === "closed" ? "TICKET_CLOSED" : "TICKET_RESOLVED",
      fromAgentId: ticket.AssignedTo || ticket.EscalatedBy || null,
      toAgentId: null,
      fromRole: "admin",
      toRole: "customer",
      performedBy: req.user._id,
      reason: sanitizeText(reason, 500),
      internalNote: sanitizeText(internalNote, 1500),
      priorityLevel: updated.Priority,
      previousStatus: prevStatus,
      newStatus: targetStatus,
      timestamp: now,
    });

    const io = req.app?.get("io");
    emitTicketSocketUpdate(io, {
      event: "ticket:ownership-changed",
      userIds: [ticket.EscalatedBy, ticket.AssignedTo],
      broadcastToAll: true,
      payload: {
        ticketId: String(updated._id),
        status: targetStatus,
        escalationStatus: "RESOLVED",
      },
    });

    return res.status(200).json({
      success: true,
      message: `Ticket marked as ${targetStatus}.`,
      ticket: updated,
      historyEvent: historyRecord,
    });
  } catch (err) {
    return next(err);
  }
};
