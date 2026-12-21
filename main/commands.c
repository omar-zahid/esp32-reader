#include <string.h>
#include "driver/uart.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "cloud.h"
#include "network.h"
#include "sensors.h"

static int nibble(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static bool decode(const char *hex, uint8_t *out, size_t capacity)
{
    size_t len = strlen(hex);
    if (len % 2 || len / 2 > capacity) return false;
    for (size_t i = 0; i < len; i += 2) {
        int high = nibble(hex[i]), low = nibble(hex[i + 1]);
        if (high < 0 || low < 0 || !(high || low)) return false;
        out[i / 2] = high * 16 + low;
    }
    return true;
}

static void dispatch(char *line)
{
    if (!strcmp(line, "buzzer on")) {
        alarm_command(true);
    } else if (!strcmp(line, "buzzer off")) {
        alarm_command(false);
    } else if (!strncmp(line, "mqtt pair ", 10)) {
        char *host = line + 10;
        char *hex = strchr(host, ' ');
        uint8_t password[97] = {0};
        if (hex) {
            *hex++ = '\0';
            if (decode(hex, password, sizeof(password) - 1)) cloud_pair(host, (char *)password);
        }
    } else if (!strcmp(line, "wifi scan")) {
        network_scan();
    } else if (!strcmp(line, "wifi forget")) {
        network_configure(NULL);
    } else if (!strncmp(line, "wifi connect ", 13)) {
        char *ssid = line + 13;
        char *password = strchr(ssid, ' ');
        if (!password || password == ssid) return;
        *password++ = '\0';
        network_credentials_t credentials = {0};
        if (strlen(password) >= 16 && decode(ssid, credentials.ssid, sizeof(credentials.ssid)) &&
            decode(password, credentials.password, sizeof(credentials.password) - 1)) {
            network_configure(&credentials);
        }
    }
}

static void command_task(void *arg)
{
    char line[336];
    size_t len = 0;
    uint8_t c;
    for (;;) {
        if (uart_read_bytes(UART_NUM_0, &c, 1, portMAX_DELAY) != 1) continue;
        if (c == '\r' || c == '\n') {
            if (len && len < sizeof(line)) {
                line[len] = '\0';
                dispatch(line);
            }
            memset(line, 0, sizeof(line));
            len = 0;
        } else if (!c || len >= sizeof(line) - 1) {
            len = sizeof(line); // Discard the entire malformed line up to the next delimiter.
        } else {
            line[len++] = c;
        }
    }
}

void commands_start(void)
{
    ESP_ERROR_CHECK(uart_driver_install(UART_NUM_0, 1024, 0, 0, NULL, 0));
    BaseType_t created = xTaskCreate(command_task, "command", 4096, NULL, 5, NULL);
    ESP_ERROR_CHECK(created == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}
