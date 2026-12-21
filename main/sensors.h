#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

#define PIN_I2C_SDA              21
#define PIN_I2C_SCL              22
#define PIN_DHT22                4
#define PIN_UART_RX_FROM_GPS_TX  16
#define PIN_UART_TX_TO_GPS_RX    17
#define PIN_BUTTON               25
#define PIN_BUZZER               27
#define SHAKE_THRESHOLD_G        2.5f
#define SHAKE_WINDOW_MS          600

typedef struct {
    float accel_g[3];
    float gyro_dps[3];
    float temp_c;
} mpu6050_reading_t;

esp_err_t mpu6050_init(void);
esp_err_t mpu6050_read(mpu6050_reading_t *out);

typedef struct {
    float temp_c;
    float humidity_pct;
} dht22_reading_t;

void dht22_init(void);
esp_err_t dht22_read(dht22_reading_t *out);

typedef struct {
    bool receiving;
    bool fix;
    int sats;
    int sats_in_view;
    int best_snr_db;
    double lat;
    double lon;
    float alt_m;
    float speed_kmh;
    char utc[21];
} gps_reading_t;

void gps_init(void);
void gps_read(gps_reading_t *out);

typedef struct {
    bool mpu_ok;
    mpu6050_reading_t mpu;
    float peak_g;
    bool button_pressed;
    bool buzzer_on;
} alarm_snapshot_t;

void alarm_start(void);
bool alarm_command(bool on);
void alarm_snapshot(alarm_snapshot_t *out);
void commands_start(void);
