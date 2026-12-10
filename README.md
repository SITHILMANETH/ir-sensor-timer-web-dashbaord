# RoboDash lap counter

## 1. File tree

```text
RoboDash Stop watch/
|-- README.md
|-- .gitignore
|-- firmware/
|   |-- platformio.ini
|   |-- include/
|   |   |-- config.example.h
|   |   `-- config.h
|   `-- src/
|       `-- main.cpp
`-- worker/
    |-- package.json
    |-- package-lock.json
    |-- wrangler.toml
    `-- src/
        |-- index.js
        `-- dashboard.html
```

## 2. ESP32 firmware

`firmware/src/main.cpp` contains the complete ESP32-C3 sketch. `firmware/include/config.h`
contains the local settings; copy `config.example.h` over it or edit the supplied
placeholder file. The firmware uses a fixed start/finish IR gate by default,
GPIO4, active LOW. Change `SENSOR_PIN` and `SENSOR_ACTIVE_LEVEL` to match your
board and sensor.

The ISR only enqueues a `micros()` timestamp in a small single-producer ring.
Debounce, sequence allocation, serial output and networking run in `loop()`.
Unacknowledged crossings stay in a 32-event RAM ring and are resent after
reconnection. Sequence numbers are persisted in ESP32 NVS and each boot gets
its own random ID, so a reboot does not collide with earlier events.

The WebSocket connection uses Markus Sattler's `WebSockets` library. TLS uses
the configured CA root certificate; it deliberately does not fall back to
insecure TLS. `config.h` must contain the PEM root CA that validates your
`workers.dev` host. See the TLS setup below.

The onboard LED is configurable and assumes active LOW on GPIO8. Some ESP32-C3
Mini boards use an addressable RGB LED or another GPIO; change the LED settings
for that board. It blinks rapidly without WiFi, slowly when WiFi is up but the
WebSocket is down, stays on when connected, and pulses on a crossing.

## 3. Worker, Durable Object and dashboard

`worker/src/index.js` serves the dashboard and implements the WebSocket API and
SQLite-backed `RaceDurableObject`. SQLite stores runs and crossing/deduplication
records. A crossing is only counted while a run is active. Duplicate
`(device, boot, seq)` events are acknowledged but never counted twice. Events
are ordered by ESP32 `t` within a boot when calculating lap durations, rather
than by network arrival time.

`worker/src/dashboard.html` is the responsive dashboard. Anyone with the URL
can view it; the admin password is required before controls are enabled.
Admin actions select team, set laps required, start/stop/reset, undo a crossing,
export CSV, and simulate test crossings. A simulator event uses a synthetic
clock and is marked as simulated; any run containing simulated data is visibly
marked and excluded from the leaderboard.

## 4. Deploy and test

### Prerequisites

- Node.js 20 or newer and npm.
- A Cloudflare account with Workers and Durable Objects enabled.
- PlatformIO Core / PlatformIO IDE and a USB data cable.
- A 3.3V-compatible IR sensor output. Do not connect a 5V output directly to
  an ESP32-C3 GPIO.

### Deploy the Worker

From `worker\`:

1. Install the pinned Wrangler dependency and authenticate:

   ```powershell
   npm install
   npx wrangler login
   ```

2. Set two different, long secrets (without quotes) when prompted:

   ```powershell
   npx wrangler secret put DEVICE_TOKEN
   npx wrangler secret put ADMIN_PASSWORD
   ```

   `DEVICE_TOKEN` authenticates the ESP32. `ADMIN_PASSWORD` unlocks dashboard
   controls. These are server secrets, not entries in `wrangler.toml`.

3. Deploy:

   ```powershell
   npx wrangler deploy
   ```

4. Visit the printed `https://<worker>.<account>.workers.dev/` URL. Save it;
   the device uses the same hostname with `wss://` and `/ws`.

For local development, create `worker\.dev.vars` with:

```text
DEVICE_TOKEN=replace-with-a-long-random-device-secret
ADMIN_PASSWORD=replace-with-a-different-long-admin-password
```

Then run `npx wrangler dev`. Keep `.dev.vars` private; it is ignored by git.
Local Durable Object data is stored in `.wrangler\state`.

### Configure and flash the ESP32

1. Copy `firmware\include\config.example.h` to `firmware\include\config.h`.
2. Set your hotspot SSID/password, the deployed Worker hostname (hostname only,
   no scheme or trailing slash), and exactly the same `DEVICE_TOKEN` as above.
3. Set the sensor GPIO and active level. Default is GPIO4 and LOW. If your
   sensor output is HIGH at the gate, set `SENSOR_ACTIVE_LEVEL` to `HIGH`.
