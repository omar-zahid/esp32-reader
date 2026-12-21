idf_component_register(SRCS "sensor_reader.c" "mpu6050.c" "dht22.c" "gps.c" "alarm.c" "commands.c" "network.c" "cloud.c"
                    INCLUDE_DIRS "."
                    PRIV_REQUIRES esp_driver_i2c esp_driver_uart esp_driver_gpio esp_timer
                                  esp_wifi esp_event esp_netif esp_http_client mbedtls nvs_flash)
