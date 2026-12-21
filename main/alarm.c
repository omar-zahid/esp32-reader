#include <math.h>
#include "sensors.h"
#include "driver/gpio.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define SAMPLE_INTERVAL_MS  10
#define SENSOR_RETRY_MS     500
#define REARM_DELAY_US      1000000
#define MIN_PEAK_GAP_MS     80
#define PEAK_RELEASE_G      1.8f

static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static alarm_snapshot_t state;
static int64_t rearm_at_us;
static int64_t first_peak_us;
static bool in_peak;

// A sustained force or a ringing impact is not two separate shakes.
static bool shake_detected(float g, int64_t now_us)
{
    if (g < PEAK_RELEASE_G) in_peak = false;
    if (in_peak || g <= SHAKE_THRESHOLD_G) return false;
    in_peak = true;
    int64_t gap_us = now_us - first_peak_us;
    if (!first_peak_us || gap_us > SHAKE_WINDOW_MS * 1000) {
        first_peak_us = now_us;
        return false;
    }
    return gap_us >= MIN_PEAK_GAP_MS * 1000;
}

// All GPIO changes and their reported state share the same lock.
static void set_buzzer_locked(bool on)
{
    gpio_set_level(PIN_BUZZER, on);
    state.buzzer_on = on;
    first_peak_us = 0;
    in_peak = false;
    if (!on) {
        rearm_at_us = esp_timer_get_time() + REARM_DELAY_US;
    }
}

bool alarm_command(bool on)
{
    portENTER_CRITICAL(&mux);
    set_buzzer_locked(on && gpio_get_level(PIN_BUTTON));
    bool applied = state.buzzer_on;
    portEXIT_CRITICAL(&mux);
    return applied;
}

static void motion_task(void *arg)
{
    int64_t retry_at_us = 0;
    TickType_t wake = xTaskGetTickCount();
    for (;;) {
        mpu6050_reading_t reading;
        bool ok = false;
        if (esp_timer_get_time() >= retry_at_us) {
            ok = mpu6050_read(&reading) == ESP_OK;
            if (!ok) {
                retry_at_us = esp_timer_get_time() + SENSOR_RETRY_MS * 1000;
            }
            // Don't replay missed ticks after a slow probe or sensor reset.
            if (xTaskGetTickCount() - wake >= pdMS_TO_TICKS(SAMPLE_INTERVAL_MS)) {
                wake = xTaskGetTickCount();
            }
        }
        const float *a = reading.accel_g;
        float total_g = ok ? sqrtf(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]) : 0;
        bool pressed = gpio_get_level(PIN_BUTTON) == 0;

        portENTER_CRITICAL(&mux);
        state.mpu_ok = ok;
        if (ok) {
            state.mpu = reading;
            state.peak_g = fmaxf(state.peak_g, total_g);
        }
        state.button_pressed |= pressed;
        if (pressed) {
            set_buzzer_locked(false);
        } else if (!ok) {
            first_peak_us = 0;
            in_peak = false;
        } else if (!state.buzzer_on) {
            int64_t now_us = esp_timer_get_time();
            if (now_us >= rearm_at_us && shake_detected(total_g, now_us)) {
                set_buzzer_locked(true);
            }
        }
        portEXIT_CRITICAL(&mux);
        vTaskDelayUntil(&wake, pdMS_TO_TICKS(SAMPLE_INTERVAL_MS));
    }
}

void alarm_start(void)
{
    gpio_config_t button_cfg = {
        .pin_bit_mask = 1ULL << PIN_BUTTON,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button_cfg));
    gpio_config_t buzzer_cfg = {
        .pin_bit_mask = 1ULL << PIN_BUZZER,
        .mode = GPIO_MODE_OUTPUT,
    };
    ESP_ERROR_CHECK(gpio_config(&buzzer_cfg));
    ESP_ERROR_CHECK(gpio_set_level(PIN_BUZZER, 0));

    BaseType_t created = xTaskCreatePinnedToCore(motion_task, "motion", 4096, NULL, 6, NULL, 1);
    ESP_ERROR_CHECK(created == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}

void alarm_snapshot(alarm_snapshot_t *out)
{
    portENTER_CRITICAL(&mux);
    *out = state;
    state.peak_g = 0;
    state.button_pressed = false;
    portEXIT_CRITICAL(&mux);
}
