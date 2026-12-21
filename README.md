# ESP32 sensor reader

The ESP32 reads an MPU6050, DHT22, GPS and button, and drives a local
shake alarm. The React dashboard and API are hosted on Cloudflare.
No MQTT broker, PC server, tunnel or open router port is needed.

```text
ESP32 -- outbound WSS --> Worker + Board Durable Object <-- WSS/HTTPS -- browser
                                   |                          |
                               D1 history              Worker static assets
```

The Worker supports one board. The browser signs in with Cloudflare Access;
the board uses a separate device token. Wi-Fi setup and initial pairing use
Web Serial directly from the hosted page, not a local server. After setup,
normal operation requires only power and 2.4 GHz Wi-Fi at the board.

## Reliability status

This is a prototype, not a reliable remote alarm. During a five-minute live
test at -77 to -69 dBm, Wi-Fi stayed associated, but two WebSocket writes
timed out and the client reconnected. Some readings also arrived up to
14 seconds later than usual without a disconnect. The relay timestamps
samples on receipt, so the dashboard can mistake delayed data for live data.
The physical alarm and button run independently of the connection.

See [AGENTS.md](AGENTS.md) for the ESP-IDF setup, build commands and wiring.
The [original diagram](sensors.png) predates the move to GPIO 25 for the
button and GPIO 27 for the buzzer. Use the pins in [sensors.h](main/sensors.h).

## Build and check

From the project root, activate ESP-IDF 6.1.1 and run `idf.py build`.
Then, in `dashboard/`:

```sh
pnpm install --frozen-lockfile
pnpm run check
```

The check builds the web assets, bundles the Worker without deploying and
tests the relay against a simulated ESP32, Access issuer and D1 in Miniflare.
Node.js, pnpm and Wrangler are build/deployment tools only.

## First deployment

Run these steps from `dashboard/` with your own Cloudflare account. Use a
dedicated D1 database: readings can contain precise GPS coordinates.

1. Run `pnpm exec wrangler login`, then `pnpm exec wrangler whoami` to
   verify the account. Configure a `workers.dev` subdomain if needed.
2. Run `pnpm exec wrangler d1 create esp32-history --update-config=false`.
   Add the returned `database_id` to the existing `DB` entry in
   [wrangler.jsonc](dashboard/wrangler.jsonc). Do not create a second binding.
3. Run `pnpm exec wrangler d1 execute esp32-history --remote --file=schema.sql`
   and `pnpm run deploy`. Requests are denied until authentication is configured.
4. In Cloudflare Zero Trust, add a **self-hosted Access application** for
   the dashboard hostname. Allow only the intended users. In **Edit >
   Destinations > Public path overrides > Manage public paths**, add only
   `/ws/device` on that hostname (no trailing slash). Select **Add path pattern**,
   **Apply**, then **Save** on the application. In a private browser window,
   `/ws/device` should return the Worker's `403 Access denied.` without a token,
   not redirect to login. Leave `/ws/live`, `/api/buzzer` and the dashboard
   behind Access.
5. Verify the public identifiers in `wrangler.jsonc` match your application:
   `ACCESS_ISSUER` is the team URL (`https://<team>.cloudflareaccess.com`,
   no trailing slash); `ACCESS_AUD` is the dashboard application audience tag.
   Redeploy after changing these values. Generate a fresh 64-character
   lowercase hexadecimal `DEVICE_TOKEN` in a password manager and keep it
   for pairing. Enter it at the Wrangler prompt, never in source, a URL or chat.

```sh
pnpm exec wrangler secret put DEVICE_TOKEN
```

## Pair and verify

1. Flash from the project root. For an existing 1500K app partition, use
   `idf.py -p /dev/cu.usbserial-0001 -b 230400 app-flash`. For a new board
   use `flash` instead. Close any process holding the serial port first.
2. Open the HTTPS dashboard in desktop Chrome or Edge. Sign in, choose
   **Board setup** then **Select USB board**. Connect Wi-Fi if not already
   saved. Enter the device token and choose **Pair board**. The browser
   sends the hostname and token over USB. Like the Wi-Fi password, the
   board stores them in unencrypted NVS. To rotate the token, change the
   Worker secret and repeat pairing.
3. Wait for the board to sync its clock and report `Cloud: connected`.
   Close setup, switch to standalone power and verify readings from another
   device. The physical alarm and button operate independently of the cloud.
   Remote buzzer commands expire after three seconds, are never queued
   offline and require a matching board acknowledgement.

## Data and usage

With a viewer, the ESP32 ramps from 2 to 5 to 10 samples per second over
20 seconds and sends network/weather status roughly once a second. A slow
write restarts the ramp instead of queuing stale motion samples. The radio
stays awake during live viewing. Without viewers, it returns to modem sleep,
sends a reading every 15 seconds and sends
button/buzzer changes immediately. The 100 Hz motion loop never waits on
the network. There is no offline backfill during Wi-Fi outages.

D1 stores a snapshot with interval peak roughly every 10 seconds while live,
each idle upload and state changes. The dashboard loads the last 30 minutes.
An hourly job expires rows older than seven days. High-rate data is transient.
At continuous live usage for one board, 11 incoming frames/second is about
47,520 billable request equivalents/day before commands and other traffic.
Check [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [D1 limits](https://developers.cloudflare.com/d1/platform/pricing/)
for the account; free operation is not guaranteed.
