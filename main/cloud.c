#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include "cloud.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "mqtt_client.h"
#include "network.h"
#include "nvs.h"
#include "sensors.h"

#define DEVICE "esp32-001"
#define ROOT "devices/" DEVICE
#define COMMANDS ROOT "/commands"
#define UP ROOT "/up/"
#define BATCH_SIZE 10
#define IDLE_MS 15000
#define EVENT_CAPACITY 8

typedef struct {
    char host[128];
    char password[97];
} pairing_t;

typedef struct {
    int64_t ms;
    char text[700];
} edge_t;

typedef struct {
    int64_t ms;
    char text[4096];
} batch_t;

static QueueHandle_t pairing_queue, events, telemetry;
static atomic_bool online;
static atomic_bool paired;
static atomic_uint reconnect_at, subscribe_deadline;
static atomic_uint live_until;
static _Atomic(const char *) status = "not paired";
static char network_json[896];

const char *cloud_status(void)
{
    return atomic_load(&status);
}

bool cloud_live(void)
{
    return online && time(NULL) < atomic_load(&live_until);
}

bool cloud_recovering(void)
{
    return paired && !online;
}

static int64_t uptime_ms(void)
{
    return esp_timer_get_time() / 1000;
}

// Translate monotonic sample times after SNTP, including edges queued before sync.
static int64_t captured_at(int64_t ms)
{
    struct timeval now;
    gettimeofday(&now, NULL);
    return (int64_t)now.tv_sec * 1000 + now.tv_usec / 1000 - (uptime_ms() - ms);
}

void cloud_publish_network(const char *json)
{
    if (cloud_live() && strlen(json) < sizeof(network_json)) strcpy(network_json, json);
}

// Only the sensor task assembles batches. No MQTT or flash I/O in this path.
bool cloud_publish_sample(int64_t ms, const char *json, const char *motion,
                          const char *ambient, const char *position, float peak,
                          bool button, bool buzzer, bool state_changed)
{
    static batch_t batch;
    static size_t used;
    static unsigned count;
    static int64_t next_idle, next_network;
    if (state_changed) {
        edge_t event;
        if (!uxQueueSpacesAvailable(events)) {
            // A long outage must not leave the newest alarm state behind.
            xQueueReceive(events, &event, 0);
        }
        event.ms = ms;
        snprintf(event.text, sizeof(event.text), "%s", json);
        xQueueSend(events, &event, 0);
    }
    bool live = cloud_live();
    if (!online || !live || ms - batch.ms > 500) count = used = 0;
    if (!online) {
        next_idle = 0;
        return false;
    }
    if (!live && ms < next_idle) return false;
    if (!count) {
        strcpy(batch.text, "{\"rows\":[");
        used = strlen(batch.text);
    }
    batch.ms = ms;
    int len = snprintf(batch.text + used, sizeof(batch.text) - used,
                       "%s[%lld,%lld,%s,%.3f,%d,%d]", count ? "," : "",
                       captured_at(ms), ms, motion, peak, button, buzzer);
    if (len < 0 || len >= sizeof(batch.text) - used) {
        count = 0;
        return false;
    }
    used += len;
    count++;
    if (live && count < BATCH_SIZE) return true;
    bool report = live && network_json[0] && ms >= next_network;
    len = snprintf(batch.text + used, sizeof(batch.text) - used,
                   "],\"dht22\":%s,\"gps\":%s,\"shake_threshold_g\":%.1f,\"shake_window_ms\":%d%s%s}",
                   ambient, position, SHAKE_THRESHOLD_G, SHAKE_WINDOW_MS,
                   report ? ",\"info\":" : "", report ? network_json : "");
    count = 0;
    if (len < 0 || len >= sizeof(batch.text) - used) return false;
    xQueueOverwrite(telemetry, &batch);
    if (report) next_network = ms + 5000;
    next_idle = ms + IDLE_MS;
    return true;
}

