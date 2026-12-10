const clients = new Set();
// Add a new client and make sure it disconnects properly
function addClient(socket) {
  clients.add(socket);
  socket.on('close', () => {
    clients.delete(socket);
  });
}

// Sends a message to every connected client unless the socket isn't open
function broadcast(message) {
  const payload = JSON.stringify(message);
  clients.forEach((socket) => {
    if (socket.readyState === socket.OPEN) {
      socket.send(payload);
    }
  });
}

module.exports = { addClient, broadcast };
