# ESP32 sensor reader

ESP-IDF firmware for an ESP32 with an MPU6050, DHT22, NEO-6M GPS, button
and buzzer. A local Node.js server serves the React dashboard and relays
readings and commands over USB serial.

## Run locally

With the board flashed and connected over USB, run:

```sh
cd dashboard
pnpm install --frozen-lockfile
pnpm start
```

Open http://localhost:3000. The server listens on loopback only. Set
`SERIAL_PORT` if the board is not at `/dev/cu.usbserial-0001`. Stop the
server before flashing or opening a serial monitor.

See [AGENTS.md](AGENTS.md) for the ESP-IDF setup, build commands and wiring.
The [original diagram](sensors.png) predates the move to GPIO 25 for the
button and GPIO 27 for the buzzer. Use the pins in [sensors.h](main/sensors.h).

## Wireless deployment plan

**Current status:** Wi-Fi is used for weather. Dashboard telemetry and
commands still require USB. The wireless transport below is planned, not
deployed.

```text
ESP32 <-- Wi-Fi / WSS --> Cloudflare Worker + Durable Object <-- WSS --> Node.js on PC
                                      |                                     |
                                  D1 history                         localhost:3000
```

- **ESP32:** Connect directly to the cloud over an authenticated, outbound
  secure WebSocket. Keep sensor sampling, shake detection, the physical
  button and buzzer independent of Wi-Fi and the PC.
- **Cloudflare:** Authenticate the board and dashboard separately. Use a
  Durable Object to relay live readings and commands, and D1 to record
  summaries and alarm events even when the PC is off. No hosted Node.js
  process or separate MQTT broker is needed for this design.
- **PC:** Run Node.js only when viewing the dashboard or issuing commands.
  The server connects outbound to Cloudflare, loads recent history and
  serves the existing UI, event stream and controls on localhost. No public
  port, tunnel or inbound connection to the PC is required.

Keep USB as a local fallback for setup and debugging. Wi-Fi passwords stay
local. Buzzer commands should expire quickly, require an online device and
show success only after the ESP32 confirms execution. Never replay an old
command when the device reconnects.