4. Put the correct CA root certificate PEM for the Worker hostname in
   `TLS_ROOT_CA`. It must include the `BEGIN CERTIFICATE` and `END CERTIFICATE`
   lines, with `\n` line endings in the C string. To inspect the certificate
   chain on Windows, open the deployed HTTPS URL in a browser, click the lock
   icon, open the certificate chain, and export the **root** CA as Base-64
   encoded X.509. Do not use the leaf certificate: it expires and rotates
   frequently. If the certificate chain changes, update the configured root.
5. In `firmware\`, build and upload with PlatformIO:

   ```powershell
   pio run
   pio run --target upload
   pio device monitor
   ```

   If `pio` is not on PATH, use PlatformIO's VS Code tasks or the PlatformIO
   IDE terminal. Select the correct upload port if more than one board is
   connected.
6. The serial monitor reports WiFi/WebSocket state and prints each detected
   event. Type `test` and press Enter to enqueue a real ESP32-clocked test
   crossing. Disconnect and reconnect WiFi to verify the resend/acknowledgment
   path.

### Run a test race

1. Open the dashboard and enter `ADMIN_PASSWORD` in the admin sign-in field.
2. Select a team and set laps required, then click **Start run**.
3. With the robot stopped, use **Simulate crossing** or type `test` in the
   ESP32 serial monitor. The dashboard should update live and the team history
   should survive a browser refresh and Worker restart.
4. Use **Undo last lap**, **Stop run**, and **Export CSV** to check the controls.
5. Confirm that reconnecting the ESP32 resends unacknowledged records and
   re-sent sequence numbers do not add another lap.

## 5. Settings, data and troubleshooting

- **Libraries/versions:** PlatformIO `espressif32` platform `6.10.0` (Arduino
  framework), Markus Sattler `WebSockets` `2.4.1`, ArduinoJson `7.4.2`.
  Worker uses Wrangler `4.173.1`. Versions are pinned in the project manifests.
- **Accuracy:** real lap duration is `current ESP32 t - prior ESP32 t` for
  crossings from the same boot. The first crossing after a run starts or an
  ESP32 reboot has no duration because there is no comparable earlier clock
  sample. The dashboard's best/total time summaries only include measured
  durations. The Worker cannot calculate elapsed time across a device reboot
  because `millis()` restarts at boot.
- **Device team field:** firmware includes its configured team string as
  required, but the server assigns crossings to the dashboard's active team.
  Select the team before starting the run.
- **WSS / TLS failure:** confirm `WORKER_HOST` is only a hostname, `DEVICE_TOKEN`
  matches, and the root CA in `TLS_ROOT_CA` validates the currently served
  certificate chain. Check serial logs. Never work around certificate errors
  by disabling TLS verification.
- **Wrong GPIO / no crossings:** check the pin map for your exact ESP32-C3 Mini,
  GPIO voltage, ground, and sensor output with a meter/serial diagnostic.
  Confirm `SENSOR_ACTIVE_LEVEL`, then adjust the sensor's onboard threshold
  potentiometer until its digital output changes reliably at the gate.
- **False/multiple crossings:** physically shield the sensor from ambient
  light, secure its alignment and distance, tune its threshold, and raise
  `MIN_LAP_MS` if the robot can trigger multiple times in one pass. This is a
  minimum interval, so do not set it above the shortest valid lap duration.
- **WiFi reconnects / queue full:** firmware reconnects automatically and
  retries its in-memory ring until the Worker acknowledges each event. The
  ring is finite (32); if it fills, serial reports the dropped crossing. Keep
  the hotspot stable and use the serial log to spot overflow.
- **Worker reset / persistence:** production data is in the Durable Object's
  SQLite storage. `wrangler dev` has separate local state; deleting
  `.wrangler\state` deletes that local test data.
- **Free tier:** Cloudflare quotas and free-plan availability can change. Check
  current Durable Objects and Workers limits for your account before event day,
  and test the expected request volume with the account you will deploy.

## Protocol and security notes

- Device socket: `wss://<worker-host>/ws?role=device&device=gate-1&token=...`.
- Dashboard socket: `wss://<worker-host>/ws?role=dashboard`.
- Device payload: `{"gate":1,"seq":1,"t":1234,"team":"T01","boot":"..."}`
- The device token is sent in the WebSocket URL because the Arduino client
  library does not expose a straightforward custom WebSocket subprotocol auth
  flow. Use a high-entropy secret and avoid sharing device URLs or serial logs.
- Dashboard WebSocket is read-only until admin authentication succeeds.
- This is designed for one gate/robot at a time. Multiple devices would need
  per-device credentials and a separate race/clock policy.
