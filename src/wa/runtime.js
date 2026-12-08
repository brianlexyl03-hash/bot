let activeSocket;

export function setWhatsAppSocket(sock) {
  activeSocket = sock || undefined;
}

export function getActiveWhatsAppSocket() {
  return activeSocket;
}
