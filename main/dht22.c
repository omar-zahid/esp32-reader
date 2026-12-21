#include "sensors.h"
#include "driver/gpio.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"

#define PULSE_TIMEOUT_US 300

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;

void dht22_init(void)
{
    gpio_config_t cfg = {
        .pin_bit_mask = 1ULL << PIN_DHT22,
        .mode = GPIO_MODE_INPUT_OUTPUT_OD,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    gpio_config(&cfg);
    gpio_set_level(PIN_DHT22, 1);
}

static int pulse_us(int level)
{
    int64_t start = esp_timer_get_time();
    while (gpio_get_level(PIN_DHT22) == level) {
        if (esp_timer_get_time() - start > PULSE_TIMEOUT_US) {
            return -1;
        }
    }
    return (int)(esp_timer_get_time() - start);
}

esp_err_t dht22_read(dht22_reading_t *out)
{
    uint8_t d[5] = {0};

    gpio_set_level(PIN_DHT22, 0);
    esp_rom_delay_us(2000);

    portENTER_CRITICAL(&mux);
    gpio_set_level(PIN_DHT22, 1);
    esp_rom_delay_us(10);
    bool ok = pulse_us(1) >= 0 && pulse_us(0) >= 0 && pulse_us(1) >= 0;
    for (int i = 0; ok && i < 40; i++) {
        int low = pulse_us(0), high = pulse_us(1);
        ok = low >= 0 && high >= 0;
        d[i / 8] = d[i / 8] << 1 | (high > low);
    }
    portEXIT_CRITICAL(&mux);

    if (!ok) {
        return ESP_ERR_TIMEOUT;
    }
    if (((d[0] + d[1] + d[2] + d[3]) & 0xFF) != d[4]) {
        return ESP_ERR_INVALID_CRC;
    }
    int t = (d[2] & 0x7F) << 8 | d[3];
    out->humidity_pct = (d[0] << 8 | d[1]) / 10.0f;
    out->temp_c = (d[2] & 0x80 ? -t : t) / 10.0f;
    return ESP_OK;
}
