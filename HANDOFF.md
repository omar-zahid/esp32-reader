# Handoff: ESP32 fall detector

You are taking over a working project. This file covers three jobs, in order:

1. **Set up your Mac** (Part 1).
2. **Run the existing app on your own EMQX and Cloudflare accounts, at your own domain** (Parts 2–5).
3. **Build the new features** (Part 6): a fall history table, falls saved while the board is offline, and less sensitive detection.

None of the Part 6 features exist yet. Finish job 2 first: once the current app
works on your accounts, any later problem comes from the new code, not the setup.

## How to use this file with a coding agent

Open the repository in Codex, or whichever agent you use, and paste this:

> Read HANDOFF.md, AGENTS.md and README.md. Guide me through HANDOFF.md one part at a
> time, starting with Part 1. Do the steps marked **[Agent]** yourself. For steps marked
> **[You]**, tell me exactly what to click, then wait for me. Never print, log or commit
> `.env` or any password, and never ask me to paste one into chat. Ask before deploying,
> flashing or erasing the board. If a setup step or `scripts/setup-mac.sh` fails on this Mac,
> diagnose and fix it yourself, including the script. Push only to my fork, never to
> omar-zahid/esp32-reader. Check each part's "Done when" before moving on.

**[You]** marks steps that need your browser, a password or your hands on the hardware.
If this file disagrees with README.md about setup, follow this file.

## What you are working with

```text
ESP32 board --MQTT/TLS--> EMQX --HTTPS webhook--> Cloudflare Worker --> D1 database
     ^                      ^                            |
     +------ commands ------+------ publish API ---------+--> dashboard (behind a login)
```

- **Board:** reads motion, temperature, humidity and GPS. It sounds the buzzer itself, so the alarm works without internet.
- **EMQX:** the message broker between the board and the cloud.
- **Cloudflare:** hosts the dashboard, the API (the "Worker"), the database (D1) and the login (Access).

This is a prototype. Do not rely on it as someone's only fall alarm.

### What you need

- The board and its sensors, and a USB cable that carries data (not charge-only)
- A 2.4 GHz Wi-Fi network with a WPA2 or WPA3 password
- A GitHub account, for your own copy of the code
- A domain you own, and access to its registrar account
- A password manager
- A payment card may be needed: Cloudflare asks for payment details even for the free Zero Trust plan

### Hardware warnings

- **Use one power source at a time.** Before plugging in USB, disconnect the battery supply's red wire from the board's `VIN` pin.
- **`sensors.png` shows old pins for two parts.** The buzzer is on **GPIO 27** (not 5) and the button on **GPIO 25** (not 18). The other pins are right. `main/sensors.h` is the source of truth.

---

## Part 1: Set up your Mac

You will work in your own copy (a "fork") of the repository. Nothing you do there changes Omar's.

1. **[You]** Sign in to GitHub, open <https://github.com/omar-zahid/esp32-reader> and select **Fork**, then **Create fork**.
   The fork is public, like the original.
2. **[You]** In Terminal, clone **your fork** and run the setup script. Replace `<your-username>` with your GitHub username:

   ```sh
   git clone https://github.com/<your-username>/esp32-reader.git
   cd esp32-reader
   ./scripts/setup-mac.sh
   ```

   If macOS offers to install the Command Line Tools, accept and wait for it to finish. Then run any
   of these commands that did not complete.
3. **[Agent]** Run `git remote -v` and confirm that `origin` is your fork, not `omar-zahid`. If you already cloned
   Omar's repository, fix it with `git remote set-url origin https://github.com/<your-username>/esp32-reader.git`.
4. **[You]** To let this Mac push to your fork, run `brew install gh`, then `gh auth login`. Choose GitHub.com and HTTPS.
5. **[Agent]** Create a branch: `git switch -c fall-history`. Push with `git push -u origin fall-history`.
   Do not open a pull request to Omar's repository.

The script installs only what is missing: Homebrew, Node.js, pnpm, Chrome (unless you have
Chrome or Edge) and ESP-IDF 6.1.1, the ESP32 toolchain. It then creates `.env`, generates the webhook
token in it, runs the dashboard tests and builds the firmware. It is safe to run again.
Expect a large download and a prompt for your Mac password.

