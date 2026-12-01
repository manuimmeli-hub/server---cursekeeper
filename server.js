const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const lobbies = new Map();

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json"
  });
  res.end(JSON.stringify({
    game: "Cursekeeper",
    status: "online",
    lobbies: lobbies.size
  }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: 8192
});

function send(socket, data) {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(data));
  }
}

function broadcast(lobby, data) {
  for (const player of lobby.players) {
    send(player.socket, data);
  }
}

function updateLobby(lobby) {
  broadcast(lobby, {
    type: "lobby_update",
    code: lobby.code,
    mode: lobby.mode,
    maxPlayers: lobby.maxPlayers,
    host: lobby.players[0]?.id,
    players: lobby.players.map(p => ({
      id: p.id,
      name: p.name,
      team: p.team
    }))
  });
}

function leave(socket) {
  const lobby = lobbies.get(socket.lobby);
  socket.lobby = null;
  if (!lobby) return;

  lobby.players = lobby.players.filter(
    p => p.socket !== socket
  );

  if (!lobby.players.length) {
    lobbies.delete(lobby.code);
  } else {
    updateLobby(lobby);
  }
}

function addPlayer(socket, lobby, name) {
  const blue = lobby.players.filter(
    p => p.team === 0
  ).length;
  const red = lobby.players.length - blue;

  lobby.players.push({
    socket,
    id: socket.id,
    name: String(name || "Player").slice(0, 20),
    team: lobby.mode === "teams"
      ? (blue <= red ? 0 : 1)
      : -1
  });

  socket.lobby = lobby.code;
  updateLobby(lobby);
}

wss.on("connection", socket => {
  socket.id = crypto.randomUUID();
  socket.lobby = null;

  send(socket, {
    type: "connected",
    id: socket.id
  });

  socket.on("message", raw => {
    try {
      const data = JSON.parse(raw.toString());

      if (data.type === "ping") {
        return send(socket, { type: "pong" });
      }

      if (data.type === "create_lobby") {
        const mode = data.mode === "teams"
          ? "teams" : "ffa";

        const maxPlayers = Number(data.maxPlayers);

        if (
          !Number.isInteger(maxPlayers) ||
          maxPlayers < 2 ||
          maxPlayers > 8 ||
          (mode === "teams" && maxPlayers % 2)
        ) {
          return send(socket, {
            type: "error",
            message: "Invalid player count"
          });
        }

        leave(socket);

        let code;
        do {
          code = crypto.randomBytes(3)
            .toString("hex").toUpperCase();
        } while (lobbies.has(code));

        const lobby = {
          code,
          mode,
          maxPlayers,
          players: []
        };

        lobbies.set(code, lobby);
        addPlayer(socket, lobby, data.name);
      }

      if (data.type === "join_lobby") {
        const code = String(data.code || "")
          .trim().toUpperCase();

        const lobby = lobbies.get(code);

        if (!lobby) {
          return send(socket, {
            type: "error",
            message: "Lobby not found"
          });
        }

        if (socket.lobby === code) return;

        if (lobby.players.length >= lobby.maxPlayers) {
          return send(socket, {
            type: "error",
            message: "Lobby is full"
          });
        }

        leave(socket);
        addPlayer(socket, lobby, data.name);
      }

      if (data.type === "leave_lobby") {
        leave(socket);
        send(socket, { type: "left_lobby" });
      }

    } catch {
      send(socket, {
        type: "error",
        message: "Invalid request"
      });
    }
  });

  socket.on("close", () => leave(socket));
  socket.on("error", console.error);
});

server.listen(
  process.env.PORT || 3000,
  "0.0.0.0",
  () => console.log("Cursekeeper multiplayer online")
);

