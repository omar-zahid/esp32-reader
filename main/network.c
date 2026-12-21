#include <stdio.h>
#include <string.h>
#include <time.h>
#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "cloud.h"
#include "network.h"

#define WEATHER_URL "https://wttr.in/?m&format=%25l%7C%25C%7C%25t%7C%25f%7C%25h%7C%25w"
#define WEATHER_INTERVAL_S 900
#define WEATHER_RETRY_S 60
#define WIFI_RETRY_MAX_S 15
#define MAX_SCAN_NETWORKS 32

ESP_EVENT_DEFINE_BASE(NETWORK_EVENT);
enum { CONFIGURE, FORGET, TICK, SCAN };

typedef struct {
    uint8_t ssid[33];
    int8_t rssi;
    const char *error;
} scan_item_t;

typedef struct {
    const char *state;
    char ssid_hex[65];
    char ip[16];
    bool saved;
    unsigned generation;
} link_t;

typedef struct {
    unsigned generation;
    const char *state;
    int64_t updated_s;
    char hex[513];
} weather_t;

// Only the default event loop changes the station. Publish snapshots without
// blocking the sensor loop on DHCP, flash writes or the HTTPS request.
static QueueHandle_t link_queue, weather_queue, scan_queue;
static link_t station = { .state = "idle" };
static network_credentials_t credentials;
static nvs_handle_t storage;
static bool starting;
static int64_t retry_at_s;
static int retry_delay_s = 2;
static int64_t scan_deadline_s;

static int64_t uptime_s(void)
{
    return esp_timer_get_time() / 1000000;
}

static void encode(const uint8_t *data, size_t len, char *out)
{
    static const char digits[] = "0123456789abcdef";
    for (size_t i = 0; i < len; i++) {
        *out++ = digits[data[i] >> 4];
        *out++ = digits[data[i] & 15];
    }
    *out = '\0';
}

static void retry(const char *reason)
{
    station.ip[0] = '\0';
    station.state = reason;
    retry_at_s = uptime_s() + retry_delay_s;
    retry_delay_s = retry_delay_s < 8 ? retry_delay_s * 2 : WIFI_RETRY_MAX_S;
}

static void connect_station(void)
{
    retry_at_s = 0;
    station.state = "connecting";
    if (esp_wifi_connect() != ESP_OK) retry("disconnected");
}

static void finish_scan(const char *error)
{
    scan_deadline_s = 0;
    if (!credentials.ssid[0]) esp_wifi_stop();
    // An empty SSID terminates the batch, even when no compatible APs were found.
    scan_item_t end = { .error = error };
    xQueueSend(scan_queue, &end, 0);
}

static void start_scan(void)
{
    if (scan_deadline_s || uxQueueMessagesWaiting(scan_queue)) return;
    if (starting || !strcmp(station.state, "connecting")) {
        finish_scan("connecting");
        return;
    }
    scan_deadline_s = uptime_s() + 7;
    if (!credentials.ssid[0]) {
        // An unconfigured board normally keeps the radio off. Wait for STA_START.
        if (esp_wifi_start() != ESP_OK) finish_scan("failed");
    } else if (esp_wifi_scan_start(NULL, false) != ESP_OK) {
        finish_scan("failed");
    }
}

static void collect_scan(const wifi_event_sta_scan_done_t *event)
{
    wifi_ap_record_t ap;
    bool ok = event->status == 0;
    for (int i = 0; ok && i < event->number && uxQueueSpacesAvailable(scan_queue) > 1; i++) {
        ok = esp_wifi_scan_get_ap_record(&ap) == ESP_OK;
        if (!ok || !ap.ssid[0]) continue;
        if (ap.authmode != WIFI_AUTH_WPA2_PSK && ap.authmode != WIFI_AUTH_WPA_WPA2_PSK &&
            ap.authmode != WIFI_AUTH_WPA3_PSK && ap.authmode != WIFI_AUTH_WPA2_WPA3_PSK) continue;
        scan_item_t item = { .rssi = ap.rssi };
        memcpy(item.ssid, ap.ssid, sizeof(item.ssid) - 1);
        xQueueSend(scan_queue, &item, 0);
    }
    esp_wifi_clear_ap_list();
    finish_scan(ok ? NULL : "failed");
}

