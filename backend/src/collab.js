import { Server as SocketIOServer } from "socket.io";

// Real-time collaboration relay. Protocol-compatible port of
// excalidraw/excalidraw-room (MIT, Copyright (c) 2020 Excalidraw) as used by
// kitsteam/excalidraw-room. The relay only forwards encrypted payloads
// between sockets in the same room; it never stores or decrypts them.
//
// Room membership is held in process memory, so the app MUST run as a
// single replica (see infra: maxReplicas 1).

const ROOM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ROOMS_PER_SOCKET = 16; // a client normally joins 1 room (+ follow rooms)

export function attachCollab(httpServer, { maxMessageBytes, logger = console }) {
  const io = new SocketIOServer(httpServer, {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    allowEIO3: true,
    maxHttpBufferSize: maxMessageBytes,
    // Same-origin only (served behind the same host as the SPA), so no CORS.
  });

  const canJoin = (socket, roomID) =>
    socket.rooms.has(roomID) || socket.rooms.size <= MAX_ROOMS_PER_SOCKET;

  io.on("connection", (socket) => {
    io.to(socket.id).emit("init-room");

    socket.on("join-room", async (roomID) => {
      if (typeof roomID !== "string" || !ROOM_ID.test(roomID) || !canJoin(socket, roomID)) return;
      await socket.join(roomID);
      const sockets = await io.in(roomID).fetchSockets();
      if (sockets.length <= 1) {
        io.to(socket.id).emit("first-in-room");
      } else {
        socket.broadcast.to(roomID).emit("new-user", socket.id);
      }
      io.in(roomID).emit(
        "room-user-change",
        sockets.map((s) => s.id),
      );
    });

    socket.on("server-broadcast", (roomID, encryptedData, iv) => {
      if (!socket.rooms.has(roomID)) return;
      socket.broadcast.to(roomID).emit("client-broadcast", encryptedData, iv);
    });

    socket.on("server-volatile-broadcast", (roomID, encryptedData, iv) => {
      if (!socket.rooms.has(roomID)) return;
      socket.volatile.broadcast.to(roomID).emit("client-broadcast", encryptedData, iv);
    });

    socket.on("user-follow", async (payload) => {
      const targetId = payload?.userToFollow?.socketId;
      if (typeof targetId !== "string" || !ROOM_ID.test(targetId)) return;
      const roomID = `follow@${targetId}`;
      if (payload.action === "FOLLOW") {
        if (!canJoin(socket, roomID)) return;
        await socket.join(roomID);
      } else if (payload.action === "UNFOLLOW") {
        await socket.leave(roomID);
      } else {
        return;
      }
      const followedBy = (await io.in(roomID).fetchSockets()).map((s) => s.id);
      io.to(targetId).emit("user-follow-room-change", followedBy);
    });

    socket.on("disconnecting", async () => {
      for (const roomID of socket.rooms) {
        if (roomID === socket.id) continue;
        const otherClients = (await io.in(roomID).fetchSockets()).filter((s) => s.id !== socket.id);
        const isFollowRoom = roomID.startsWith("follow@");
        if (!isFollowRoom && otherClients.length > 0) {
          socket.broadcast.to(roomID).emit(
            "room-user-change",
            otherClients.map((s) => s.id),
          );
        }
        if (isFollowRoom && otherClients.length === 0) {
          io.to(roomID.replace("follow@", "")).emit("broadcast-unfollow");
        }
      }
    });

    socket.on("error", (err) => logger.warn(`[collab] socket error: ${err?.message ?? err}`));
  });

  return io;
}
