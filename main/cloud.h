#pragma once

#include <stdbool.h>
#include <stdint.h>

void cloud_start(void);
void cloud_pair(const char *host, const char *password);
const char *cloud_status(void);
bool cloud_live(void);
bool cloud_recovering(void);
bool cloud_publish_sample(int64_t ms, const char *json, const char *motion,
                          const char *ambient, const char *position, float peak,
                          bool button, bool buzzer, bool state_changed);
void cloud_publish_network(const char *json);
