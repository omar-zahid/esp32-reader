#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "cloud.h"
#include "esp_crt_bundle.h"
#include "esp_timer.h"
#include "esp_websocket_client.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "network.h"
#include "nvs.h"
#include "sensors.h"

#define WRITE_TIMEOUT_MS 10000
#define SLOW_WRITE_MS     200
#define IDLE_INTERVAL_MS  15000

typedef struct {
    char host[128];
    char token[65];
} pairing_t;

typedef struct {
    char text[896];
} frame_t;

static QueueHandle_t pairing_queue, outbox;
static atomic_bool online, live, writing;
static atomic_uint ramp_start_ms;
static _Atomic(const char *) status = "not paired";

const char *cloud_status(void)
{
    return atomic_load(&status);
}

bool cloud_live(void)
{
    return atomic_load(&live);
}

static uint32_t uptime_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static bool enqueue(const char *json, bool ack)
{
    if (!online || strlen(json) >= sizeof(frame_t)) return false;
    frame_t frame;
    strcpy(frame.text, json);
    if (ack) return xQueueSendToFront(outbox, &frame, 0) == pdTRUE;
    if (uxQueueSpacesAvailable(outbox) <= 1) return false; // Reserve room for a command reply.
    return xQueueSend(outbox, &frame, 0) == pdTRUE;
}

// One producer (the sensor loop). Keep sampling during congestion rather than
// queuing old readings. Button and buzzer transitions bypass the rate limit.
bool cloud_publish_sample(const char *json, bool state_changed)
{
    static uint32_t last_sample_ms;
    uint32_t now = uptime_ms();
    uint32_t ramp = now - atomic_load(&ramp_start_ms);
    if (!online) {
        last_sample_ms = now - IDLE_INTERVAL_MS;
        return false;
    }
    uint32_t interval = IDLE_INTERVAL_MS;
    if (live) {
        interval = ramp < 10000 ? 500 : ramp < 20000 ? 200 : 100;
    }
    if (!state_changed && (writing || now - last_sample_ms < interval || uxQueueMessagesWaiting(outbox))) {
        return false;
    }
    if (!enqueue(json, false)) return false;
    last_sample_ms = now;
    return true;
}

void cloud_publish_network(const char *json)
{
    if (live && !writing && uxQueueMessagesWaiting(outbox) <= 1) enqueue(json, false);
}

static void receive(const esp_websocket_event_data_t *data)
{
    char text[96];
    if (data->op_code != 1 || !data->fin || data->payload_offset != 0 ||
        data->data_len != data->payload_len || data->data_len <= 0 || data->data_len >= sizeof(text)) return;
    memcpy(text, data->data_ptr, data->data_len);
    text[data->data_len] = '\0';
    if (!strcmp(text, "stream live") || !strcmp(text, "stream idle")) {
        bool requested = !strcmp(text, "stream live");
        if (requested && !live) ramp_start_ms = uptime_ms();
        live = requested;
        status = "connected";
        return;
    }

    // The only remote actuator is the buzzer. USB provisioning is never
    // dispatched from this socket. Reject delayed commands after reconnects.
    if (strncmp(text, "buzzer ", 7)) return;
    char *id = text + 7;
    if (strspn(id, "0123456789abcdef-") != 36 || id[36] != ' ') return;
    id[36] = '\0';
    char *action;
    int64_t expires = strtoll(id + 37, &action, 10);
    int64_t now = time(NULL);
    if (expires < now || expires > now + 5 || (strcmp(action, " on") && strcmp(action, " off"))) return;
    bool on = alarm_command(!strcmp(action, " on"));
    char ack[80];
    snprintf(ack, sizeof(ack), "{\"ack\":\"%.36s\",\"on\":%s}", id, on ? "true" : "false");
    enqueue(ack, true);
}

static void on_socket(void *arg, esp_event_base_t base, int32_t event, void *payload)
{
    if (event == WEBSOCKET_EVENT_CONNECTED) {
        xQueueReset(outbox);
        online = true;
        // Confirm the return path with the relay's first stream instruction.
        status = "waiting for stream mode";
    } else if (event == WEBSOCKET_EVENT_DISCONNECTED || event == WEBSOCKET_EVENT_CLOSED) {
        online = false;
        live = false;
        status = "reconnecting";
    } else if (event == WEBSOCKET_EVENT_DATA) {
        receive(payload);
    }
}

