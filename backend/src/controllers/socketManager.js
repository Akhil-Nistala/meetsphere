import { Server } from "socket.io";
import jwt from "jsonwebtoken";

import { Meeting } from "../models/meeting.model.js";
import { Participant } from "../models/participant.model.js";
import { Message } from "../models/message.model.js";
import { chatMessageSchema, mediaStateSchema } from "../validators/meeting.validator.js";

// meetingCode -> array of socket ids (used for the WebRTC signaling mesh)
const connections = {};

// meetingCode -> Map<socketId, { userId, name, micOn, cameraOn }> (used for the participant panel)
const roomParticipants = {};

// socketId -> { meetingCode, meetingId, userId, name } — lets disconnect/chat handlers
// find "which room was this socket in" without scanning every room.
const socketSessions = {};

const authenticateSocket = (socket, next) => {
    const token = socket.handshake.auth?.token;

    if (!token) {
        return next(new Error("Authentication required"));
    }

    try {
        // Only the short-lived token from GET /auth/socket-token is accepted here.
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        if (payload.purpose !== "socket") throw new Error("Wrong token type");
        socket.data.user = payload;
        next();
    } catch {
        next(new Error("Invalid or expired token"));
    }
};

const removeFromRoom = async (io, socket) => {
    const session = socketSessions[socket.id];
    if (!session) return;

    const { meetingCode, meetingId, userId } = session;

    // Clear the session first so a concurrent handler can't treat this
    // socket as still being in the room while the DB write below is pending.
    delete socketSessions[socket.id];
    socket.leave(meetingCode);

    if (connections[meetingCode]) {
        connections[meetingCode] = connections[meetingCode].filter((id) => id !== socket.id);
        if (connections[meetingCode].length === 0) delete connections[meetingCode];
    }

    roomParticipants[meetingCode]?.delete(socket.id);
    if (roomParticipants[meetingCode]?.size === 0) delete roomParticipants[meetingCode];

    io.to(meetingCode).emit("user-left", socket.id);
    io.to(meetingCode).emit("participant-left", { socketId: socket.id });

    // Best-effort: mark this participant's session as ended even if they
    // never explicitly clicked "Leave" (e.g. closed the tab, lost network).
    try {
        await Participant.findOneAndUpdate(
            { meeting: meetingId, user: userId, leftAt: null },
            { leftAt: new Date() },
            { sort: { joinedAt: -1 } }
        );
    } catch (err) {
        console.error("Failed to record participant leave on disconnect:", err.message);
    }
};

// Wraps a socket event handler so a thrown error or rejected promise is
// logged (and optionally reported to the client) instead of becoming an
// unhandled rejection.
const safeHandler =
    (eventName, handler, onError) =>
    async (...args) => {
        try {
            await handler(...args);
        } catch (err) {
            console.error(`Socket handler "${eventName}" failed:`, err.message);
            onError?.(err);
        }
    };