static void configure(const network_credentials_t *next)
{
    if (scan_deadline_s) {
        esp_wifi_scan_stop();
        finish_scan("cancelled");
    }
    esp_wifi_stop();
    starting = false;
    retry_at_s = 0;
    retry_delay_s = 2;
    station.ip[0] = '\0';
    station.ssid_hex[0] = '\0';
    if (!next) {
        memset(&credentials, 0, sizeof(credentials));
        esp_err_t err = storage ? nvs_erase_key(storage, "network") : ESP_OK;
        if (err == ESP_OK && storage) err = nvs_commit(storage);
        station.saved = err != ESP_OK && err != ESP_ERR_NVS_NOT_FOUND;
        station.state = station.saved ? "forget_failed" : "idle";
        return;
    }

    credentials = *next;
    encode(next->ssid, strnlen((const char *)next->ssid, sizeof(next->ssid)), station.ssid_hex);
    wifi_config_t config = {0};
    memcpy(config.sta.ssid, next->ssid, sizeof(next->ssid));
    memcpy(config.sta.password, next->password, sizeof(next->password));
    config.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
    config.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    starting = esp_wifi_set_config(WIFI_IF_STA, &config) == ESP_OK && esp_wifi_start() == ESP_OK;
    station.state = starting ? "connecting" : "error";
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == NETWORK_EVENT) {
        if (id == SCAN) {
            start_scan();
            return;
        } else if (id == TICK) {
            // Avoid deferring inbound TCP ACKs to the next Wi-Fi wake-up
            // during live viewing. Restore modem sleep when viewers leave.
            static bool streaming;
            bool requested = cloud_live() || cloud_recovering() ||
                             (credentials.ssid[0] && (!station.ip[0] || time(NULL) < 1704067200));
            if (streaming != requested &&
                esp_wifi_set_ps(requested ? WIFI_PS_NONE : WIFI_PS_MIN_MODEM) == ESP_OK) {
                streaming = requested;
            }
            if (scan_deadline_s) {
                if (uptime_s() >= scan_deadline_s) {
                    esp_wifi_scan_stop();
                    finish_scan("failed");
                }
                return;
            }
            if (!retry_at_s || uptime_s() < retry_at_s) return;
            connect_station();
        } else {
            configure(id == CONFIGURE ? data : NULL);
        }
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_SCAN_DONE) {
        if (scan_deadline_s) collect_scan(data);
        else esp_wifi_clear_ap_list();
        return;
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START && scan_deadline_s) {
        if (esp_wifi_scan_start(NULL, false) != ESP_OK) finish_scan("failed");
        return;
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START && starting) {
        starting = false;
        connect_station();
    } else if (starting || !credentials.ssid[0]) {
        return; // Ignore the old station's disconnect during a network change.
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        const wifi_event_sta_disconnected_t *event = data;
        ESP_LOGW("network", "Wi-Fi disconnected: reason=%u rssi=%d retry=%ds",
                 event->reason, event->rssi, retry_delay_s);
        switch (event->reason) {
        case WIFI_REASON_AUTH_FAIL:
        case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
        case WIFI_REASON_HANDSHAKE_TIMEOUT:
            retry("auth_failed");
            break;
        case WIFI_REASON_NO_AP_FOUND:
            retry("not_found");
            break;
        default:
            retry("disconnected");
        }
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        const ip_event_got_ip_t *event = data;
        snprintf(station.ip, sizeof(station.ip), IPSTR, IP2STR(&event->ip_info.ip));
        station.state = "connected";
        station.generation++;
        retry_at_s = 0;
        retry_delay_s = 2;
        station.saved = storage && nvs_set_blob(storage, "network", &credentials, sizeof(credentials)) == ESP_OK &&
                        nvs_commit(storage) == ESP_OK;
        esp_netif_sntp_start();
    } else {
        return;
    }
    xQueueOverwrite(link_queue, &station);
}

static bool fetch_weather(char *hex)
{
    esp_http_client_config_t config = {
        .url = WEATHER_URL,
        .user_agent = "esp32-sensor-reader",
        .crt_bundle_attach = esp_crt_bundle_attach,
        .timeout_ms = 5000,
    };
    esp_http_client_handle_t client = esp_http_client_init(&config);
    if (!client) return false;
    char body[257];
    bool ok = false;
    if (esp_http_client_open(client, 0) == ESP_OK && esp_http_client_fetch_headers(client) >= 0 &&
        esp_http_client_get_status_code(client) == 200) {
        int n = esp_http_client_read_response(client, body, sizeof(body));
        if (n > 0 && n < sizeof(body) && esp_http_client_is_complete_data_received(client)) {
            int separators = 0;
            while (n && (body[n - 1] == '\n' || body[n - 1] == '\r')) n--;
            for (int i = 0; i < n; i++) separators += body[i] == '|';
            if (separators == 5 && memchr(body, '%', n)) {
                encode((const uint8_t *)body, n, hex);
                ok = true;
            }
        }
    }
    esp_http_client_cleanup(client);
    return ok;
}

