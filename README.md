# ESP32 sensor reader

The ESP32 reads an MPU6050, DHT22, GPS and button, and drives a local
shake alarm. The React dashboard and API are hosted on Cloudflare.
EMQX Cloud Serverless handles MQTT. No PC server, tunnel or open router port is needed.

```text
ESP32 <-- MQTT/TLS --> EMQX -- HTTPS webhook --> Worker + Board Durable Object
                        ^                            |                |
                        +------- publish API --------+           D1 history
                                                     |
                                         Access + WSS/HTTPS + React
```

The Worker supports one board. The browser signs in with Cloudflare Access;
the board uses a separate MQTT login. Wi-Fi setup and initial pairing use
Web Serial directly from the hosted page, not a local server. After setup,
normal operation requires only power and 2.4 GHz Wi-Fi at the board.

## Reliability status

This is a prototype, not a reliable remote alarm. The previous device WebSocket
link had two write timeouts in five minutes at -77 to -69 dBm. MQTT still
uses TCP. Validate the new link on the actual network before relying on it.
Samples over two seconds old cannot enable controls or refresh live status.
The physical alarm and button run independently of the connection.

See [AGENTS.md](AGENTS.md) for the ESP-IDF setup, build commands and wiring.
The [original diagram](sensors.png) predates the move to GPIO 25 for the
button and GPIO 27 for the buzzer. Use the pins in [sensors.h](main/sensors.h).

## Build and check

From the project root, activate ESP-IDF 6.1.1 and run `idf.py build`.
For an existing generated `sdkconfig`, first set `CONFIG_LWIP_SNTP_MAX_SERVERS=3`
in menuconfig (new builds use `sdkconfig.defaults`).
Then, in `dashboard/`:

```sh
pnpm install --frozen-lockfile
pnpm run check
```

The check builds the web assets, bundles the Worker without deploying and
tests the relay against a simulated ESP32, Access issuer and D1 in Miniflare.
Node.js, pnpm and Wrangler are build/deployment tools only.

## Cloudflare setup

Run these steps from `dashboard/` with your own Cloudflare account. Use a
dedicated D1 database: readings can contain precise GPS coordinates.

1. Run `pnpm exec wrangler login`, then `pnpm exec wrangler whoami` to
   verify the account. Configure a `workers.dev` subdomain if needed.
2. Run `pnpm exec wrangler d1 create esp32-history --update-config=false`.
   Add the returned `database_id` to the existing `DB` entry in
   [wrangler.jsonc](dashboard/wrangler.jsonc). Do not create a second binding.
3. Run `pnpm exec wrangler d1 execute esp32-history --remote --file=schema.sql`.
   For an upgrade, keep the existing DB and Access application. The old Worker
   and firmware remain a matched pair until cutover. Plan a monitoring gap.
4. In Cloudflare Zero Trust, add a **self-hosted Access application** for
   the dashboard hostname. Allow only the intended users. In **Edit >
   Destinations > Public path overrides > Manage public paths**, add only
   `/api/mqtt` on that hostname (no trailing slash). Select **Add path pattern**,
   **Apply**, then **Save** on the application. In a private browser window,
   `/api/mqtt` should return the deployed Worker's `403 Access denied.` without
   a token, not redirect to login. Leave `/ws/live`, `/api/buzzer` and the
   dashboard behind Access. Remove the old `/ws/device` override after migration.
5. Verify the public identifiers in `wrangler.jsonc` match your application:
   `ACCESS_ISSUER` is the team URL (`https://<team>.cloudflareaccess.com`,
   no trailing slash); `ACCESS_AUD` is the dashboard application audience tag.
   Redeploy after changing these values.

## EMQX and secrets

1. Use a dedicated EMQX Cloud Serverless deployment. Set its **spend limit
   to zero** to stop at the free allowance. In **Access Control > Client
   Authentication**, create the MQTT username `esp32-001` with a unique
   password. Limit that user to publishing `devices/esp32-001/up/+` and
   subscribing to `devices/esp32-001/commands`. Deny other actions and
   unmatched clients. Do not use a shared public broker.