export const connectToSocket = (server) => {
    const io = new Server(server, {
        cors: {
            origin: process.env.CLIENT_ORIGIN || "*",
            methods: ["GET", "POST"]
        }
    });

    io.use(authenticateSocket);

    io.on("connection", (socket) => {
        const { id: userId, name } = socket.data.user;

        const on = (eventName, handler, onError) =>
            socket.on(eventName, safeHandler(eventName, handler, onError));

        on(
            "join-room",
            async (payload) => {
                const meetingCode = payload?.meetingCode;
                if (typeof meetingCode !== "string" || !meetingCode) return;

                // Already in this room — ignore the duplicate join.
                if (socketSessions[socket.id]?.meetingCode === meetingCode) return;

                const meeting = await Meeting.findOne({ meetingCode, status: "active" });
                if (!meeting) {
                    socket.emit("room-error", { message: "Meeting not found or already ended" });
                    return;
                }

                // Re-check after the await: a concurrent join for the same room may
                // have completed while the lookup was in flight.
                if (socketSessions[socket.id]?.meetingCode === meetingCode) return;

                // Switching rooms: leave the previous one first. Not awaited on purpose —
                // removeFromRoom clears all in-memory state synchronously before its
                // (best-effort) DB write, so the rest of this join runs without
                // yielding and can't interleave with another join.
                if (socketSessions[socket.id]) {
                    removeFromRoom(io, socket);
                }

                socket.join(meetingCode);

                connections[meetingCode] = connections[meetingCode] || [];
                connections[meetingCode].push(socket.id);

                roomParticipants[meetingCode] = roomParticipants[meetingCode] || new Map();
                roomParticipants[meetingCode].set(socket.id, {
                    userId,
                    name,
                    micOn: true,
                    cameraOn: true
                });

                socketSessions[socket.id] = {
                    meetingCode,
                    meetingId: meeting._id.toString(),
                    userId,
                    name
                };

                // Send the joining client the full current roster (for the participant panel)
                // and the list of socket ids already in the room (for the WebRTC mesh setup).
                socket.emit(
                    "participant-list",
                    Array.from(roomParticipants[meetingCode].entries()).map(([socketId, p]) => ({
                        socketId,
                        ...p
                    }))
                );

                for (const socketId of connections[meetingCode]) {
                    io.to(socketId).emit("user-joined", socket.id, connections[meetingCode]);
                }

                socket.to(meetingCode).emit("participant-joined", {
                    socketId: socket.id,
                    userId,
                    name,
                    micOn: true,
                    cameraOn: true
                });
            },
            () => socket.emit("room-error", { message: "Could not join meeting, please try again" })
        );

        // Only relay signaling between sockets in the same meeting — otherwise
        // any authenticated user could push SDP/ICE at arbitrary socket ids.
        on("signal", (toId, message) => {
            const session = socketSessions[socket.id];
            if (!session || toId === socket.id) return;
            if (!connections[session.meetingCode]?.includes(toId)) return;

            io.to(toId).emit("signal", socket.id, message);
        });

        on("chat-message", async (payload) => {
            const session = socketSessions[socket.id];
            if (!session) return;

            const result = chatMessageSchema.safeParse(payload);
            if (!result.success) return;

            const { text } = result.data;
            const { meetingCode, meetingId, userId: senderId, name: senderName } = session;

            io.to(meetingCode).emit("chat-message", {
                text,
                senderName,
                senderSocketId: socket.id,
                createdAt: new Date().toISOString()
            });

            try {
                await Message.create({ meeting: meetingId, sender: senderId, senderName, text });
            } catch (err) {
                console.error("Failed to persist chat message:", err.message);
            }
        });

        on("media-state", (payload) => {
            const session = socketSessions[socket.id];
            if (!session) return;

            const result = mediaStateSchema.safeParse(payload);
            if (!result.success) return;

            const { micOn, cameraOn } = result.data;
            const { meetingCode, meetingId, userId } = session;

            const participant = roomParticipants[meetingCode]?.get(socket.id);
            if (participant) {
                participant.micOn = micOn;
                participant.cameraOn = cameraOn;
            }

            socket
                .to(meetingCode)
                .emit("participant-state", { socketId: socket.id, micOn, cameraOn });

            Participant.findOneAndUpdate(
                { meeting: meetingId, user: userId, leftAt: null },
                { micOn, cameraOn },
                { sort: { joinedAt: -1 } }
            ).catch((err) => console.error("Failed to persist media state:", err.message));
        });

        on("leave-room", () => removeFromRoom(io, socket));

        // The REST /meetings/:code/end call is what actually persists "ended"
        // state; this just lets the host notify everyone still connected so
        // their clients can hang up instead of talking to a dead room.
        on("end-meeting", async () => {
            const session = socketSessions[socket.id];
            if (!session) return;

            const { meetingCode, meetingId, userId } = session;
            const meeting = await Meeting.findById(meetingId);
            if (!meeting || meeting.host.toString() !== userId) return;

            // The room may have been torn down (or this socket moved) while
            // findById was in flight.
            if (socketSessions[socket.id]?.meetingCode !== meetingCode) return;

            io.to(meetingCode).emit("meeting-ended");

            for (const socketId of connections[meetingCode] || []) {
                io.sockets.sockets.get(socketId)?.leave(meetingCode);
                // Drop the session too, otherwise chat/media-state from these
                // sockets would still pass the "in a room" check and be
                // persisted against the ended meeting.
                if (socketSessions[socketId]?.meetingCode === meetingCode) {
                    delete socketSessions[socketId];
                }
            }
            delete connections[meetingCode];
            delete roomParticipants[meetingCode];
        });

        on("disconnect", () => removeFromRoom(io, socket));
    });

    return io;
};