static void weather_task(void *arg)
{
    weather_t weather = {0};
    int64_t next_fetch_s = 0;
    int64_t stable_since = 0;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        link_t link;
        if (!xQueuePeek(link_queue, &link, 0) || !link.ip[0]) continue;
        if (weather.generation != link.generation) {
            weather = (weather_t){ .generation = link.generation, .state = "syncing" };
            xQueueOverwrite(weather_queue, &weather);
            next_fetch_s = 0;
            stable_since = 0;
        }
        // Wait for SNTP before validating the server certificate dates.
        if (time(NULL) < 1704067200 || cloud_recovering()) {
            stable_since = 0;
            continue;
        }
        // Avoid two TLS handshakes competing for heap on startup.
        if (!stable_since) stable_since = uptime_s();
        if (uptime_s() < stable_since + 15 || uptime_s() < next_fetch_s) continue;
        weather.state = "fetching";
        xQueueOverwrite(weather_queue, &weather);
        bool ok = fetch_weather(weather.hex);
        weather.state = ok ? "ok" : "failed";
        if (ok) weather.updated_s = uptime_s();
        next_fetch_s = uptime_s() + (ok ? WEATHER_INTERVAL_S : WEATHER_RETRY_S);
        xQueueOverwrite(weather_queue, &weather);
    }
}

void network_configure(const network_credentials_t *next)
{
    esp_event_post(NETWORK_EVENT, next ? CONFIGURE : FORGET, next, next ? sizeof(*next) : 0, pdMS_TO_TICKS(100));
}

void network_scan(void)
{
    esp_event_post(NETWORK_EVENT, SCAN, NULL, 0, pdMS_TO_TICKS(100));
}

void network_start(void)
{
    link_queue = xQueueCreate(1, sizeof(link_t));
    weather_queue = xQueueCreate(1, sizeof(weather_t));
    scan_queue = xQueueCreate(MAX_SCAN_NETWORKS + 1, sizeof(scan_item_t));
    ESP_ERROR_CHECK(link_queue && weather_queue && scan_queue ? ESP_OK : ESP_ERR_NO_MEM);
    xQueueOverwrite(link_queue, &station);

    // Never import another firmware's station or erase the shared NVS partition.
    if (nvs_flash_init() == ESP_OK) nvs_open("reader", NVS_READWRITE, &storage);
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    ESP_ERROR_CHECK(esp_netif_create_default_wifi_sta() ? ESP_OK : ESP_ERR_NO_MEM);
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    cfg.nvs_enable = 0;
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    esp_sntp_config_t clock = ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(3,
        ESP_SNTP_SERVER_LIST("time.cloudflare.com", "time.google.com", "pool.ntp.org"));
    clock.start = false;
    ESP_ERROR_CHECK(esp_netif_sntp_init(&clock));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(NETWORK_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    BaseType_t created = xTaskCreate(weather_task, "weather", 10240, NULL, 3, NULL);
    ESP_ERROR_CHECK(created == pdPASS ? ESP_OK : ESP_ERR_NO_MEM);

    network_credentials_t saved;
    size_t len = sizeof(saved);
    if (storage && nvs_get_blob(storage, "network", &saved, &len) == ESP_OK && len == sizeof(saved)) {
        station.saved = true;
        network_configure(&saved);
    }
}

void network_report_scan(void)
{
    // Leave bandwidth for the 10 Hz sensor stream on the 115200 baud UART.
    scan_item_t item;
    for (int i = 0; i < 4 && xQueueReceive(scan_queue, &item, 0); i++) {
        if (!item.ssid[0]) {
            printf("{\"wifi_scan\":{\"done\":true,\"error\":\"%s\"}}\n", item.error ? item.error : "");
            break;
        }
        char hex[65];
        encode(item.ssid, strlen((const char *)item.ssid), hex);
        printf("{\"wifi_scan\":{\"ssid_hex\":\"%s\",\"rssi\":%d}}\n", hex, item.rssi);
    }
}

bool network_connected(void)
{
    link_t link;
    return xQueuePeek(link_queue, &link, 0) && link.ip[0];
}

void network_report(void)
{
    esp_event_post(NETWORK_EVENT, TICK, NULL, 0, 0);
    link_t link;
    weather_t weather;
    if (!xQueuePeek(link_queue, &link, 0)) return;
    int rssi = 0;
    if (link.ip[0]) esp_wifi_sta_get_rssi(&rssi);
    if (!link.ip[0] || !xQueuePeek(weather_queue, &weather, 0) || weather.generation != link.generation) {
        weather = (weather_t){ .state = link.ip[0] ? "syncing" : "offline" };
    }
    char message[896];
    snprintf(message, sizeof(message),
             "{\"network\":{\"can_scan\":true,\"mqtt\":true,\"cloud\":\"%s\",\"state\":\"%s\",\"ssid_hex\":\"%s\",\"ip\":\"%s\",\"rssi\":%d,"
             "\"saved\":%s,\"weather_state\":\"%s\",\"weather_hex\":\"%s\",\"age_s\":%lld}}",
             cloud_status(), link.state, link.ssid_hex, link.ip, rssi, link.saved ? "true" : "false", weather.state,
             weather.hex, weather.updated_s ? uptime_s() - weather.updated_s : 0LL);
    puts(message);
    cloud_publish_network(message);
}
