# sensor_reader (ESP32 DevKit V1, ESP-IDF v6.1.1)

## Environment
- Activate ESP-IDF first: `source ~/.espressif/tools/activate_idf_v6.1.1.sh`
- Board serial port: `/dev/cu.usbserial-0001` (CP2102), console at 115200 baud.

## Build / flash / monitor
- Build: `idf.py build`
- Flash: `idf.py -p /dev/cu.usbserial-0001 -b 230400 flash`
  - 460800 and 921600 baud gave corrupt transfers on this setup; 230400 works.
- Monitor: `idf.py -p /dev/cu.usbserial-0001 monitor` (needs a TTY; only one program can hold the port).
- Config changes go in `sdkconfig.defaults`; regenerate `sdkconfig` with `idf.py set-target esp32`.

## Wiring (see sensors.png; pins defined in main/sensors.h)
- MPU6050: SDA 21, SCL 22 (I2C address 0x68)
- DHT22: data on GPIO 4
- NEO-6M GPS: GPS TX -> GPIO 16, GPS RX -> GPIO 17, 9600 baud
- Button: GPIO 25 (to GND, internal pull-up); Buzzer: GPIO 27

## Output
- Firmware prints a sensor JSON line every 100 ms and a separate `network` JSON line roughly once a second. Ignore boot/log output.
- Motion sampling runs at 100 Hz with the MPU6050 at +/-4 g. `mpu6050.peak_g` is the maximum total acceleration since the previous report. Two peaks above 2.5 g, 80-600 ms apart with a dip below 1.8 g between them, latch GPIO 27 high. GPIO 25 or `buzzer off` silences it; motion re-arms one second after release/off. `buzzer on` is also accepted over UART0. Commands are newline terminated.
- Wi-Fi settings send `wifi connect <hex-ssid> <hex-password>` over local USB (lowercase hex, not encryption). Use 2.4 GHz WPA2/WPA3 Personal. After DHCP succeeds the board stores the login in unencrypted NVS under `reader`. `wifi forget` disconnects and removes that saved login. Never put real passwords in source, logs or chat.
- Browser setup uses Web Serial for `wifi scan`, Wi-Fi configuration and `mqtt pair <hostname> <hex-password>`. Never log pairing commands or commit credentials.
- The board syncs via Cloudflare, Google or pool.ntp.org for TLS verification, connects to MQTT port 8883 as `esp32-001` and fetches `wttr.in` conditions every 15 minutes using public IP location, not GPS. Existing sdkconfig files must set `CONFIG_LWIP_SNTP_MAX_SERVERS=3`.

## Dashboard (dashboard/)
- Cloudflare hosts React/Carbon, Access, the browser WebSocket relay and D1 history. EMQX forwards MQTT to `/api/mqtt` with a separate bearer token. The Worker uses the deployment publish API for live leases and buzzer commands. No local server.
- Use the ignored root `.env` for EMQX settings. Never print it. `pnpm run deploy` passes only the `secrets.required` keys in `wrangler.jsonc`, which must remain valid JSON for the deployment script.
- Run `cd dashboard && pnpm install --frozen-lockfile && pnpm run check` to build, dry-run Wrangler and test with Miniflare. See README.md for remote setup.
- Close the browser's USB setup panel before flashing. Normal dashboard use does not need the serial port.

## Notes
- `backup/original-flash-4MB.bin` is a dump of the firmware that was on the board before this project; it may contain saved Wi-Fi credentials, so do not commit it.

## WSL2
- Use the same activation command as above. The macOS `/dev/cu.*` path does not apply.
- For USB passthrough, install `dorssel.usbipd-win` with Windows `winget`. Close any Windows serial client, then run `usbipd list` and `usbipd bind --busid <BUSID>` for the CP210x in elevated PowerShell. Binding is normally needed only once.
- With WSL running, use `usbipd attach --wsl --busid <BUSID>` in PowerShell after plugging in the board. Check `ls -l /dev/ttyUSB*` in WSL and use the actual port, e.g. `idf.py -p /dev/ttyUSB0 -b 230400 flash monitor`.
- On Ubuntu 20.04 without systemd, run `sudo service udev start` before attaching so the CP210x driver loads and the port is assigned to `dialout`. If already attached and the port is missing, run `sudo modprobe cp210x`. For a root-only port, run `sudo udevadm trigger --action=add --subsystem-match=tty --sysname-match=ttyUSB0`.
- To return the port to Windows for browser Web Serial, exit the monitor with Ctrl+] and run `usbipd detach --busid <BUSID>` in PowerShell.