static esp_websocket_client_handle_t connect_cloud(const pairing_t *pair)
{
    char uri[160], headers[100];
    snprintf(uri, sizeof(uri), "wss://%s/ws/device", pair->host);
    snprintf(headers, sizeof(headers), "Authorization: Bearer %s\r\n", pair->token);
    esp_websocket_client_config_t cfg = {
        .uri = uri,
        .headers = headers,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .enable_close_reconnect = true,
        .reconnect_timeout_ms = 5000,
        .network_timeout_ms = 10000,
        .task_stack = 8192,
    };
    esp_websocket_client_handle_t client = esp_websocket_client_init(&cfg);
    if (!client) return NULL;
    if (esp_websocket_register_events(client, WEBSOCKET_EVENT_ANY, on_socket, NULL) != ESP_OK ||
        esp_websocket_client_start(client) != ESP_OK) {
        esp_websocket_client_destroy(client);
        return NULL;
    }
    return client;
}

static void cloud_task(void *arg)
{
    pairing_t pair = {0};
    esp_websocket_client_handle_t client = NULL;
    frame_t frame;
    for (;;) {
        if (xQueueReceive(pairing_queue, &pair, pair.host[0] ? 0 : portMAX_DELAY)) {
            if (client) esp_websocket_client_destroy(client);
            client = NULL;
            online = false;
            live = false;
            status = "waiting for Wi-Fi and clock";
        }
        if (!client) {
            if (network_connected() && time(NULL) >= 1704067200) {
                status = "connecting";
                client = connect_cloud(&pair);
            }
            if (!client) vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }
        if (xQueueReceive(outbox, &frame, pdMS_TO_TICKS(500)) && online) {
            // ESP-WebSocket aborts the connection on a write timeout. Allow
            // TCP retransmissions (initial RTO 1.5 s) before giving up.
            writing = true;
            uint32_t start = uptime_ms();
            int len = strlen(frame.text);
            int sent = esp_websocket_client_send_text(client, frame.text, len, pdMS_TO_TICKS(WRITE_TIMEOUT_MS));
            uint32_t end = uptime_ms();
            if (sent != len || end - start >= SLOW_WRITE_MS) ramp_start_ms = end;
            writing = false;
        }
    }
}

void cloud_pair(const char *host, const char *token)
{
    pairing_t pair = {0};
    if (!host[0] || strlen(host) >= sizeof(pair.host) ||
        strspn(host, "abcdefghijklmnopqrstuvwxyz0123456789.-") != strlen(host) ||
        strlen(token) != 64 || strspn(token, "0123456789abcdef") != 64) return;
    strcpy(pair.host, host);
    strcpy(pair.token, token);
    nvs_handle_t store;
    esp_err_t err = nvs_open("reader", NVS_READWRITE, &store);
    if (err == ESP_OK) {
        err = nvs_set_blob(store, "cloud", &pair, sizeof(pair));
        if (err == ESP_OK) err = nvs_commit(store);
        nvs_close(store);
    }
    if (err == ESP_OK) xQueueOverwrite(pairing_queue, &pair);
    else status = "could not save pairing";
}

void cloud_start(void)
{
    pairing_queue = xQueueCreate(1, sizeof(pairing_t));
    outbox = xQueueCreate(4, sizeof(frame_t));
    ESP_ERROR_CHECK(pairing_queue && outbox ? ESP_OK : ESP_ERR_NO_MEM);
    nvs_handle_t store;
    if (nvs_open("reader", NVS_READONLY, &store) == ESP_OK) {
        pairing_t pair;
        size_t len = sizeof(pair);
        if (nvs_get_blob(store, "cloud", &pair, &len) == ESP_OK && len == sizeof(pair)
            && !pair.host[127] && !pair.token[64]) xQueueOverwrite(pairing_queue, &pair);
        nvs_close(store);
    }
    BaseType_t created = xTaskCreate(cloud_task, "cloud", 6144, NULL, 3, NULL);
    ESP_ERROR_CHECK(created == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}
