import { DurableObject } from "cloudflare:workers";
import DASHBOARD from "./dashboard.html";

const DEFAULT_TEAM = "T01";
const MAX_TEAM_LENGTH = 32;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(DASHBOARD, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'self'; connect-src 'self' ws: wss:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "robodash" });
    }

    if (url.pathname !== "/ws" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Not found", { status: 404 });
    }

    const role = url.searchParams.get("role");
    if (role !== "device" && role !== "dashboard") {
      return new Response("Invalid role", { status: 400 });
    }
    if (role === "device") {
      const token = url.searchParams.get("token") || "";
      if (!env.DEVICE_TOKEN || !constantTimeEqual(token, env.DEVICE_TOKEN)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const device = url.searchParams.get("device") || "";
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(device)) return new Response("Invalid device ID", { status: 400 });
    }

    const id = env.RACE_DO.idFromName("robodash-main");
    const stub = env.RACE_DO.get(id);
    const headers = new Headers(request.headers);
    headers.set("x-robodash-role", role);
    if (role === "device") headers.set("x-robodash-device", url.searchParams.get("device"));
    return stub.fetch(new Request(request, { headers }));
  },
};

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export class RaceDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team TEXT NOT NULL,
        target_laps INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        stopped_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS crossings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        boot TEXT NOT NULL,
        seq INTEGER NOT NULL,
        t INTEGER NOT NULL,
        gate INTEGER NOT NULL,
        team TEXT NOT NULL,
        run_id INTEGER,
        received_at INTEGER NOT NULL,
        simulated INTEGER NOT NULL DEFAULT 0,
        undone INTEGER NOT NULL DEFAULT 0,
        UNIQUE(device_id, boot, seq)
      );
      CREATE INDEX IF NOT EXISTS crossings_run_idx
        ON crossings(run_id, undone, received_at);
    `);
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('active_team', ?)", DEFAULT_TEAM);
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('target_laps', '5')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('active_run', '')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('sim_seq', '0')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('sim_clock', '0')");
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const role = request.headers.get("x-robodash-role");
    if (role !== "device" && role !== "dashboard") {
      return new Response("Invalid role", { status: 403 });
    }
    server.serializeAttachment({
      role,
      deviceId: request.headers.get("x-robodash-device") || "",
      admin: false,
    });
    this.ctx.acceptWebSocket(server);
    this.sendJson(server, { type: "welcome", role });
    if (role === "dashboard") this.sendSnapshot(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    const attachment = ws.deserializeAttachment() || {};
    let data;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      data = JSON.parse(text);
    } catch {
      this.sendJson(ws, { type: "error", message: "Invalid JSON" });
      return;
    }

    if (attachment.role === "device") {
      this.handleDeviceMessage(ws, attachment, data);
      return;
    }
    if (attachment.role !== "dashboard") return;

    if (data.type === "admin_auth") {
      if (!this.env.ADMIN_PASSWORD || !constantTimeEqual(String(data.password || ""), this.env.ADMIN_PASSWORD)) {
        this.sendJson(ws, { type: "admin_auth", ok: false, message: "Incorrect admin password" });
        return;
      }
      attachment.admin = true;
      ws.serializeAttachment(attachment);
      this.sendJson(ws, { type: "admin_auth", ok: true });
      this.sendSnapshot(ws);
      return;
    }
    if (data.type === "ping") {
      this.sendJson(ws, { type: "pong", at: Date.now() });
      return;
    }
    if (!attachment.admin) {
      this.sendJson(ws, { type: "error", message: "Admin sign-in required" });
      return;
    }
    this.handleAdminCommand(ws, data);
  }

  webSocketClose(ws) {
    try { ws.close(); } catch {}
  }

  webSocketError(ws) {
    try { ws.close(1011, "WebSocket error"); } catch {}
  }

  handleDeviceMessage(ws, attachment, data) {
    if (!Number.isInteger(data.gate) || data.gate !== 1 ||
        !Number.isInteger(data.seq) || data.seq < 1 ||
        !Number.isSafeInteger(data.t) || data.t < 0 ||
        typeof data.boot !== "string" || !/^[a-fA-F0-9-]{1,40}$/.test(data.boot) ||
        typeof data.team !== "string" || data.team.length > MAX_TEAM_LENGTH) {
      this.sendJson(ws, { type: "error", message: "Invalid crossing event" });
      return;
    }

    const duplicate = this.sql.exec(
      "SELECT seq FROM crossings WHERE device_id = ? AND boot = ? AND seq = ? LIMIT 1",
      attachment.deviceId, data.boot, data.seq,
    ).toArray()[0];
    if (duplicate) {
      this.sendJson(ws, { type: "ack", boot: data.boot, seq: data.seq, duplicate: true });
      return;
    }

    const runId = this.getSetting("active_run");
    const activeRun = runId ? this.sql.exec(
      "SELECT id, team, target_laps, status FROM runs WHERE id = ? LIMIT 1",
      Number(runId),
    ).toArray()[0] : null;
    const timestamp = Date.now();
    const team = activeRun?.team || this.getSetting("active_team") || DEFAULT_TEAM;

    this.sql.exec(
      `INSERT INTO crossings
        (device_id, boot, seq, t, gate, team, run_id, received_at, simulated, undone)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, 0, 0)`,
      attachment.deviceId, data.boot, data.seq, data.t, team,
      activeRun?.status === "running" ? activeRun.id : null, timestamp,
    );
    this.sendJson(ws, {
      type: "ack",
      boot: data.boot,
      seq: data.seq,
      accepted: activeRun?.status === "running",
    });
    if (activeRun?.status === "running") {
      this.finishIfComplete(activeRun.id);
      this.broadcastSnapshot();
    }
  }

  handleAdminCommand(ws, data) {
    switch (data.type) {
      case "setup": {
        const team = String(data.team || "");
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(team)) return this.commandError(ws, "Invalid team ID");
        if (this.getSetting("active_run")) return this.commandError(ws, "Stop or finish the run before changing teams");
        const target = Number(data.laps);
        if (!Number.isInteger(target) || target < 1 || target > 999) {
          return this.commandError(ws, "Laps required must be from 1 to 999");
        }
        this.setSetting("active_team", team);
        this.setSetting("target_laps", String(target));
        break;
      }
      case "start": {
        if (this.getSetting("active_run")) return this.commandError(ws, "A run is already active");
        const team = this.getSetting("active_team") || DEFAULT_TEAM;
        const target = Number(this.getSetting("target_laps") || "5");
        this.sql.exec(
          "INSERT INTO runs(team, target_laps, status, started_at) VALUES (?, ?, 'running', ?)",
          team, target, Date.now(),
        );
        const createdRun = this.sql.exec("SELECT id FROM runs ORDER BY id DESC LIMIT 1").toArray()[0];
        this.setSetting("active_run", String(createdRun.id));
        break;
      }
      case "stop": {
        const runId = this.getSetting("active_run");
        if (!runId) return this.commandError(ws, "There is no active run");
        this.sql.exec("UPDATE runs SET status = 'stopped', stopped_at = ? WHERE id = ? AND status = 'running'",
          Date.now(), Number(runId));
        this.setSetting("active_run", "");
        break;
      }
      case "reset": {
        let runId = this.getSetting("active_run");
        if (!runId) {
          runId = this.sql.exec(
            "SELECT id FROM runs WHERE team = ? AND status != 'reset' ORDER BY id DESC LIMIT 1",
            this.getSetting("active_team") || DEFAULT_TEAM,
          ).toArray()[0]?.id;
        }
        if (!runId) return this.commandError(ws, "There is no run to reset");
        this.sql.exec("UPDATE runs SET status = 'reset', stopped_at = ? WHERE id = ?",
          Date.now(), Number(runId));
        this.setSetting("active_run", "");
        break;
      }
      case "undo": {
        let runId = this.getSetting("active_run");
        if (!runId) {
          runId = this.sql.exec(
            "SELECT id FROM runs WHERE team = ? AND status != 'reset' ORDER BY id DESC LIMIT 1",
            this.getSetting("active_team") || DEFAULT_TEAM,
          ).toArray()[0]?.id;
        }
        if (!runId) return this.commandError(ws, "There is no lap to undo");
        const lastRows = this.sql.exec(
          "SELECT id, boot, t, received_at AS receivedAt FROM crossings WHERE run_id = ? AND undone = 0 ORDER BY received_at, id",
          Number(runId),
        ).toArray();
        const latestBoot = lastRows.reduce((latest, row) =>
          !latest || row.receivedAt > latest.receivedAt ? row : latest, null)?.boot;
        const last = lastRows
          .filter((row) => row.boot === latestBoot)
          .sort((a, b) => b.t - a.t || b.id - a.id)[0];
        if (!last) return this.commandError(ws, "There is no lap to undo");
        this.sql.exec("UPDATE crossings SET undone = 1 WHERE id = ?", last.id);
        const run = this.sql.exec(
          "SELECT team, target_laps AS targetLaps, status FROM runs WHERE id = ?",
          Number(runId),
        ).toArray()[0];
        if (run?.status === "completed") {
          const count = this.sql.exec(
            "SELECT COUNT(*) AS count FROM crossings WHERE run_id = ? AND undone = 0",
            Number(runId),
          ).toArray()[0].count;
          if (count < run.targetLaps && !this.getSetting("active_run")) {
            this.sql.exec("UPDATE runs SET status = 'running', stopped_at = NULL WHERE id = ?", Number(runId));
            this.setSetting("active_run", String(runId));
            this.setSetting("active_team", run.team);
          }
        }
        break;
      }
      case "simulate": {
        this.simulateCrossing(ws);
        return;
      }
      default:
        return this.commandError(ws, "Unknown admin command");
    }
    this.broadcastSnapshot();
  }

  simulateCrossing(ws) {
    const runId = this.getSetting("active_run");
    if (!runId) return this.commandError(ws, "Start a run before simulating a crossing");
    const run = this.sql.exec("SELECT id, team, target_laps, status FROM runs WHERE id = ?",
      Number(runId)).toArray()[0];
    if (!run || run.status !== "running") return this.commandError(ws, "No active run");

    const seq = Number(this.getSetting("sim_seq") || "0") + 1;
    const t = Number(this.getSetting("sim_clock") || "0") + 1200;
    this.setSetting("sim_seq", String(seq));
    this.setSetting("sim_clock", String(t));
    this.sql.exec(
      `INSERT INTO crossings
        (device_id, boot, seq, t, gate, team, run_id, received_at, simulated, undone)
       VALUES ('browser-test', 'synthetic', ?, ?, 1, ?, ?, ?, 1, 0)`,
      seq, t, run.team, run.id, Date.now(),
    );
    this.finishIfComplete(run.id);
    this.sendJson(ws, { type: "notice", message: "Simulated crossing recorded (not an ESP32 timing result)" });
    this.broadcastSnapshot();
  }

  finishIfComplete(runId) {
    const run = this.sql.exec("SELECT id, target_laps, status FROM runs WHERE id = ?", runId).toArray()[0];
    if (!run || run.status !== "running") return;
    const count = this.sql.exec(
      "SELECT COUNT(*) AS count FROM crossings WHERE run_id = ? AND undone = 0",
      runId,
    ).toArray()[0].count;
    if (count >= run.target_laps) {
      this.sql.exec("UPDATE runs SET status = 'completed', stopped_at = ? WHERE id = ?", Date.now(), runId);
      this.setSetting("active_run", "");
    }
  }

  sendSnapshot(ws) {
    this.sendJson(ws, { type: "snapshot", ...this.snapshot() });
  }

  broadcastSnapshot() {
    const message = JSON.stringify({ type: "snapshot", ...this.snapshot() });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        if (ws.deserializeAttachment()?.role === "dashboard") ws.send(message);
      } catch {
        try { ws.close(); } catch {}
      }
    }
  }

  snapshot() {
    const settings = {
      activeTeam: this.getSetting("active_team") || DEFAULT_TEAM,
      targetLaps: Number(this.getSetting("target_laps") || "5"),
      activeRunId: Number(this.getSetting("active_run") || 0) || null,
    };
    const runs = this.sql.exec(
      "SELECT id, team, target_laps AS targetLaps, status, started_at AS startedAt, stopped_at AS stoppedAt FROM runs ORDER BY id DESC",
    ).toArray().map((run) => {
      const rows = this.sql.exec(
        `SELECT id, boot, seq, t, received_at AS receivedAt, simulated
         FROM crossings WHERE run_id = ? AND undone = 0 ORDER BY received_at, id`,
        run.id,
      ).toArray();
      const bootOrder = new Map();
      for (const row of rows) {
        if (!bootOrder.has(row.boot)) bootOrder.set(row.boot, []);
        bootOrder.get(row.boot).push(row);
      }
      const laps = [];
      for (const [boot, bootRows] of bootOrder) {
        bootRows.sort((a, b) => a.t - b.t || a.receivedAt - b.receivedAt || a.id - b.id);
        let previous = null;
        for (const row of bootRows) {
          const lapMs = previous !== null && row.t >= previous ? row.t - previous : null;
          laps.push({
            id: row.id,
            seq: row.seq,
            t: row.t,
            boot,
            lapMs,
            simulated: Boolean(row.simulated),
          });
          previous = row.t;
        }
      }
      const measured = laps.filter((lap) => lap.lapMs !== null);
      return {
        ...run,
        lapCount: laps.length,
        simulated: laps.some((lap) => lap.simulated),
        bestLapMs: measured.length ? Math.min(...measured.map((lap) => lap.lapMs)) : null,
        totalTimeMs: measured.reduce((sum, lap) => sum + lap.lapMs, 0),
        laps,
      };
    });
    const activeRun = settings.activeRunId
      ? runs.find((run) => run.id === settings.activeRunId) || null
      : null;
    const teamMap = new Map();
    for (const run of runs) {
      if (run.status === "reset" || run.simulated) continue;
      if (!teamMap.has(run.team)) {
        teamMap.set(run.team, { team: run.team, lapCount: 0, bestLapMs: null, totalTimeMs: null, runs: 0 });
      }
      const team = teamMap.get(run.team);
      team.lapCount += run.lapCount;
      team.runs += 1;
      if (run.bestLapMs !== null) {
        team.bestLapMs = team.bestLapMs === null ? run.bestLapMs : Math.min(team.bestLapMs, run.bestLapMs);
      }
      if (run.status === "completed" &&
          (team.totalTimeMs === null || run.totalTimeMs < team.totalTimeMs)) {
        team.totalTimeMs = run.totalTimeMs;
      }
    }
    return {
      settings,
      activeRun,
      runs,
      leaderboard: [...teamMap.values()],
    };
  }

  getSetting(key) {
    return this.sql.exec("SELECT value FROM settings WHERE key = ?", key).toArray()[0]?.value || "";
  }

  setSetting(key, value) {
    this.sql.exec(
      "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key, value,
    );
  }

  commandError(ws, message) {
    this.sendJson(ws, { type: "error", message });
  }

  sendJson(ws, data) {
    try { ws.send(JSON.stringify(data)); } catch {}
  }
}
