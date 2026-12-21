#pragma once

#include <stdbool.h>

void cloud_start(void);
void cloud_pair(const char *host, const char *token);
const char *cloud_status(void);
bool cloud_live(void);
bool cloud_publish_sample(const char *json, bool state_changed);
void cloud_publish_network(const char *json);