static void receive(esp_mqtt_event_handle_t event)
{
    char text[96];
    if (event->retain || event->current_data_offset || event->data_len != event->total_data_len ||
        event->data_len <= 0 || event->data_len >= sizeof(text) ||
        event->topic_len != sizeof(COMMANDS) - 1 || memcmp(event->topic, COMMANDS, sizeof(COMMANDS) - 1) ||
        memchr(event->data, '\0', event->data_len)) return;
    memcpy(text, event->data, event->data_len);
    text[event->data_len] = '\0';
    int64_t now = time(NULL);
    char *end;
    if (!strncmp(text, "live ", 5)) {
        int64_t until = strtoll(text + 5, &end, 10);
        if (!*end && until > now && until <= now + 40 && until > live_until) live_until = until;
        return;
    }
    if (strncmp(text, "buzzer ", 7)) return;
    char *id = text + 7;
    if (strspn(id, "0123456789abcdef-") != 36 || id[36] != ' ') return;
    id[36] = '\0';
    int64_t expires = strtoll(id + 37, &end, 10);
    if (expires < now || expires > now + 5 || (strcmp(end, " on") && strcmp(end, " off"))) return;

    // A QoS 1 redelivery must not turn a silenced buzzer back on.
    static struct { char id[37]; bool on; } replies[8];
    static unsigned cursor;
    unsigned i = 0;
    while (i < 8 && strcmp(replies[i].id, id)) i++;
    if (i == 8) {
        i = cursor++ % 8;
        strcpy(replies[i].id, id);
        replies[i].on = alarm_command(!strcmp(end, " on"));
    }
    char ack[80];
    snprintf(ack, sizeof(ack), "{\"ack\":\"%.36s\",\"on\":%s}", id, replies[i].on ? "true" : "false");
    esp_mqtt_client_enqueue(event->client, UP "ack", ack, 0, 1, false, true);
}

static void on_mqtt(void *arg, esp_event_base_t base, int32_t id, void *payload)
{
    static unsigned disconnects;
    static unsigned retry_s = 2;
    esp_mqtt_event_handle_t event = payload;
    switch (id) {
    case MQTT_EVENT_BEFORE_CONNECT:
        status = "connecting";
        break;
    case MQTT_EVENT_ERROR: {
        const esp_mqtt_error_codes_t *err = event->error_handle;
        if (err) ESP_LOGW("cloud", "MQTT error type=%d tls=%d stack=%d socket=%d broker=%d",
                          err->error_type, err->esp_tls_last_esp_err, err->esp_tls_stack_err,
                          err->esp_transport_sock_errno, err->connect_return_code);
        break;
    }
    case MQTT_EVENT_CONNECTED:
        subscribe_deadline = uptime_ms() / 1000 + 15;
        status = "subscribing";
        if (esp_mqtt_client_subscribe_single(event->client, COMMANDS, 1) < 0) status = "subscribe failed";
        break;
    case MQTT_EVENT_SUBSCRIBED:
        if (event->data_len != 1 || (uint8_t)event->data[0] > 1) {
            status = "subscribe denied";
            break;
        }
        esp_mqtt_client_enqueue(event->client, UP "status", "{\"online\":true}", 0, 1, false, true);
        status = "connected";
        subscribe_deadline = 0;
        retry_s = 2;
        online = true;
        ESP_LOGI("cloud", "Subscribed after %u disconnects", disconnects);
        break;
    case MQTT_EVENT_DISCONNECTED:
        online = false;
        live_until = 0;
        status = "reconnecting";
        subscribe_deadline = 0;
        disconnects++;
        ESP_LOGW("cloud", "MQTT disconnected (%u), Wi-Fi up=%d retry=%us",
                 disconnects, network_connected(), retry_s);
        reconnect_at = uptime_ms() / 1000 + retry_s;
        retry_s = retry_s < 8 ? retry_s * 2 : 15;
        break;
    case MQTT_EVENT_DATA:
        if (online) receive(event);
        break;
    }
}

static esp_mqtt_client_handle_t connect_cloud(const pairing_t *pair)
{
    esp_mqtt_client_config_t cfg = {
        .broker.address = { .hostname = pair->host, .port = 8883, .transport = MQTT_TRANSPORT_OVER_SSL },
        .broker.verification.crt_bundle_attach = esp_crt_bundle_attach,
        .credentials = { .username = DEVICE, .client_id = DEVICE, .authentication.password = pair->password },
        .session.keepalive = 30,
        .session.last_will = { .topic = UP "status", .msg = "{\"online\":false}", .qos = 1 },
        .network.disable_auto_reconnect = true,
        .network.timeout_ms = 15000,
        .task.stack_size = 8192,
        .buffer.out_size = 4352,
        .outbox.limit = 12288,
    };
    esp_mqtt_client_handle_t client = esp_mqtt_client_init(&cfg);
    if (!client) return NULL;
    if (esp_mqtt_client_register_event(client, MQTT_EVENT_ANY, on_mqtt, NULL) != ESP_OK ||
        esp_mqtt_client_start(client) != ESP_OK) {
        esp_mqtt_client_destroy(client);
        return NULL;
    }
    return client;
}

