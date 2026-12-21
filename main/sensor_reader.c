#include <math.h>
#include <stdio.h>
#include "cloud.h"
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
    cloud_start();
    commands_start();

    alarm_snapshot_t alarm;
    dht22_reading_t dht = {0};
    gps_reading_t gps;
    int64_t dht_tried_ms = 0, dht_good_ms = -DHT22_STALE_MS;
    int64_t next_network_ms = 0;
    float cloud_peak = 0;
    bool last_button = false, last_buzzer = false;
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

        // Keep the largest impact between idle uploads, and send edges immediately.
        cloud_peak = fmaxf(cloud_peak, alarm.peak_g);
        bool state_changed = alarm.button_pressed != last_button || alarm.buzzer_on != last_buzzer;
        char motion[180] = "null", ambient[80] = "null", position[240] = "null", message[700];
        if (alarm.mpu_ok) {
            const mpu6050_reading_t *mpu = &alarm.mpu;
            snprintf(motion, sizeof(motion),
                     "{\"accel_g\":[%.3f,%.3f,%.3f],\"peak_g\":%.3f,\"gyro_dps\":[%.2f,%.2f,%.2f],\"temp_c\":%.1f}",
                     mpu->accel_g[0], mpu->accel_g[1], mpu->accel_g[2], alarm.peak_g,
                     mpu->gyro_dps[0], mpu->gyro_dps[1], mpu->gyro_dps[2], mpu->temp_c);
        }
        if (now_ms - dht_good_ms < DHT22_STALE_MS) {
            snprintf(ambient, sizeof(ambient), "{\"temp_c\":%.1f,\"humidity_pct\":%.1f}", dht.temp_c, dht.humidity_pct);
        }
        if (gps.receiving && !gps.fix) {
            snprintf(position, sizeof(position), "{\"fix\":false,\"sats\":%d,\"sats_in_view\":%d,\"best_snr_db\":%d,\"utc\":\"%s\"}",
                     gps.sats, gps.sats_in_view, gps.best_snr_db, gps.utc);
        } else if (gps.receiving) {
            snprintf(position, sizeof(position),
                     "{\"fix\":true,\"sats\":%d,\"sats_in_view\":%d,\"best_snr_db\":%d,\"utc\":\"%s\",\"lat\":%.6f,\"lon\":%.6f,\"alt_m\":%.1f,\"speed_kmh\":%.1f}",
                     gps.sats, gps.sats_in_view, gps.best_snr_db, gps.utc, gps.lat, gps.lon, gps.alt_m, gps.speed_kmh);
        }
        snprintf(message, sizeof(message),
                 "{\"ms\":%lld,\"mpu6050\":%s,\"dht22\":%s,\"gps\":%s,\"interval_peak_g\":%.3f,"
                 "\"button_pressed\":%s,\"buzzer_on\":%s,\"shake_threshold_g\":%.1f,\"shake_window_ms\":%d}",
                 now_ms, motion, ambient, position, cloud_peak, alarm.button_pressed ? "true" : "false",
                 alarm.buzzer_on ? "true" : "false", SHAKE_THRESHOLD_G, SHAKE_WINDOW_MS);
        puts(message);
        if (cloud_publish_sample(now_ms, message, motion, ambient, position, cloud_peak,
                                 alarm.button_pressed, alarm.buzzer_on, state_changed)) {
            cloud_peak = 0;
        }
        last_button = alarm.button_pressed;
        last_buzzer = alarm.buzzer_on;

        if (now_ms >= next_network_ms) {
            network_report();
            next_network_ms = now_ms + 1000;
        } else {
            network_report_scan();
        }
        vTaskDelayUntil(&wake, pdMS_TO_TICKS(REPORT_INTERVAL_MS));
    }
}
