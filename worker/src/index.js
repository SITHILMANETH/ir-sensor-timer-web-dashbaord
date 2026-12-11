import { DurableObject } from "cloudflare:workers";
import DASHBOARD from "./dashboard.html";

const ARENA_LANES = {
  A: ["A1", "A2"],
  B: ["B1"],
  C: ["C1"],
};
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
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(device)) {
        return new Response("Invalid device ID", { status: 400 });
      }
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

function validArena(arena) {
  return Object.prototype.hasOwnProperty.call(ARENA_LANES, arena);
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
        target_laps INTEGER NOT NULL DEFAULT 1,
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
    `);

    this.addColumnIfMissing("runs", "arena", "TEXT NOT NULL DEFAULT 'A'");
    this.addColumnIfMissing("runs", "lane", "TEXT NOT NULL DEFAULT 'A1'");
    this.addColumnIfMissing("runs", "start_t", "INTEGER");
    this.addColumnIfMissing("runs", "start_boot", "TEXT");
    this.addColumnIfMissing("runs", "result_ms", "INTEGER");
    this.addColumnIfMissing("crossings", "sensor", "TEXT NOT NULL DEFAULT 'start'");
    this.addColumnIfMissing("crossings", "lane", "TEXT NOT NULL DEFAULT 'A1'");

    this.sql.exec("CREATE INDEX IF NOT EXISTS crossings_run_idx ON crossings(run_id, undone, received_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS runs_arena_status_idx ON runs(arena, status, id)");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('queue_A', '[]')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('queue_B', '[]')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('queue_C', '[]')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('sim_seq', '0')");
    this.sql.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('sim_clock', '0')");
  }

  addColumnIfMissing(table, column, definition) {
    const columns = this.sql.exec(`PRAGMA table_info(${table})`).toArray();
    if (!columns.some((item) => item.name === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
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
    if (!Number.isInteger(data.gate) || data.gate < 1 || data.gate > 4 ||
        !Number.isInteger(data.seq) || data.seq < 1 ||
        !Number.isSafeInteger(data.t) || data.t < 0 ||
        typeof data.boot !== "string" || !/^[a-fA-F0-9-]{1,40}$/.test(data.boot) ||
        !["start", "finish"].includes(data.sensor) ||
        typeof data.team !== "string" || data.team.length > MAX_TEAM_LENGTH) {
      this.sendJson(ws, { type: "error", message: "Invalid sensor event" });
      return;
    }

    const lane = ["", "A1", "A2", "B1", "C1"][data.gate];
    const duplicate = this.sql.exec(
      "SELECT seq FROM crossings WHERE device_id = ? AND boot = ? AND seq = ? LIMIT 1",
      attachment.deviceId, data.boot, data.seq,
    ).toArray()[0];
    if (duplicate) {
      this.sendJson(ws, { type: "ack", boot: data.boot, seq: data.seq, duplicate: true });
      return;
    }

    const timestamp = Date.now();
    const activeRun = this.sql.exec(
      "SELECT id, team, start_t AS startT, start_boot AS startBoot, status FROM runs WHERE lane = ? AND status IN ('running', 'timing') ORDER BY id DESC LIMIT 1",
      lane,
    ).toArray()[0];
    let runId = null;
    let accepted = false;
    let completed = false;

    if (activeRun && data.sensor === "start" &&
        (activeRun.status === "running" || activeRun.startBoot !== data.boot)) {
      this.sql.exec(
        "UPDATE runs SET status = 'timing', start_t = ?, start_boot = ?, stopped_at = NULL WHERE id = ?",
        data.t, data.boot, activeRun.id,
      );
      runId = activeRun.id;
      accepted = true;
    } else if (activeRun && data.sensor === "finish" && activeRun.status === "timing" &&
               activeRun.startBoot === data.boot && data.t >= activeRun.startT) {
      const resultMs = data.t - activeRun.startT;
      this.sql.exec(
        "UPDATE runs SET status = 'completed', result_ms = ?, stopped_at = ? WHERE id = ?",
        resultMs, timestamp, activeRun.id,
      );
      runId = activeRun.id;
      accepted = true;
      completed = true;
    } else if (activeRun && activeRun.status === "timing" &&
               activeRun.startBoot !== data.boot) {
      this.sql.exec(
        "UPDATE runs SET status = 'running', start_t = NULL, start_boot = NULL WHERE id = ?",
        activeRun.id,
      );
    }

    this.sql.exec(
      `INSERT INTO crossings
        (device_id, boot, seq, t, gate, team, run_id, received_at, simulated, undone, sensor, lane)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      attachment.deviceId, data.boot, data.seq, data.t, data.gate,
      activeRun?.team || data.team, runId, timestamp, data.sensor, lane,
    );
    this.sendJson(ws, {
      type: "ack",
      boot: data.boot,
      seq: data.seq,
      accepted,
      completed,
    });
    this.broadcastSnapshot();
  }

  handleAdminCommand(ws, data) {
    switch (data.type) {
      case "queue_set": {
        const arena = String(data.arena || "");
        if (!validArena(arena)) return this.commandError(ws, "Choose Arena A, B, or C");
        if (!Array.isArray(data.teams) || data.teams.length > 300 ||
            data.teams.some((team) => typeof team !== "string" ||
              !new RegExp(`^[A-Za-z0-9_-]{1,${MAX_TEAM_LENGTH}}$`).test(team)) ||
            new Set(data.teams).size !== data.teams.length) {
          return this.commandError(ws, "Enter unique team IDs using letters, numbers, _ or -");
        }
        const activeTeams = this.sql.exec(
          "SELECT team FROM runs WHERE arena = ? AND status IN ('running', 'timing')",
          arena,
        ).toArray().map((row) => row.team);
        if (data.teams.some((team) => activeTeams.includes(team))) {
          return this.commandError(ws, "A team cannot be queued while it is already racing in this arena");
        }
        this.setSetting(`queue_${arena}`, JSON.stringify(data.teams));
        break;
      }
      case "start_next": {
        const arena = String(data.arena || "");
        if (!validArena(arena)) return this.commandError(ws, "Choose Arena A, B, or C");
        const activeRuns = this.sql.exec(
          "SELECT lane FROM runs WHERE arena = ? AND status IN ('running', 'timing')",
          arena,
        ).toArray();
        const occupied = new Set(activeRuns.map((row) => row.lane));
        const freeLanes = ARENA_LANES[arena].filter((lane) => !occupied.has(lane));
        const queue = this.getQueue(arena);
        if (freeLanes.length === 0) return this.commandError(ws, "All lanes in this arena are occupied");
        if (queue.length === 0) return this.commandError(ws, "Add teams to the arena queue first");
        const now = Date.now();
        let started = 0;
        for (const lane of freeLanes) {
          const team = queue.shift();
          if (!team) break;
          this.sql.exec(
            "INSERT INTO runs(team, target_laps, status, started_at, arena, lane) VALUES (?, 1, 'running', ?, ?, ?)",
            team, now, arena, lane,
          );
          started += 1;
        }
        this.setSetting(`queue_${arena}`, JSON.stringify(queue));
        this.sendJson(ws, { type: "notice", message: `Started ${started} sprint${started === 1 ? "" : "s"} in Arena ${arena}` });
        break;
      }
      case "stop_arena": {
        const arena = String(data.arena || "");
        if (!validArena(arena)) return this.commandError(ws, "Choose Arena A, B, or C");
        const result = this.sql.exec(
          "UPDATE runs SET status = 'stopped', stopped_at = ? WHERE arena = ? AND status IN ('running', 'timing')",
          Date.now(), arena,
        );
        if (result.rowsWritten === 0) return this.commandError(ws, `Arena ${arena} has no active sprints`);
        break;
      }
      case "simulate": {
        this.simulateCrossing(ws, data);
        return;
      }
      default:
        return this.commandError(ws, "Unknown admin command");
    }
    this.broadcastSnapshot();
  }

  simulateCrossing(ws, data) {
    const arena = String(data.arena || "");
    if (!validArena(arena)) return this.commandError(ws, "Choose Arena A, B, or C");
    const run = this.sql.exec(
      "SELECT id, team, status, lane FROM runs WHERE arena = ? AND status IN ('running', 'timing') ORDER BY lane LIMIT 1",
      arena,
    ).toArray()[0];
    if (!run) return this.commandError(ws, "Start a sprint before simulating");
    const lane = run.lane;

    const seq = Number(this.getSetting("sim_seq") || "0") + 1;
    const clock = Number(this.getSetting("sim_clock") || "0") + 1200;
    this.setSetting("sim_seq", String(seq));
    this.setSetting("sim_clock", String(clock));
    if (run.status === "running") {
      this.sql.exec("UPDATE runs SET status = 'timing', start_t = ?, start_boot = 'synthetic' WHERE id = ?", clock, run.id);
      this.insertSimulatedCrossing(run, lane, seq, clock, "start");
    } else {
      this.sql.exec("UPDATE runs SET status = 'completed', result_ms = 1200, stopped_at = ? WHERE id = ?", Date.now(), run.id);
      this.insertSimulatedCrossing(run, lane, seq, clock, "finish");
    }
    this.sendJson(ws, { type: "notice", message: "Simulated sensor event recorded; result excluded from standings" });
    this.broadcastSnapshot();
  }

  insertSimulatedCrossing(run, lane, seq, clock, sensor) {
    this.sql.exec(
      `INSERT INTO crossings
        (device_id, boot, seq, t, gate, team, run_id, received_at, simulated, undone, sensor, lane)
       VALUES ('browser-test', 'synthetic', ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
      seq, clock, ["", "A1", "A2", "B1", "C1"].indexOf(lane),
      run.team, run.id, Date.now(), sensor, lane,
    );
  }

  getQueue(arena) {
    return JSON.parse(this.getSetting(`queue_${arena}`) || "[]");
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
    const runs = this.sql.exec(
      `SELECT id, team, target_laps AS targetLaps, status,
              started_at AS startedAt, stopped_at AS stoppedAt,
              arena, lane, start_t AS startT, start_boot AS startBoot,
              result_ms AS resultMs
       FROM runs ORDER BY id DESC LIMIT 300`,
    ).toArray().map((run) => {
      const events = this.sql.exec(
        `SELECT id, boot, seq, t, received_at AS receivedAt,
                sensor, lane, simulated
         FROM crossings WHERE run_id = ? AND undone = 0 ORDER BY received_at, id`,
        run.id,
      ).toArray();
      return {
        ...run,
        simulated: events.some((event) => Boolean(event.simulated)),
        events: events.map((event) => ({ ...event, simulated: Boolean(event.simulated) })),
      };
    });

    const arenas = {};
    for (const [arena, lanes] of Object.entries(ARENA_LANES)) {
      const arenaRuns = runs.filter((run) => run.arena === arena);
      const latestCompleted = arenaRuns.find((run) => run.status === "completed");
      arenas[arena] = {
        lanes: lanes.map((lane) => arenaRuns.find((run) =>
          run.lane === lane && ["running", "timing"].includes(run.status)) || null,
        ),
        queue: this.getQueue(arena),
        lastTeam: latestCompleted?.team || null,
        lastResultMs: latestCompleted?.resultMs ?? null,
      };
    }

    const teamMap = new Map();
    for (const run of runs) {
      if (run.status !== "completed" || run.simulated || run.resultMs === null) continue;
      if (!teamMap.has(run.team)) {
        teamMap.set(run.team, { team: run.team, sprints: 0, bestSprintMs: null });
      }
      const team = teamMap.get(run.team);
      team.sprints += 1;
      team.bestSprintMs = team.bestSprintMs === null
        ? run.resultMs
        : Math.min(team.bestSprintMs, run.resultMs);
    }
    return {
      arenas,
      runs,
      leaderboard: [...teamMap.values()].sort((a, b) =>
        a.bestSprintMs - b.bestSprintMs || a.team.localeCompare(b.team)),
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