2. At the repository root, create `.env` from `.env.example` if missing
   (`umask 077; cp -n .env.example .env`). Edit the ignored file only.
   Do not put credentials in Vite variables, the example or source.
   - `EMQX_ADDRESS`: MQTT hostname only. Board setup prefills this value.
     The firmware uses `EMQX_PORT=8883` (TLS), not `EMQX_WEBSOCKET_PORT`.
   - `EMQX_API_ENDPOINT`: the **HTTPS API endpoint** from Deployment Overview,
     including the port and `/api/v5`. The Worker adds `/publish` automatically.
   - `EMQX_APP_ID` and `EMQX_APP_SECRET`: **Deployment Overview > Deployment
     API Key > New API Key**. Serverless keys have deployment-wide privileges.
     Do not use a Platform API key or the board login.
   - `MQTT_WEBHOOK_TOKEN`: a separate random 32-byte value encoded as 64
     lowercase hex characters. Generate once with a password manager. Only
     the Worker and HTTP connector need this value.
3. Set up an **HTTP Server** connector in EMQX **Data Integration**. Use
   `https://<dashboard-host>` with peer verification enabled. Add a rule:

```sql
SELECT topic, timestamp AS sent_at, payload
FROM "devices/esp32-001/up/+"
WHERE clientid = 'esp32-001'
```

Add a POST action on `/api/mqtt`, content type `application/json`, header
`Authorization: Bearer <MQTT_WEBHOOK_TOKEN>` (replace the placeholder locally),
and this exact body template. The payload is raw JSON, not a quoted string.

```jsonc
{"topic":"${topic}","at":${sent_at},"data":${payload}}
```

4. Run the following from `dashboard/` with Node.js 22.12+ at cutover.
   `pnpm run dev` reads the root `.env` for local Worker development.
   Deployment sends only the five required Worker bindings from `.env`
   as Cloudflare secrets. The browser receives the broker hostname, not the
   API credentials or webhook token. Keep the board password separate.

```sh
pnpm run deploy --dry-run
pnpm run deploy
```

## Pair and verify

1. Flash from the project root. For an existing 1500K app partition, use
   `idf.py -p /dev/cu.usbserial-0001 -b 230400 app-flash`. For a new board
   use `flash` instead. Close any process holding the serial port first.
2. Open the HTTPS dashboard in desktop Chrome or Edge. Sign in, choose
   **Board setup** then **Select USB board**. Connect Wi-Fi if not already
   saved. Verify the prefilled EMQX hostname and enter the password
   for `esp32-001`, then choose **Pair board**. The browser sends them over
   USB only. The board stores these in unencrypted NVS, separately from
   the old WebSocket pairing. TLS on port 8883 uses the ESP-IDF root bundle.
3. Wait for the board to sync its clock and report `Cloud: connected`.
   Close setup, switch to standalone power and verify readings from another
   device. The physical alarm and button operate independently of the cloud.
   Check the EMQX rule counters, D1 timestamps and browser live rate. Test
   buzzer off, reconnect, idle mode and cold startup. Commands are non-retained
   QoS 1 with a three-second expiry and require a matching board acknowledgement.
   The client uses a clean session so offline commands are not queued.

## Data and usage

Visible viewers renew a 35-second live lease every 15 seconds. The board
publishes ten timestamped motion rows per QoS 0 batch, about once per second,
with the newest GPS and DHT22 values shared across the batch. Network/weather
status rides along roughly every five seconds. On lease expiry the radio
returns to modem sleep and the board publishes one reading every 15 seconds.
The 100 Hz motion loop never waits on the network. Only the latest unsent
batch is kept. Button and alarm transitions take priority via a separate
eight-entry RAM queue. QoS 1 covers delivery to the broker, not to D1.
Queued events can be lost on power loss, overflow or MQTT outbox expiry.
An MQTT Last Will reports unexpected disconnects; absence of fresh samples
disables commands before the broker necessarily detects a lost connection.

D1 stores a snapshot with interval peak roughly every 10 seconds while live,
each idle upload and state changes. The dashboard loads the last 30 minutes.
An hourly job expires rows older than seven days. High-rate data is transient.
At one batch per second, continuous viewing costs about 86,400 Worker webhook
requests/day before other traffic. [EMQX Serverless](https://docs.emqx.com/en/cloud/latest/price/pricing.html)
includes 1 GB traffic, 1 million session minutes and 1 million rule actions
per month. Idle uploads alone use about 173,000 actions in 30 days.
Continuous viewing exceeds the free quota. Monitor both traffic directions,
including the HTTPS bridge. A zero spend limit can interrupt monitoring.
Check [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [D1 limits](https://developers.cloudflare.com/d1/platform/pricing/)
for the account; free operation is not guaranteed.