It has been linted and tested with simulated Mac commands, but not yet run on a real Mac.
**[Agent]** If it fails, read the error, fix the cause or the script, and run it again. Commit any script fix to your
fork. For ESP-IDF problems, see Espressif's
[macOS guide](https://docs.espressif.com/projects/esp-idf/en/v6.1.1/esp32/get-started/macos-setup.html).
Install exactly v6.1.1.

Wrangler, Cloudflare's command-line tool, comes with the dashboard dependencies. Run it from
`dashboard/` as `pnpm exec wrangler`; do not install it globally. It may print a suggestion
to switch to a tool called `cf`. Ignore that.

**Done when:** `./scripts/setup-mac.sh --check` shows no `MISSING` lines, and `origin` is your fork.

---

## Part 2: EMQX account and credentials

You will create three separate credentials. Mixing them up is the easiest mistake to make here:

| Credential | Used by | Where it goes |
|---|---|---|
| MQTT login (`esp32-001` + password) | The board | Password manager, then the dashboard's Board setup form |
| Deployment API key (App ID + App Secret) | The Worker, to send commands | `.env` |
| Webhook token | EMQX, to prove itself to the Worker | Already in `.env`; copied to EMQX in Part 4 |

EMQX occasionally renames menus. If a label differs, look for the closest match.

### 2.1 Create the deployment [You]

1. Sign up at <https://cloud-intl.emqx.com/console/>.
2. Select **New Deployment**, then **Serverless**.
3. Leave **Spend Limit** at `0`, so you cannot be charged. EMQX can stop the service if you
   exceed the free quota (see [Costs](#costs-and-limits)).
4. Name it, accept the terms and select **Deploy**. Wait for **Running**.

### 2.2 Create the board's login [You]

1. In the deployment, open **Access Control > Authentication** (it may be called **Client Authentication**).
2. Select **Add**.
3. Username: `esp32-001`, exactly. The firmware has this name built in.
4. Password: generate a long random one (up to 96 characters) and save it in your password manager.

### 2.3 Restrict what that login can do [You]

EMQX allows everything by default, so all three rules matter. Open
**Access Control > Authorization** (or **Client Authorization**) and add:

| Tab | Username | Topic | Action | Permission |
|---|---|---|---|---|
| Username | `esp32-001` | `devices/esp32-001/up/+` | Publish | Allow |
| Username | `esp32-001` | `devices/esp32-001/commands` | Subscribe | Allow |
| All Users | – | `#` | Publish & Subscribe | Deny |

Username rules are checked before All Users rules, so the board still gets through.

### 2.4 Create the API key and fill in `.env` [You]

1. On the deployment's **Overview** page, find **Deployment API Key** and select **New API Key**.
   The App Secret is shown **only once**, so save it now. Do not use a *Platform* API key.
2. In the repository folder, run `open -e .env` and fill in:

| Key | Value |
|---|---|
| `EMQX_ADDRESS` | The **Address** from Overview. Hostname only: no `https://`, no port |
| `EMQX_PORT` | Leave as `8883` |
| `EMQX_WEBSOCKET_PORT` | Leave as is |
| `EMQX_API_ENDPOINT` | The **API endpoint** from Overview. It looks like `https://<host>:8443/api/v5`. Do not add `/publish` |
| `EMQX_APP_ID` | App ID |
| `EMQX_APP_SECRET` | App Secret |
| `MQTT_WEBHOOK_TOKEN` | Already generated. Leave it |

`.env` is ignored by Git. The board's MQTT password does not belong in it.

**Done when:** EMQX shows **Running**, all three rules exist, and `.env` has no empty values
or `your-deployment` placeholders.

---

## Part 3: Cloudflare account, domain, database and login

Choose the dashboard's address now, such as `falls.example.com`. Below, `<HOST>` means that address.
Pick an unused name: it must not already have a DNS record.

### 3.1 Account and domain [You]

1. Sign up at <https://dash.cloudflare.com> and turn on two-factor authentication.
2. Under **Domains**, select **Onboard a domain** and enter your root domain (`example.com`). The Free plan is enough.
3. **If the domain already has a website or email, compare the DNS records Cloudflare found with
   those at your current DNS provider.** Add any that are missing, especially email (MX and TXT) records.
4. If DNSSEC is on at your registrar, turn it off before the next step.
5. At your registrar, replace the nameservers with the two Cloudflare gives you.
6. Wait until Cloudflare shows the domain as **Active**.

### 3.2 Log in from the terminal

From `dashboard/`:

1. **[You]** Run `pnpm exec wrangler login` and approve it in the browser.
2. **[Agent]** Run `pnpm exec wrangler whoami` and confirm it shows **your** account, not Omar's.

### 3.3 Create the database [Agent]

```sh
pnpm exec wrangler d1 create esp32-history --update-config=false
```

Keep the `database_id` it prints for step 3.5.

### 3.4 Set up the dashboard login [You]

1. In Cloudflare, open **Zero Trust**. Choose a team name and the **Free** plan.
2. To log in with an emailed code, go to **Integrations > Identity providers > Add new identity provider**
   and choose **One-time PIN**.
3. Go to **Access controls > Applications > Create new application > Self-hosted and private**.
4. Select **Add public hostname** and enter `<HOST>`.
5. Add a policy: action **Allow**, rule **Include**, selector **Emails**, with each email address that may
   see the dashboard. Create the application.
6. **Edit** the application. Under **Destinations > Public path overrides > Manage public paths**, enter
   `/api/mqtt` (no trailing slash). Select **Add path pattern**, **Apply**, then **Save** the application.
   EMQX cannot use a login page; the Worker checks its token instead. Do not make any other path public.
7. Under **Additional settings**, copy the **Application Audience (AUD) Tag**.
8. Find your team name under **Zero Trust > Settings**.

### 3.5 Point the project at your account [Agent]

In `dashboard/wrangler.jsonc`, replace Omar's values and add the two new keys:

```json
"workers_dev": false,
"routes": [{ "pattern": "<HOST>", "custom_domain": true }],
"vars": {
  "ACCESS_ISSUER": "https://<team-name>.cloudflareaccess.com",
  "ACCESS_AUD": "<AUD tag>"
}
```

Also replace `database_id` in the existing `DB` entry. Do not add a second database entry. `ACCESS_ISSUER`
must have no trailing slash. **Do not put comments in this file:** `deploy.js` reads it as plain JSON.
These values are identifiers, not secrets, so they can be committed.

Then create the table:

```sh
pnpm exec wrangler d1 execute esp32-history --remote --file=schema.sql
```

**Done when:** the domain is Active, the table exists, and a search for `endava-pages`,
`9a9fddc1` and `fddba490` in `wrangler.jsonc` finds nothing.

---

## Part 4: Deploy, then connect EMQX

### 4.1 Deploy [Agent, after asking]

From `dashboard/`:

```sh
pnpm run check
pnpm run deploy --dry-run
pnpm run deploy
```

Deploying creates the DNS record and certificate for `<HOST>` and uploads the five secrets from `.env`.

Check the result. The certificate can take a few minutes.

- **[You]** Open `https://<HOST>` in a private window. You should get a login page, then the dashboard with no readings.
- **[Agent]** Run `curl -i https://<HOST>/api/mqtt`. Expect `403` and `Access denied.`

| Problem | Cause |
|---|---|
| `/api/mqtt` redirects to a login page | The public path in step 3.4 was not saved |
| `Access denied.` on the dashboard after logging in | `ACCESS_ISSUER` or `ACCESS_AUD` is wrong. Fix it and deploy again |

### 4.2 Forward messages from EMQX to Cloudflare [You]

1. In EMQX, open **Data Integration** and create an **HTTP Server** connector.
   - URL: `https://<HOST>`, with no path
   - Turn on TLS, and certificate verification if it is offered
   - Select **Test**, then **New**
2. Create a **New Rule** with this SQL:

   ```sql
   SELECT topic, timestamp AS sent_at, payload
   FROM "devices/esp32-001/up/+"
   WHERE clientid = 'esp32-001'
   ```

3. Select **Next**, choose the connector, and set the action:
   - Method: `POST`
   - URL Path: `/api/mqtt`
   - Header `Content-Type`: `application/json`
   - Header `Authorization`: `Bearer `, one space, then the webhook token. To copy the token without
     showing it, run this in the repository folder:

     ```sh
     sed -n 's/^MQTT_WEBHOOK_TOKEN="\{0,1\}\([a-f0-9]*\)"\{0,1\}$/\1/p' .env | tr -d '\n' | pbcopy
     ```

   - Body, exactly as below. There are deliberately no quotes around `${sent_at}` and `${payload}`:

     ```text
     {"topic":"${topic}","at":${sent_at},"data":${payload}}
     ```

4. Select **Confirm**.

**Done when:** the dashboard opens after login, `/api/mqtt` returns 403 without a token, and the EMQX rule is enabled.

---

## Part 5: Flash and pair the board

The board may still hold Omar's Wi-Fi and EMQX logins. Erasing it first removes them.

1. **[You]** Disconnect the battery supply from `VIN`, then plug in USB.
2. **[Agent, after asking]** From the repository root:

   ```sh
   source ~/.espressif/tools/activate_idf_v6.1.1.sh
   ls /dev/cu.*
   idf.py -p /dev/cu.usbserial-0001 erase-flash
   idf.py -p /dev/cu.usbserial-0001 -b 230400 flash
   ```

   Use the port that `ls` shows if it differs. Do not raise the speed: faster settings corrupted transfers.
   Erase only this once, because it also deletes saved Wi-Fi and pairing.
3. **[You]** Open `https://<HOST>` in desktop **Chrome or Edge** (Safari cannot talk to USB devices).
   1. Select **Board setup**, then **Select USB board**, and pick the CP2102 or USB serial device.
   2. Under **Wi-Fi settings**, choose your network, enter its password and select **Connect**.
   3. Check the **MQTT broker hostname**, enter the `esp32-001` password from step 2.2, and select **Pair board**.
   4. Wait for `Cloud: connected`.
4. **[You]** Close Board setup, unplug USB, reconnect the battery and check that live readings appear.
5. **[You]** Turn the buzzer on from the dashboard, then silence it with the board's button.

| Problem | Try |
|---|---|
| No serial port appears | Another cable first, then the [CP210x driver](https://www.silabs.com/developers/usb-to-uart-bridge-vcp-drivers) |
| Port is busy | Close the Board setup panel and any serial monitor. Only one program can use the port |
| Wi-Fi network not listed | It must be 2.4 GHz with WPA2 or WPA3 Personal |
| Stuck on `waiting for Wi-Fi and clock` | The network may block time sync (NTP). Try a phone hotspot |
| `subscribe denied` | Check the subscribe rule in step 2.3 |
| Keeps reconnecting | Check the hostname and the `esp32-001` password |
| `Cloud: connected`, but no readings | Check the EMQX rule's failure count, then its header, path and body |

**Done when:** live readings appear with the board on battery, and the buzzer works from the dashboard.
Commit the `wrangler.jsonc` change now, so you have a known-good starting point.

---

## Part 6: Build the new features

### What Omar asked for

- Each time the alarm detects a fall, log it as "fall detected" with its date and time.
- Show those falls in a table in the dashboard, with how many there have been.
- Show where each fall happened when that is known: GPS first, then an approximate Wi-Fi location, otherwise "Unknown".
- Keep falls for 30 days.
- If the board is offline when it happens, save the fall on the board and send it after reconnecting.
- Make detection less sensitive.

The designs below are recommendations based on the current code. The behaviour in
[Acceptance tests](#acceptance-tests) is what matters.

### How it works today

- `main/alarm.c` is really a *shake* detector: two peaks above 2.5 g, 80–600 ms apart. Brisk everyday movement can trigger it.
- `main/cloud.c` queues button and buzzer changes in memory while offline. It holds eight, drops the oldest, and loses all of them at power-off.
- Those events do not say **why** the buzzer is on. Pressing "Turn on" in the dashboard looks the same as a fall.
- The board drops an event once it reaches the MQTT client. Nothing confirms that it reached the database.
- `dashboard/worker.js` rejects readings over seven days old, and an hourly job deletes readings after seven days.

So add a separate fall record. **Do not** work out falls from `buzzer_on` changes.

### 6.1 Record falls on the board

**Storage:** use NVS, the board's built-in key-value flash storage, in its own `falls` namespace. It does the
job of the "temporary file" Omar described, is designed to survive power loss, and needs no partition change.
Keep up to 32 unsent falls, which leaves room for the Wi-Fi and MQTT logins in the same partition. If it fills up, drop the oldest and log a warning.

Each record needs:

| Field | Meaning |
|---|---|
| `id` | 16 random bytes from `esp_fill_random`, as 32 lowercase hex characters. Not a counter: erasing the board would reset it and reuse old IDs |
| Boot ID and uptime | Which power-on it belongs to, and when during it |
| Time and source | Unix milliseconds if known, from `ntp`, `gps` or `none` |
| `peak_g` | Largest impact |
| `offline` | Whether the cloud connection was down when the fall happened |
| Location and source | Coordinates (`gps`), a place name of up to 48 bytes (`wifi`), or nothing (`none`) |

**Flow:** put this in a new `main/falls.c` and add it to `main/CMakeLists.txt`.

1. When the detector (not a command) turns the buzzer on, `motion_task` puts a record on a FreeRTOS queue.
2. A separate low-priority task writes it to NVS.
3. While online, `cloud_task` sends the oldest unsent record to `devices/esp32-001/up/fall` with QoS 1.
4. The record is deleted **only** when the Worker replies `fall-ack <id>` on the existing commands topic.
   Without a reply, resend after about 30 seconds. One failing record must not block the others.

Save every fall this way, online or not. The connection can drop just after a fall, before the board notices.

**Traps:**

- Never write flash inside `motion_task`, inside a `portENTER_CRITICAL` section, or in the MQTT event callback. Pass work to the falls task.
- `alarm_start()` runs before `network_start()`, which is what initialises NVS. Create the queue before `alarm_start()`, and open NVS after `network_start()`.
- In `cloud.c`, `receive()` ignores everything except `live` and `buzzer`. Handle `fall-ack` before that check.
- Do not erase the NVS partition to fix an error. It also holds the Wi-Fi and MQTT logins.

**Getting the time right:** the board has no battery-backed clock, so it does not know the time after a power cut until it reaches the internet.

| Situation | Time to use |
|---|---|
| Clock already synced | The current time |
| Not synced, but GPS has a **fix** | GPS UTC. Without a fix, `gps.utc` may be wrong |
| Synced later, same power-on | Work back from uptime, as `captured_at()` in `cloud.c` does |
| Power lost before any sync | Unknown. Send `null`. **Never invent a time** |

**Getting the location:** decide it when the fall happens, not when the record is sent. The person may have moved by then.

| Situation at the time of the fall | Location to use |
|---|---|
| GPS is receiving and has a fix | Latitude and longitude, source `gps` |
| No fix, but Wi-Fi is connected and the weather lookup has succeeded on this connection | The place name from that lookup, source `wifi` |
| Neither | Source `none`, shown as "Unknown" |

The board already gets a place name from `wttr.in`: it is the first `|`-separated field that `fetch_weather()` in
`main/network.c` receives. Add a small function there to read it. It comes from the internet connection's public IP
address, so it is **approximate**: usually a town or city, and sometimes the wrong one. Always label it as approximate.

- Do not use Cloudflare's `request.cf` location. That request comes from EMQX, so it would give the location of EMQX's servers.
- Street-level Wi-Fi positioning is possible by sending nearby networks to a service such as Google's Geolocation API,
  but it needs another account and API key. Leave it out unless Omar asks for it.

Message format:

```json
{"id":"<32 hex>","t":1766650000000,"time_source":"ntp","peak_g":3.42,"offline":true,"location_source":"gps","lat":51.500700,"lon":-0.124600}
```

For `wifi`, send `place_hex` instead of `lat` and `lon`: the place name in lowercase hex, as the weather text is sent today.
For `none`, send neither.

EMQX needs no changes: the existing rule and permissions already cover `up/+`.

### 6.2 Store falls in the cloud

Add to `dashboard/schema.sql`:

```sql
CREATE TABLE IF NOT EXISTS falls (
  id TEXT PRIMARY KEY,
  t INTEGER,
  received_at INTEGER NOT NULL,
  time_source TEXT NOT NULL,
  peak_g REAL,
  offline INTEGER NOT NULL,
  location_source TEXT NOT NULL,
  lat REAL,
  lon REAL,
  place TEXT
);
CREATE INDEX IF NOT EXISTS falls_time ON falls (COALESCE(t, received_at) DESC);
```

In `dashboard/worker.js`, handle `up/fall` in `Board.ingest()`:

1. Return 400 if the ID is malformed. If only the time is invalid or in the future, store the fall with `t` as `NULL` rather than losing it. Likewise, store an invalid location as `none`.
2. Save with `INSERT OR IGNORE`, so a resend never creates a duplicate.
3. After the save succeeds, publish `fall-ack <id>` with the existing `publish()` helper. Do this for duplicates too, because the first reply may have been lost.
4. If the save fails, return 500 and send no reply. The board will try again.
5. Send new falls to open dashboards with `this.broadcast('fall', …)`.

Add `GET /api/falls`, newest first, 50 per page, with the total and the last-24-hours count.

**Traps:**

- Do not use `validSample()` for falls. It rejects anything over seven days old, which would lose falls from a long outage.
- Put `GET /api/falls` **after** the `signedIn` check but **before** the `Origin` check. Browsers normally send no `Origin` header on same-origin GET requests, so it would get a 403.
- Delete falls after 30 days in the existing hourly `scheduled()` job. Count from `received_at`, not `t`, so a fall sent after a long outage is not deleted as soon as it arrives. Keep the seven-day limit for `readings`.

### 6.3 Show the fall history

Add a full-width "Fall history" card in `dashboard/src/App.jsx`, below the board controls, using Carbon's table components.

- **Heading:** falls in the last 30 days, and falls in the last 24 hours.
- **Columns:** Detected (local date and time), Peak impact (g), Location, and Recorded (`Live`, or `Offline, received <time>`).
- **Location:** for GPS, the coordinates as a link to a map. For Wi-Fi, "Near <place> (approximate)". Otherwise "Unknown".
- **Unknown time:** show "Time unknown, received <time>".
- **States:** loading, "No falls recorded", and an error with a retry button. An error must never look like "no falls".
- **Updates:** handle the `fall` event in `useSensorStream.js`, and reload the list on `init` so nothing is missed after a reconnect.
- **Offline board:** the table must still work.

### 6.4 Make detection less sensitive

Raising the 2.5 g threshold alone would reduce false alarms, but it would still detect shaking, not falling.
Look for the sequence of a fall instead. These are **starting values to tune**, not proven ones:

| Stage | Starting value |
|---|---|
| 1. Free fall | Total acceleration below 0.6 g for at least 60 ms |
| 2. Impact | Above 3.0 g within 800 ms of the free fall |
| 3. Lying still | Starting 0.5 s after impact, 0.8–1.2 g for 2 s. Give up 5 s after impact |

- Sound the buzzer after stage 3, about 2.5 seconds after impact. Record the **impact** time as the fall time.
- Set the MPU6050 to ±8 g in `mpu6050.c`: `ACCEL_CONFIG` = `0x10` and `4096` LSB/g. Change **both**, or every reading will be wrong. At the current ±4 g, hard impacts are cut off.
- Put the logic in its own file as a plain function that takes acceleration and time, so it can be tested on your Mac without the board.
- Keep the button, the one-second re-arm delay, and the reset on sensor errors.
- Keep sending `shake_threshold_g` (now the impact threshold) and `shake_window_ms`, because the Worker and chart use them. Update the "Two peaks above…" text in `BoardControls.jsx`.

**The trade-off:** stricter detection misses more real falls. A slow slide from a chair may have no free fall, and
someone who keeps moving after a fall fails stage 3. Tell Omar what you see in testing and agree the final values together.

**To tune it:** add a temporary 100 Hz acceleration log over USB, because normal output is only 10 Hz. Record
walking, stairs, sitting down hard, lying down, jumping and handling the device, with it worn as intended. For falls, drop a weighted bag or
dummy wearing the device onto a mattress. **Do not have people fall on purpose.** Remove the log when finished.

### 6.5 Release order

1. **[Agent]** Add tests, then run `pnpm run check` in `dashboard/` and `idf.py build` in the root.
2. **[Agent, after asking]** Apply `schema.sql` again with the command from step 3.5. It leaves existing data alone.
3. **[Agent, after asking]** Deploy the Worker.
4. **[Agent, after asking]** Flash the board with `idf.py -p <port> -b 230400 flash`. **Do not erase it this time.**

The Worker goes first because the old one rejects fall messages.

### Acceptance tests

Automated, in `dashboard/test/`:

- [ ] The same fall sent twice gives one row and two acknowledgements
- [ ] A fall more than seven days old is saved
- [ ] A fall with no time is saved and listed
- [ ] A failed database write sends no acknowledgement
- [ ] Falls with GPS, Wi-Fi and no location are all saved and listed correctly
- [ ] The hourly job deletes falls received over 30 days ago and keeps newer ones, even if the fall itself is older
- [ ] `/api/falls` works when signed in without an `Origin` header, and returns 403 when signed out
- [ ] The detector fires on a fall sequence, but not on a single knock, shaking, or free fall without impact

On the real board:

- [ ] Online: a simulated fall appears in the table without a page refresh
- [ ] Wi-Fi off: two falls, then Wi-Fi on. Both appear once, marked Offline, with the correct times
- [ ] Wi-Fi off: a fall, then **power off and on**, then Wi-Fi on. The fall still appears
- [ ] Power on with no Wi-Fi or GPS fix, a fall, power off and on, then Wi-Fi on. It appears as "Time unknown"
- [ ] Location shows GPS coordinates with a fix, an approximate place on Wi-Fi without a fix, and "Unknown" with neither
- [ ] The dashboard's "Turn on" button does **not** add a fall
- [ ] The everyday movements in 6.4 cause no alarms
- [ ] The buzzer and button still work with no network

Finally, update README.md and AGENTS.md. Both still describe the two-peak detector.

---

## Costs and limits

- **EMQX free quota, per month:** 1 million rule actions, 1 GB of traffic and 1 million session minutes. An open dashboard
  uses about one action per second, so leaving it open all month would use about 2.6 million. **Close the tab when you are not using it.**
  With a spend limit of `0`, going over can stop messages, including falls. The buzzer still works.
- **Cloudflare:** the free plan covers the Worker, its Durable Object and D1, within daily limits.
- **Access:** the dashboard shows a person's falls and location. Keep it behind the login, with only the people who need it on the Allow list.

## Decisions already made

| Question | Omar's answer |
|---|---|
| How long should falls be kept? | 30 days |
| Is a delay of about 2.5 s before the buzzer acceptable? | Yes |
| Should the table show where a fall happened? | Yes: GPS, then approximate Wi-Fi location, then "Unknown" |

Email or phone alerts were not requested. Agree the final sensitivity values with Omar after testing.

Known limit: while the buzzer is sounding, further falls are not detected until it is silenced.

## Rules to keep

- Never commit `.env`, passwords, or firmware dumps (`*.bin`). Your fork is **public**.
- Push only to your own fork, never to Omar's repository.
- Do not deploy to Omar's Cloudflare account or reuse Omar's EMQX deployment.
- Do not rename `esp32-001`. It is built into the firmware, Worker, EMQX rules and tests.
- Put firmware configuration changes in `sdkconfig.defaults`, not `sdkconfig`.
