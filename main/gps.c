#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sensors.h"
#include "driver/uart.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define GPS_UART          UART_NUM_2
#define GPS_BAUD          9600
#define STALE_AFTER_US    3000000
#define MAX_FIELDS        20

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static gps_reading_t state;
static int64_t last_sentence_us = -STALE_AFTER_US;
static int gsv_best_snr_db;

static bool checksum_ok(const char *line)
{
    uint8_t sum = 0;
    const char *p = line + 1;
    while (*p && *p != '*') {
        sum ^= *p++;
    }
    return *p == '*' && strtol(p + 1, NULL, 16) == sum;
}

static double to_degrees(const char *ddmm, const char *hemisphere)
{
    double raw = atof(ddmm);
    int deg = (int)(raw / 100);
    double value = deg + (raw - deg * 100) / 60.0;
    return *hemisphere == 'S' || *hemisphere == 'W' ? -value : value;
}

static void parse(char *line)
{
    if (!checksum_ok(line)) {
        return;
    }
    *strchr(line, '*') = '\0';

    char *f[MAX_FIELDS];
    int n = 0;
    for (char *p = line; p && n < MAX_FIELDS;) {
        f[n++] = p;
        p = strchr(p, ',');
        if (p) {
            *p++ = '\0';
        }
    }

    gps_reading_t s = state;
    const char *type = strlen(f[0]) >= 6 ? f[0] + 3 : "";
    if (!strcmp(type, "GGA") && n >= 10) {
        s.fix = atoi(f[6]) > 0;
        s.sats = atoi(f[7]);
        if (s.fix) {
            s.lat = to_degrees(f[2], f[3]);
            s.lon = to_degrees(f[4], f[5]);
            s.alt_m = atof(f[9]);
        }
    } else if (!strcmp(type, "RMC") && n >= 10) {
        if (*f[2] == 'A') {
            s.speed_kmh = atof(f[7]) * 1.852f;
        }
        if (strlen(f[1]) >= 6 && strlen(f[9]) == 6) {
            snprintf(s.utc, sizeof(s.utc), "20%.2s-%.2s-%.2sT%.2s:%.2s:%.2sZ",
                     f[9] + 4, f[9] + 2, f[9], f[1], f[1] + 2, f[1] + 4);
        }
    } else if (!strcmp(type, "GSV") && n >= 4) {
        if (atoi(f[2]) == 1) {
            gsv_best_snr_db = 0;
        }
        for (int i = 7; i < n; i += 4) {
            int snr = atoi(f[i]);
            if (snr > gsv_best_snr_db) {
                gsv_best_snr_db = snr;
            }
        }
        if (atoi(f[2]) == atoi(f[1])) {
            s.sats_in_view = atoi(f[3]);
            s.best_snr_db = gsv_best_snr_db;
        }
    }

    portENTER_CRITICAL(&mux);
    state = s;
    last_sentence_us = esp_timer_get_time();
    portEXIT_CRITICAL(&mux);
}

static void gps_task(void *arg)
{
    char line[128];
    size_t len = 0;
    uint8_t c;
    for (;;) {
        if (uart_read_bytes(GPS_UART, &c, 1, portMAX_DELAY) != 1) {
            continue;
        }
        if (c == '$') {
            line[0] = c;
            len = 1;
        } else if (c == '\r' || c == '\n') {
            if (len) {
                line[len] = '\0';
                parse(line);
            }
            len = 0;
        } else if (len && len < sizeof(line) - 1) {
            line[len++] = c;
        } else {
            len = 0;
        }
    }
}

void gps_init(void)
{
    uart_config_t cfg = {
        .baud_rate = GPS_BAUD,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
    };
    ESP_ERROR_CHECK(uart_driver_install(GPS_UART, 1024, 0, 0, NULL, 0));
    ESP_ERROR_CHECK(uart_param_config(GPS_UART, &cfg));
    ESP_ERROR_CHECK(uart_set_pin(GPS_UART, PIN_UART_TX_TO_GPS_RX, PIN_UART_RX_FROM_GPS_TX,
                                 UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE));
    xTaskCreate(gps_task, "gps", 4096, NULL, 5, NULL);
}

void gps_read(gps_reading_t *out)
{
    portENTER_CRITICAL(&mux);
    *out = state;
    out->receiving = esp_timer_get_time() - last_sentence_us < STALE_AFTER_US;
    portEXIT_CRITICAL(&mux);
    out->fix = out->fix && out->receiving;
}
