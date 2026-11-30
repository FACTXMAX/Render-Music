// Server-Sent Events hub: tells connected devices "something changed, sync now".
// The payload carries only the new head cursor; clients still pull through POST /v1/sync.
export class EventHub {
  constructor() {
    this.clients = new Map(); // deviceId -> Set<ServerResponse>
    this.timer = setInterval(() => this._ping(), 25_000);
    this.timer.unref();
  }

  add(deviceId, res) {
    if (!this.clients.has(deviceId)) this.clients.set(deviceId, new Set());
    this.clients.get(deviceId).add(res);
    res.on('close', () => this.remove(deviceId, res));
  }

  remove(deviceId, res) {
    const set = this.clients.get(deviceId);
    if (!set) return;
    set.delete(res);
    if (!set.size) this.clients.delete(deviceId);
  }

  broadcast(seq, exceptDeviceId = null) {
    const msg = `event: change\ndata: ${JSON.stringify({ seq })}\n\n`;
    for (const [deviceId, set] of this.clients) {
      if (deviceId === exceptDeviceId) continue;
      for (const res of set) this._write(res, msg);
    }
  }

  closeDevice(deviceId) {
    const set = this.clients.get(deviceId);
    if (!set) return;
    for (const res of set) res.end();
    this.clients.delete(deviceId);
  }

  closeAll() {
    clearInterval(this.timer);
    for (const set of this.clients.values()) for (const res of set) res.end();
    this.clients.clear();
  }

  _ping() {
    for (const set of this.clients.values()) for (const res of set) this._write(res, ': ping\n\n');
  }

  _write(res, msg) {
    try {
      res.write(msg);
    } catch {
      /* socket already gone; 'close' handler cleans up */
    }
  }
}
