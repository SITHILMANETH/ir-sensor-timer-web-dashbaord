# RoboDash sprint timer

RoboDash times robot sprints using a start/finish IR sensor pair for every lane.
Arena A has two independent lanes so two robots can race at once. Advanced
arenas B and C each have one lane. The complete setup uses four timers and
eight sensors.

## Hardware and firmware

`firmware/src/main.cpp` handles all eight sensor inputs. Each sensor event is
timestamped in its interrupt handler, debounced independently, sequenced and
sent to the Worker. A lane's first start event arms its sprint; a finish event
from the same device boot records the elapsed time. Events are acknowledged and
resent after a connection loss, with duplicate sequence numbers ignored by the
Worker.

Copy `firmware/include/config.example.h` to `firmware/include/config.h`, then
set the Wi-Fi, Worker, device token and trusted TLS root CA values. `config.h`
is intentionally ignored by git. Check every `SENSOR_*_PIN` against the exact
ESP32 board pinout before connecting sensors; the example GPIO map is only a
starting point. Do not use pins reserved for flash, USB or boot strapping.
Sensor outputs must be 3.3V-compatible. Change `SENSOR_ACTIVE_LEVEL` to match
the sensors. `SENSOR_DEBOUNCE_MS` rejects repeated triggers from the same
sensor; keep it shorter than the minimum expected time between valid triggers.

The onboard LED is configurable and assumes active LOW on GPIO8. Verify this
for your board or set `LED_PIN` to `-1`.

Build and flash from `firmware\\`:

```powershell
pio run
pio run --target upload
pio device monitor
```

Libraries and versions are pinned in `firmware/platformio.ini`.

## Worker, race queues and dashboard

`worker/src/index.js` serves the dashboard and implements the WebSocket API and
SQLite-backed `RaceDurableObject`. Database initialization adds the new arena,
lane and sensor columns to existing data. Device connections use
`DEVICE_TOKEN`; dashboard controls require `ADMIN_PASSWORD`.

Each arena has an ordered queue. Admins can add team IDs, edit their order and
save the waiting list. **Start next** fills every free lane in that arena:
up to two teams in A, and one in B or C. The current lane cards show each
team's state (waiting for the start sensor or waiting for the finish sensor),
the next two queued teams and the last completed team/time. Finishing a sprint
does not start another team automatically; an admin explicitly starts the next
queued team(s). **Stop arena** stops every active sprint in that arena.

The official result is the difference between the two ESP32 sensor timestamps,
not network arrival time. Leaderboard standings contain completed, non-test
sprints. CSV export includes sensor events and sprint results.

## Deploy and test

### Prerequisites

- Node.js 20 or newer and npm.
- Cloudflare Workers and Durable Objects enabled.
- PlatformIO Core / PlatformIO IDE and a USB data cable.
- Four start/finish sensor pairs with 3.3V-compatible outputs.

### Deploy the Worker

From `worker\\`:

1. Install the pinned Wrangler dependency and authenticate:

   ```powershell
   npm install
   npx wrangler login
   ```

2. Set distinct, long secrets when prompted:

   ```powershell
   npx wrangler secret put DEVICE_TOKEN
   npx wrangler secret put ADMIN_PASSWORD
   ```

3. Deploy with `npx wrangler deploy`, then open the printed
   `https://<worker>.<account>.workers.dev/` URL. The device uses that host
   with `wss://` and `/ws`.

For local development, create `worker\\.dev.vars`:

```text
DEVICE_TOKEN=replace-with-a-long-random-device-secret
ADMIN_PASSWORD=replace-with-a-different-long-admin-password
```

Then run `npx wrangler dev`. Keep `.dev.vars` private.

### Configure and run a race

1. Configure the local `firmware\\include\\config.h`, including all eight
   sensor pins, `WORKER_HOST`, `DEVICE_TOKEN` and the trusted root CA PEM.
   Never disable TLS verification.
2. Flash the firmware, open the dashboard and sign in with `ADMIN_PASSWORD`.
3. Add team IDs to each arena queue, one ID per line, in the intended order.
   Click **Save order**.
4. Click **Start next** in Arena A to assign two teams simultaneously (or one
   if only one team is queued). B and C each assign one team.
5. A start-sensor crossing begins timing. The matching lane's finish sensor
   records the sprint. Verify the result and queue the next teams when ready.
6. To test without hardware, start an arena sprint and click **Simulate sensor**
   twice for its start and finish. Simulated results are labelled and excluded
   from standings.

## Worst-case behavior and limitations

- **Reboot between start and finish:** ESP32 timestamps from different boots
  are not comparable. A new boot resets that lane to waiting for a fresh start;
  no misleading elapsed time is recorded.
- **Out-of-order or unmatched sensors:** a finish with no valid start, or with
  a timestamp earlier than its start, is acknowledged but not treated as a
  result. A repeated start while already timing does not replace the first
  start, except after a device reboot.
- **Network loss:** the device retries unacknowledged events and the Worker
  deduplicates them. The firmware queue is in RAM, limited to 32 events; a
  device reboot or queue overflow can lose events. Serial output reports
  overflow. Sensor timestamp capture is queued separately; its ring holds up
  to 15 pending events, so unusually long blocking or a burst beyond that can
  also lose events.
- **False triggers:** shield sensors from ambient light, secure alignment and
  adjust their thresholds. Tune the per-sensor debounce for the fastest valid
  trigger interval; too large a value can reject a legitimate start or finish.
- **Lane mapping:** each event identifies one of A1, A2, B1 or C1. Confirm
  wiring and pin assignments before a live event; swapped sensors can produce
  an invalid or misleading run if they still form a plausible pair.
- **Admin stop:** stopping an arena ends its currently assigned runs; it does
  not put those teams back into the queue. Review the team order before
  starting again.
- **Time display:** the official result is only available after a matching
  finish event. The dashboard deliberately does not estimate an official time
  from Worker receipt timestamps.

## Protocol and security notes

- Device socket:
  `wss://<worker-host>/ws?role=device&device=<device-id>&token=...`
- Dashboard socket: `wss://<worker-host>/ws?role=dashboard`
- Device event example:
  `{"gate":1,"seq":1,"t":1234,"sensor":"start","team":"T01","boot":"..."}`
  `gate` is the lane number (1=A1, 2=A2, 3=B1, 4=C1); `sensor` is `start` or
  `finish`.
- The device token is sent in the WebSocket URL because the Arduino client
  library does not expose a straightforward custom WebSocket subprotocol auth
  flow. Use a high-entropy secret and avoid sharing device URLs or serial logs.
- Dashboard WebSocket is read-only until admin authentication succeeds.
