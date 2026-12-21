#include <stdio.h>
#include "sensors.h"
#include "network.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define REPORT_INTERVAL_MS  100
#define DHT22_INTERVAL_MS   2500
#define DHT22_STALE_MS      10000

void app_main(void)
{
    mpu6050_init();
    dht22_init();
    gps_init();
    alarm_start();
    network_start();
    commands_start();

    alarm_snapshot_t alarm;
    dht22_reading_t dht = {0};
    gps_reading_t gps;
    int64_t dht_tried_ms = 0, dht_good_ms = -DHT22_STALE_MS;
    int64_t next_network_ms = 0;
    TickType_t wake = xTaskGetTickCount();

    for (;;) {
        int64_t now_ms = esp_timer_get_time() / 1000;
        if (now_ms - dht_tried_ms >= DHT22_INTERVAL_MS) {
            dht_tried_ms = now_ms;
            if (dht22_read(&dht) == ESP_OK) {
                dht_good_ms = now_ms;
            }
        }
        gps_read(&gps);
        alarm_snapshot(&alarm);

        printf("{\"ms\":%lld,\"mpu6050\":", now_ms);
        if (alarm.mpu_ok) {
            const mpu6050_reading_t *mpu = &alarm.mpu;
            printf("{\"accel_g\":[%.3f,%.3f,%.3f],\"peak_g\":%.3f,\"gyro_dps\":[%.2f,%.2f,%.2f],\"temp_c\":%.1f}",
                   mpu->accel_g[0], mpu->accel_g[1], mpu->accel_g[2], alarm.peak_g,
                   mpu->gyro_dps[0], mpu->gyro_dps[1], mpu->gyro_dps[2], mpu->temp_c);
        } else {
            printf("null");
        }
        printf(",\"dht22\":");
        if (now_ms - dht_good_ms < DHT22_STALE_MS) {
            printf("{\"temp_c\":%.1f,\"humidity_pct\":%.1f}", dht.temp_c, dht.humidity_pct);
        } else {
            printf("null");
        }
        printf(",\"gps\":");
        if (!gps.receiving) {
            printf("null");
        } else if (!gps.fix) {
            printf("{\"fix\":false,\"sats\":%d,\"sats_in_view\":%d,\"best_snr_db\":%d,\"utc\":\"%s\"}",
                   gps.sats, gps.sats_in_view, gps.best_snr_db, gps.utc);
        } else {
            printf("{\"fix\":true,\"sats\":%d,\"sats_in_view\":%d,\"best_snr_db\":%d,\"utc\":\"%s\",\"lat\":%.6f,\"lon\":%.6f,\"alt_m\":%.1f,\"speed_kmh\":%.1f}",
                   gps.sats, gps.sats_in_view, gps.best_snr_db, gps.utc, gps.lat, gps.lon, gps.alt_m, gps.speed_kmh);
        }
        printf(",\"button_pressed\":%s,\"buzzer_on\":%s,\"shake_threshold_g\":%.1f,\"shake_window_ms\":%d}\n",
               alarm.button_pressed ? "true" : "false", alarm.buzzer_on ? "true" : "false",
               SHAKE_THRESHOLD_G, SHAKE_WINDOW_MS);

        if (now_ms >= next_network_ms) {
            network_report();
            next_network_ms = now_ms + 1000;
        } else {
            network_report_scan();
        }
        vTaskDelayUntil(&wake, pdMS_TO_TICKS(REPORT_INTERVAL_MS));
    }
}
