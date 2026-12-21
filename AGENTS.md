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
- Opening Wi-Fi settings or pressing Refresh sends `wifi scan` when the board advertises `can_scan`. The ESP32 returns up to 32 compatible access points as `wifi_scan` lines followed by `done`. Node keeps the strongest signal per SSID for the requesting clients only. Hidden networks can still be entered manually.
- The board syncs time via `pool.ntp.org` for TLS certificate verification, then fetches current conditions from `wttr.in` over HTTPS every 15 minutes, using public IP location, not GPS. The dashboard still requires USB.

## Dashboard (dashboard/)
- Node.js server + React UI (Carbon Design System, Carbon Charts), built with Vite, managed with pnpm.
- Run: `cd dashboard && pnpm install && pnpm start`, then open http://localhost:3000 (`PORT` and `SERIAL_PORT` env vars override the defaults).
- `server.js` reads the serial port with `stty` + `fs` (the `serialport` package stalled on Node 26) and streams samples to the page over server-sent events at `/events`.
- Stop the dashboard before `idf.py flash` or `idf.py monitor`; they cannot share the serial port.
- UI dev mode: `pnpm server` in one terminal and `pnpm dev` in another.

## Notes
- `backup/original-flash-4MB.bin` is a dump of the firmware that was on the board before this project; it may contain saved Wi-Fi credentials, so do not commit it.