static void cloud_task(void *arg)
{
    pairing_t pair = {0};
    esp_mqtt_client_handle_t client = NULL;
    static batch_t batch;
    edge_t edge;
    bool retry_edge = false;
    char message[800];
    for (;;) {
        if (xQueueReceive(pairing_queue, &pair, pair.host[0] ? 0 : portMAX_DELAY)) {
            if (client) esp_mqtt_client_destroy(client);
            client = NULL;
            online = false;
            paired = true;
            reconnect_at = subscribe_deadline = 0;
            live_until = 0;
            xQueueReset(telemetry);
            status = "waiting for Wi-Fi and clock";
        }
        if (!client) {
            if (network_connected() && time(NULL) >= 1704067200) {
                status = "connecting";
                client = connect_cloud(&pair);
            }
            if (!client) vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        if (!online) {
            unsigned now = uptime_ms() / 1000;
            unsigned retry = reconnect_at;
            unsigned deadline = subscribe_deadline;
            if (retry && now >= retry && network_connected()) {
                reconnect_at = 0;
                if (esp_mqtt_client_reconnect(client) != ESP_OK) reconnect_at = now + 2;
            } else if (deadline && now >= deadline && !online) {
                ESP_LOGW("cloud", "Subscription incomplete, restarting session");
                esp_mqtt_client_disconnect(client);
            }
            vTaskDelay(pdMS_TO_TICKS(200));
            continue;
        }
        if (retry_edge || xQueueReceive(events, &edge, 0)) {
            snprintf(message, sizeof(message), "{\"t\":%lld,\"sample\":%s}", captured_at(edge.ms), edge.text);
            retry_edge = esp_mqtt_client_enqueue(client, UP "event", message, 0, 1, false, true) < 0;
            // Leave broker capacity for acknowledgements during outage recovery.
            vTaskDelay(pdMS_TO_TICKS(200));
        } else if (xQueueReceive(telemetry, &batch, pdMS_TO_TICKS(50)) &&
                   online && uptime_ms() - batch.ms < 1500) {
            esp_mqtt_client_publish(client, UP "telemetry", batch.text, 0, 0, false);
        }
    }
}

void cloud_pair(const char *host, const char *password)
{
    pairing_t pair = {0};
    if (!host[0] || strlen(host) >= sizeof(pair.host) ||
        strspn(host, "abcdefghijklmnopqrstuvwxyz0123456789.-") != strlen(host) ||
        !password[0] || strlen(password) >= sizeof(pair.password)) return;
    strcpy(pair.host, host);
    strcpy(pair.password, password);
    nvs_handle_t store;
    esp_err_t err = nvs_open("reader", NVS_READWRITE, &store);
    if (err == ESP_OK) {
        err = nvs_set_blob(store, "mqtt", &pair, sizeof(pair));
        if (err == ESP_OK) err = nvs_commit(store);
        nvs_close(store);
    }
    if (err == ESP_OK) xQueueOverwrite(pairing_queue, &pair);
    else status = "could not save pairing";
}

void cloud_start(void)
{
    pairing_queue = xQueueCreate(1, sizeof(pairing_t));
    events = xQueueCreate(EVENT_CAPACITY, sizeof(edge_t));
    telemetry = xQueueCreate(1, sizeof(batch_t));
    ESP_ERROR_CHECK(pairing_queue && events && telemetry ? ESP_OK : ESP_ERR_NO_MEM);
    nvs_handle_t store;
    if (nvs_open("reader", NVS_READONLY, &store) == ESP_OK) {
        pairing_t pair;
        size_t len = sizeof(pair);
        if (nvs_get_blob(store, "mqtt", &pair, &len) == ESP_OK && len == sizeof(pair)
            && !pair.host[127] && !pair.password[96]) xQueueOverwrite(pairing_queue, &pair);
        nvs_close(store);
    }
    BaseType_t created = xTaskCreate(cloud_task, "cloud", 6144, NULL, 3, NULL);
    ESP_ERROR_CHECK(created == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);
}
