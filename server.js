const http = require("http");
const { WebSocketServer } = require("ws");

const server = http.createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "application/json"
  });
  res.end(JSON.stringify({
    game: "Cursekeeper",
    status: "online"
  }));
});

const wss = new WebSocketServer({
  server,
  maxPayload: 16384
});

wss.on("connection", (socket) => {
  socket.send(JSON.stringify({
    type: "connected",
    message: "Welcome to Cursekeeper!"
  }));

  socket.on("message", (raw) => {
    try {
      const data = JSON.parse(raw.toString());

      if (data.type === "ping") {
        socket.send(JSON.stringify({
          type: "pong"
        }));
      }
    } catch {
      socket.send(JSON.stringify({
        type: "error",
        message: "Invalid message"
      }));
    }
  });

  socket.on("error", console.error);
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Cursekeeper server online: ${PORT}`);
});
