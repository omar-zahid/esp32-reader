#pragma once

#include <stdint.h>

typedef struct {
    uint8_t ssid[32];
    uint8_t password[64];
} network_credentials_t;

void network_start(void);
void network_configure(const network_credentials_t *credentials);
void network_scan(void);
void network_report_scan(void);
void network_report(void);
